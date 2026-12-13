package outboundgroup

import (
	"context"
	"crypto/sha256"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/metacubex/mihomo/common/lru"
	N "github.com/metacubex/mihomo/common/net"
	C "github.com/metacubex/mihomo/constant"

	M "github.com/metacubex/sing/common/metadata"
)

const (
	destinationTimeout = time.Second
	destinationLimit   = 1024
)

type destinationKey struct {
	host    string
	port    uint16
	network [32]byte
}

type destinationFallback struct {
	proxies   [2]C.Proxy
	preferred *lru.LruCache[destinationKey, destinationPreference]
	retest    atomic.Int64
	now       func() time.Time
	destinationGuard
	checks   chan struct{}
	races    chan struct{}
	disk     *destinationHistory
	update   sync.Mutex
	locality *destinationLocality
	tlsProbe bool
	network  func() (string, bool)
}

func newDestinationFallback(proxies [2]C.Proxy) *destinationFallback {
	d := &destinationFallback{
		proxies:   proxies,
		preferred: lru.New(lru.WithSize[destinationKey, destinationPreference](destinationLimit)),
		now:       time.Now,
		races:     make(chan struct{}, 8),
		checks:    make(chan struct{}, 8),
	}
	if (proxies[0].Type() == C.Direct) != (proxies[1].Type() == C.Direct) {
		d.node = proxies[0]
		if d.node.Type() == C.Direct {
			d.node = proxies[1]
		}
		d.checkHost = "www.gstatic.com"
	}
	return d
}

// Only these transports can open a fresh stream and flush the destination
// header without writing any of the client's application bytes.
func supportsDestinationProbe(kind C.AdapterType) bool {
	return kind == C.Vless || kind == C.Vmess || kind == C.Hysteria2
}

func destinationCandidates(proxies []C.Proxy, tlsProbe bool) bool {
	if len(proxies) != 2 || proxies[0].Name() == proxies[1].Name() {
		return false
	}
	if tlsProbe && (!supportsDestinationProbe(proxies[0].Type()) || proxies[1].Type() != C.Direct || proxies[1].Name() != "DIRECT") {
		return false
	}
	for _, proxy := range proxies {
		if !tlsProbe && proxy.Type() != C.Direct && proxy.Type() != C.Http && proxy.Type() != C.Socks5 {
			return false
		}
		info := proxy.ProxyInfo()
		if tlsProbe && (proxy.Type() == C.Vless || proxy.Type() == C.Vmess) {
			// A shared transport can outlive a probe and affect the next dial.
			switch info.ProbeNetwork {
			case "", "tcp", "ws":
			default:
				return false
			}
		}
		if info.DialerProxy != "" || info.TFO || info.SMUX {
			return false
		}
	}
	return true
}

// DialDestination is used for top-level TCP MATCH traffic. A nil result asks
// the caller to use the ordinary group dial path.
func (f *Fallback) DialDestination(ctx context.Context, metadata *C.Metadata) C.Conn {
	conn, _ := f.DialDestinationWithDecision(ctx, metadata)
	return conn
}

func (f *Fallback) DialDestinationWithDecision(ctx context.Context, metadata *C.Metadata) (C.Conn, string) {
	state := f.destination
	if state == nil {
		return nil, ""
	}
	if f.selected.Load() != "" {
		return nil, "manual"
	}
	host := strings.ToLower(strings.TrimSuffix(metadata.Host, "."))
	if metadata.NetWork != C.TCP || host == "" || len(host) > 253 || metadata.DstPort == 0 {
		return nil, "fallback"
	}
	if _, err := netip.ParseAddr(host); err == nil {
		return nil, "fallback"
	}
	if state.tlsProbe && (metadata.DstPort != 443 || !strings.Contains(host, ".") || !M.IsDomainName(host)) {
		return nil, "fallback"
	}
	key := destinationKey{host: host, port: metadata.DstPort}
	cacheable := true
	if state.network != nil {
		network, ok := state.network()
		cacheable = ok && network != ""
		if cacheable {
			key.network = sha256.Sum256([]byte(network))
		} else if state.node != nil {
			// No shared "unknown" identity, including for availability evidence.
			return nil, "fallback"
		}
	}
	f.Touch()
	ctx, cancel := context.WithTimeout(ctx, destinationTimeout)
	defer cancel()
	var previous destinationPreference
	var restored bool
	if cacheable {
		previous, restored = state.preference(key)
	}
	epoch := state.begin(key.network)
	conn, winner, decision := state.choose(ctx, metadata, previous, restored, epoch)
	if f.selected.Load() != "" {
		if conn != nil {
			_ = conn.Close()
		}
		return nil, "manual"
	}
	if conn == nil {
		return nil, "fallback"
	}
	if ctx.Err() != nil || (state.node != nil && !state.sameNetwork(key.network)) {
		_ = conn.Close()
		return nil, "fallback"
	}
	if cacheable && winner != nil && !state.remember(key, previous, winner, epoch) &&
		winner.Type() == C.Direct && winner.Name() != previous.choice {
		// A concurrent node failure or updated preference invalidated this result.
		_ = conn.Close()
		return nil, "fallback"
	}
	if cacheable && ruleFeed.Load() != nil {
		choice := previous.choice
		if winner != nil {
			choice = winner.Name()
		}
		f.observeChoice(key, choice)
	}
	conn.AppendToChains(f)
	return conn, decision
}

// A non-nil winner means a completed comparison can be committed. Reusing a
// working route never slides the retest deadline.
func (d *destinationFallback) choose(ctx context.Context, m *C.Metadata, previous destinationPreference, restored bool, epoch uint64) (C.Conn, C.Proxy, string) {
	proxies := d.proxies
	if proxies[1].Name() == previous.choice {
		proxies[0], proxies[1] = proxies[1], proxies[0]
	}
	period := time.Duration(d.retest.Load())
	due := period > 0 && !d.now().Before(previous.checkedAt.Add(period))
	decision := "cache"
	if restored {
		decision = "disk-cache"
	}
	if d.node == nil {
		if previous.choice == "" || due {
			return d.compare(ctx, proxies, m, previous, epoch)
		}
		if c := dialDestination(ctx, proxies[0], m.Clone()); c != nil {
			return c, nil, decision
		}
		return dialDestination(ctx, proxies[1], m.Clone()), proxies[1], "correction"
	}
	direct := proxies[0]
	if direct.Type() != C.Direct {
		direct = proxies[1]
	}
	knownDirect := previous.choice == direct.Name()
	if knownDirect && !due {
		if c := dialDestination(ctx, direct, m.Clone()); c != nil {
			return c, nil, decision
		}
		// A failed direct dial is not evidence that the other path works.
		started := time.Now()
		candidate, err := d.sample(ctx, d.node, m.Clone(), epoch)
		if err != nil {
			d.invalidate(epoch)
			return nil, nil, "fallback"
		}
		if !d.tlsProbe && !d.proveForwarding(ctx, epoch, started, m.Host) {
			_ = candidate.Close()
			return nil, nil, "fallback"
		}
		if !d.proofCurrent(epoch) {
			_ = candidate.Close()
			return nil, nil, "fallback"
		}
		return d.finish(ctx, candidate, d.node, m, "correction")
	}
	if previous.choice != "" && !due {
		started := time.Now()
		c, err := dialDestinationResult(ctx, d.node, m.Clone())
		if c != nil {
			return c, nil, decision
		}
		return d.correctTarget(ctx, m, direct, epoch, started, err)
	}
	// Cold traffic and overdue proxy routes may not even open a DIRECT
	// socket before proving forwarding. Give known direct routes a separate
	// comparison budget to survive an unresponsive node.
	comparison := ctx
	if knownDirect {
		var cancel context.CancelFunc
		comparison, cancel = context.WithTimeout(ctx, 600*time.Millisecond)
		defer cancel()
	}
	c, winner, why := d.guardedCompare(comparison, proxies, m, previous, direct, epoch)
	if c == nil && knownDirect {
		return dialDestination(ctx, direct, m.Clone()), nil, decision
	}
	return c, winner, why
}

func (d *destinationFallback) correctTarget(ctx context.Context, m *C.Metadata, direct C.Proxy, epoch uint64, started time.Time, err error) (C.Conn, C.Proxy, string) {
	if !d.confirmTargetFailure(ctx, epoch, started, m.Host, err) || !d.proofCurrent(epoch) {
		return nil, nil, "fallback"
	}
	c, err := d.sample(ctx, direct, m.Clone(), epoch)
	if err != nil {
		return nil, nil, "fallback"
	}
	return d.finish(ctx, c, direct, m, "correction")
}

func (d *destinationFallback) guardedCompare(ctx context.Context, proxies [2]C.Proxy, m *C.Metadata, previous destinationPreference, direct C.Proxy, epoch uint64) (C.Conn, C.Proxy, string) {
	select {
	case d.checks <- struct{}{}:
		defer func() { <-d.checks }()
	default:
		return nil, nil, "fallback"
	}
	started := time.Now()
	probe, err := d.sample(ctx, d.node, m.Clone(), epoch)
	if err != nil {
		if previous.choice == direct.Name() {
			d.invalidate(epoch)
			return nil, nil, "fallback"
		}
		return d.correctTarget(ctx, m, direct, epoch, started, err)
	}
	// Close the empty setup stream. The proxy's CONNECT reply alone never
	// proves that it forwarded a byte. TLS-mode samples already validated
	// the actual target certificate through this exact leaf.
	_ = probe.Close()
	if !d.tlsProbe && !d.proveForwarding(ctx, epoch, started, m.Host) {
		return nil, nil, "fallback"
	}
	if !d.proofCurrent(epoch) {
		return nil, nil, "fallback"
	}
	return d.compare(ctx, proxies, m, previous, epoch)
}

func (d *destinationFallback) compare(ctx context.Context, proxies [2]C.Proxy, m *C.Metadata, previous destinationPreference, epoch uint64) (C.Conn, C.Proxy, string) {
	c, winner := d.race(ctx, proxies, m, epoch)
	if c == nil {
		return nil, nil, "fallback"
	}
	why := "race"
	if d.tlsProbe {
		why = "tls-probe"
	}
	if previous.choice != "" && winner.Name() != previous.choice {
		why = "correction"
	}
	return d.finish(ctx, c, winner, m, why)
}

func (d *destinationFallback) finish(ctx context.Context, c C.Conn, chosen C.Proxy, m *C.Metadata, why string) (C.Conn, C.Proxy, string) {
	if d.tlsProbe {
		// Only the fresh session may receive client bytes.
		_ = c.Close()
		c = dialDestination(ctx, chosen, m.Clone())
	}
	return c, chosen, why
}

// VLESS, Hysteria2 and early-data VMess streams may defer their request
// header until Write. Only flush when the transport still needs it. A
// normal VMess connection has already sent its header. Each HY2 probe owns
// one QUIC stream, so closing a losing probe leaves sibling streams alive.
func prepareDestinationStream(ctx context.Context, conn C.Conn) (err error) {
	if !N.NeedHandshake(conn) {
		return nil
	}
	done := N.SetupContextForConn(ctx, conn)
	defer done(&err)
	_, err = conn.Write(nil)
	if err == nil && N.NeedHandshake(conn) {
		return C.ErrNotSupport
	}
	return err
}

func dialDestination(ctx context.Context, proxy C.Proxy, metadata *C.Metadata) C.Conn {
	c, _ := dialDestinationResult(ctx, proxy, metadata)
	return c
}

func dialDestinationResult(ctx context.Context, proxy C.Proxy, metadata *C.Metadata) (C.Conn, error) {
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	conn, err := proxy.DialContext(ctx, metadata)
	if err == nil && conn != nil && supportsDestinationProbe(proxy.Type()) {
		err = prepareDestinationStream(ctx, conn)
	}
	if err == nil {
		err = ctx.Err()
	}
	if err == nil && (conn == nil || N.NeedHandshake(conn)) {
		err = C.ErrNotSupport
	}
	if err != nil {
		if conn != nil {
			_ = conn.Close()
		}
		return nil, err
	}
	return conn, nil
}

func (d *destinationFallback) sample(ctx context.Context, proxy C.Proxy, m *C.Metadata, epoch uint64) (C.Conn, error) {
	c, err := dialDestinationResult(ctx, proxy, m)
	if err != nil || !d.tlsProbe {
		return c, err
	}
	if err = verifyDestinationTLS(ctx, c, m.Host); err != nil {
		_ = c.Close()
		return nil, err
	}
	if proxy.Type() != C.Direct {
		d.noteVerified(epoch, m.Host)
	}
	return c, nil
}

func (d *destinationFallback) race(ctx context.Context, proxies [2]C.Proxy, metadata *C.Metadata, epoch uint64) (C.Conn, C.Proxy) {
	select {
	case d.races <- struct{}{}:
	default:
		return nil, nil
	}
	type result struct {
		conn  C.Conn
		proxy C.Proxy
		err   error
	}
	// An unbuffered send transfers ownership only to an active receiver.
	// Every other successful dial closes its own connection on cancellation.
	results := make(chan result)
	var pending atomic.Int32
	pending.Store(int32(len(proxies)))
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	var headStart time.Duration
	if d.locality != nil {
		locality := d.locality.classify(metadata)
		if locality != destinationUnknown {
			if preferDirect := locality == destinationMainland; (proxies[0].Type() == C.Direct) != preferDirect {
				proxies[0], proxies[1] = proxies[1], proxies[0]
			}
			headStart = 25 * time.Millisecond
		}
	}
	var firstFailed chan struct{}
	if headStart > 0 {
		firstFailed = make(chan struct{})
	}
	for i, proxy := range proxies {
		go func(proxy C.Proxy, metadata *C.Metadata, index int) {
			defer func() {
				if pending.Add(-1) == 0 {
					<-d.races
				}
			}()
			if headStart > 0 && index == 1 {
				timer := time.NewTimer(headStart)
				defer timer.Stop()
				select {
				case <-timer.C:
				case <-firstFailed:
				case <-ctx.Done():
					return
				}
			}
			var conn C.Conn
			var err error
			if proxy.Type() == C.Direct && !d.proofCurrent(epoch) {
				err = context.Canceled
			} else {
				conn, err = d.sample(ctx, proxy, metadata, epoch)
			}
			if headStart > 0 && index == 0 && conn == nil {
				close(firstFailed)
			}
			select {
			case results <- result{conn, proxy, err}:
			case <-ctx.Done():
				if conn != nil {
					_ = conn.Close()
				}
			}
		}(proxy, metadata.Clone(), i)
	}
	// DIRECT can be faster, but never wins by default when a node is down.
	// Hold only an empty connection until the node acknowledges its tunnel.
	var direct result
	started := time.Now()
	for range proxies {
		select {
		case r := <-results:
			if d.node == nil {
				if r.conn != nil {
					return r.conn, r.proxy
				}
				continue
			}
			if r.proxy.Type() == C.Direct {
				direct = r
				continue
			}
			if r.conn != nil {
				if direct.conn != nil {
					_ = r.conn.Close()
					return direct.conn, direct.proxy
				}
				return r.conn, r.proxy
			}
			if !d.confirmTargetFailure(ctx, epoch, started, metadata.Host, r.err) {
				if direct.conn != nil {
					_ = direct.conn.Close()
				}
				return nil, nil
			}
		case <-ctx.Done():
			if d.node != nil {
				d.invalidate(epoch)
			}
			if direct.conn != nil {
				_ = direct.conn.Close()
			}
			return nil, nil
		}
	}
	return direct.conn, direct.proxy
}
