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
	"github.com/metacubex/mihomo/component/ca"
	C "github.com/metacubex/mihomo/constant"

	M "github.com/metacubex/sing/common/metadata"
	"github.com/metacubex/tls"
)

const (
	destinationTimeout = time.Second
	destinationTTL     = 10 * 60
	destinationDiskTTL = 24 * time.Hour
	destinationLimit   = 1024
)

type destinationKey struct {
	host    string
	port    uint16
	network [32]byte
}

type destinationFallback struct {
	proxies   [2]C.Proxy
	preferred *lru.LruCache[destinationKey, string]
	restored  *lru.LruCache[destinationKey, bool]
	races     chan struct{}
	disk      *destinationHistory
	update    sync.Mutex
	locality  *destinationLocality
	tlsProbe  bool
	network   func() (string, bool)
}

func newDestinationFallback(proxies [2]C.Proxy) *destinationFallback {
	return &destinationFallback{
		proxies:   proxies,
		preferred: lru.New(lru.WithSize[destinationKey, string](destinationLimit), lru.WithAge[destinationKey, string](destinationTTL)),
		restored:  lru.New(lru.WithSize[destinationKey, bool](4096), lru.WithAge[destinationKey, bool](24*60*60)),
		races:     make(chan struct{}, 8),
	}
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
		}
	}
	proxies := state.proxies
	f.Touch()

	ctx, cancel := context.WithTimeout(ctx, destinationTimeout)
	defer cancel()
	preferred := ""
	restored := false
	if cacheable {
		preferred, restored = state.preference(key)
	}
	decision := "race"
	var conn C.Conn
	var winner string
	if preferred != "" {
		if proxies[1].Name() == preferred {
			proxies[0], proxies[1] = proxies[1], proxies[0]
		}
		conn = dialDestination(ctx, proxies[0], metadata.Clone())
		if conn != nil {
			winner, decision = preferred, "cache"
			if restored {
				decision = "disk-cache"
			}
		} else if !state.tlsProbe && f.selected.Load() == "" {
			conn = dialDestination(ctx, proxies[1], metadata.Clone())
			if conn != nil {
				winner, decision = proxies[1].Name(), "correction"
			}
		}
	}
	if conn == nil && (preferred == "" || state.tlsProbe) && f.selected.Load() == "" && ctx.Err() == nil {
		var chosen C.Proxy
		conn, chosen = state.race(ctx, proxies, metadata)
		if conn != nil && state.tlsProbe {
			// A successful TLS probe has its own session. Client bytes must
			// go to a fresh stream, even when correcting a stale preference.
			_ = conn.Close()
			conn = nil
			if f.selected.Load() == "" {
				conn = dialDestination(ctx, chosen, metadata.Clone())
			}
			decision = "tls-probe"
			if preferred != "" && chosen.Name() != preferred {
				decision = "correction"
			}
		}
		if conn != nil {
			winner = chosen.Name()
		}
	}
	if f.selected.Load() != "" {
		if conn != nil {
			_ = conn.Close()
		}
		return nil, "manual"
	}
	if conn != nil && ctx.Err() != nil {
		_ = conn.Close()
		return nil, "fallback"
	}
	if cacheable && preferred != winner {
		state.remember(key, preferred, winner)
	}
	if conn == nil {
		return nil, "fallback"
	}
	conn.AppendToChains(f)
	return conn, decision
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
	if ctx.Err() != nil {
		return nil
	}
	conn, err := proxy.DialContext(ctx, metadata)
	if conn != nil && err == nil && supportsDestinationProbe(proxy.Type()) {
		err = prepareDestinationStream(ctx, conn)
	}
	if conn != nil && (err != nil || N.NeedHandshake(conn) || ctx.Err() != nil) {
		_ = conn.Close()
		return nil
	}
	return conn
}

func (d *destinationFallback) race(ctx context.Context, proxies [2]C.Proxy, metadata *C.Metadata) (C.Conn, C.Proxy) {
	select {
	case d.races <- struct{}{}:
	default:
		return nil, nil
	}
	type result struct {
		conn  C.Conn
		proxy C.Proxy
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
			conn := dialDestination(ctx, proxy, metadata)
			if conn != nil && d.tlsProbe {
				config, err := ca.GetTLSConfig(ca.Option{TLSConfig: &tls.Config{ServerName: strings.TrimSuffix(metadata.Host, ".")}})
				if err != nil || tls.Client(conn, config).HandshakeContext(ctx) != nil {
					_ = conn.Close()
					conn = nil
				}
			}
			if headStart > 0 && index == 0 && conn == nil {
				close(firstFailed)
			}
			select {
			case results <- result{conn, proxy}:
			case <-ctx.Done():
				if conn != nil {
					_ = conn.Close()
				}
			}
		}(proxy, metadata.Clone(), i)
	}
	for range proxies {
		select {
		case result := <-results:
			if result.conn != nil {
				return result.conn, result.proxy
			}
		case <-ctx.Done():
			return nil, nil
		}
	}
	return nil, nil
}
