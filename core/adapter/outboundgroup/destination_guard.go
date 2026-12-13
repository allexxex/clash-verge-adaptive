package outboundgroup

import (
	"context"
	"crypto/sha256"
	"errors"
	"strings"
	"time"

	"github.com/metacubex/mihomo/adapter/outbound"
	"github.com/metacubex/mihomo/component/ca"
	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/transport/socks5"
	"github.com/metacubex/tls"
)

// This state belongs to exactly one concrete node and never goes to disk.
// The containing fallback's update mutex also serializes cache commits.
type destinationGuard struct {
	node         C.Proxy
	scope        [32]byte
	epoch        uint64
	verifiedAt   time.Time
	verifiedHost string
	checking     chan struct{}
	manual       func() bool
	nextCheck    time.Time
	checkHost    string
}

func (d *destinationFallback) begin(network [32]byte) uint64 {
	if d.node == nil {
		return 0
	}
	d.update.Lock()
	defer d.update.Unlock()
	if d.scope != network {
		d.scope = network
		d.epoch++
		d.verifiedAt = time.Time{}
		d.nextCheck = time.Time{}
	}
	return d.epoch
}

func (d *destinationFallback) sameNetwork(network [32]byte) bool {
	if d.network == nil {
		return true
	}
	name, ok := d.network()
	return ok && name != "" && sha256.Sum256([]byte(name)) == network
}

func (d *destinationFallback) invalidate(epoch uint64) {
	d.update.Lock()
	defer d.update.Unlock()
	if d.epoch == epoch {
		d.epoch++
		d.verifiedAt = time.Time{}
	}
}

func (d *destinationFallback) noteVerified(epoch uint64, host string) {
	d.update.Lock()
	defer d.update.Unlock()
	if d.epoch == epoch {
		d.verifiedAt = time.Now()
		d.verifiedHost = strings.TrimSuffix(host, ".")
	}
}

type destinationTLSFailure struct{ error }

func verifyDestinationTLS(ctx context.Context, conn C.Conn, host string) error {
	config, err := ca.GetTLSConfig(ca.Option{TLSConfig: &tls.Config{ServerName: strings.TrimSuffix(host, ".")}})
	if err != nil {
		return err
	}
	if err := tls.Client(conn, config).HandshakeContext(ctx); err != nil {
		return destinationTLSFailure{err}
	}
	return nil
}

// A timeout connecting to the proxy, authentication error, or unknown
// protocol failure is never authority to bypass it. Even a target-specific
// reply needs independent evidence on the same node and network.
func (d *destinationFallback) confirmTargetFailure(ctx context.Context, epoch uint64, started time.Time, host string, failure error) bool {
	var gateway outbound.HTTPDestinationError
	var handshake destinationTLSFailure
	if ctx.Err() != nil || !(errors.As(failure, &gateway) || errors.As(failure, &handshake) ||
		errors.Is(failure, socks5.ErrHostUnreachable) || errors.Is(failure, socks5.ErrConnectionRefused) || errors.Is(failure, socks5.ErrTTLExpired)) {
		d.invalidate(epoch)
		return false
	}
	if strings.EqualFold(strings.TrimSuffix(host, "."), d.checkHost) {
		return false
	}
	return d.proveForwarding(ctx, epoch, started, host)
}

// Only overlapping requests can share a proof. A completed probe from an
// earlier connection, even one made moments ago, cannot authorize a new dial.
func (d *destinationFallback) proveForwarding(ctx context.Context, epoch uint64, started time.Time, host string) bool {
	host = strings.TrimSuffix(host, ".")
	d.update.Lock()
	if epoch != d.epoch || ctx.Err() != nil {
		d.update.Unlock()
		return false
	}
	if d.verifiedAt.After(started) && !strings.EqualFold(host, d.verifiedHost) {
		d.update.Unlock()
		return true
	}
	if done := d.checking; done != nil {
		d.update.Unlock()
		select {
		case <-done:
			d.update.Lock()
			defer d.update.Unlock()
			return d.epoch == epoch && d.verifiedAt.After(started) && ctx.Err() == nil
		case <-ctx.Done():
			return false
		}
	}
	if time.Now().Before(d.nextCheck) {
		d.update.Unlock()
		return false
	}
	d.checking = make(chan struct{})
	d.update.Unlock()

	// Only a TLS handshake to a constant host. Do not copy any client
	// metadata, destination headers, or application bytes to this check.
	check, cancel := context.WithTimeout(ctx, 650*time.Millisecond)
	defer cancel()
	c, err := dialDestinationResult(check, d.node, &C.Metadata{NetWork: C.TCP, Host: d.checkHost, DstPort: 443})
	if c != nil {
		err = verifyDestinationTLS(check, c, d.checkHost)
		_ = c.Close()
	}
	d.update.Lock()
	defer d.update.Unlock()
	close(d.checking)
	d.checking = nil
	if d.epoch != epoch {
		return false
	}
	if err != nil || check.Err() != nil {
		d.epoch++
		d.verifiedAt = time.Time{}
		d.nextCheck = time.Now().Add(2 * time.Second)
		return false
	}
	d.verifiedAt = time.Now()
	d.verifiedHost = d.checkHost
	return true
}

// Recheck identity immediately before any direct probe. The commit also
// validates this generation after both dials have finished.
func (d *destinationFallback) proofCurrent(epoch uint64) bool {
	if d.node == nil {
		return true
	}
	d.update.Lock()
	scope := d.scope
	d.update.Unlock()
	if !d.sameNetwork(scope) || d.manual != nil && d.manual() {
		return false
	}
	d.update.Lock()
	defer d.update.Unlock()
	return epoch == d.epoch && !d.verifiedAt.IsZero()
}
