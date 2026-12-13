package outboundgroup

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	C "github.com/metacubex/mihomo/constant"
	"strings"
	"sync/atomic"
)

// RuleFeed is installed only by the optional local publishing UI. Observe is
// called under the preference lock and must never wait for disk or network.
type RuleFeed interface {
	Observe(scope, host string, port uint16, direct bool)
	Override(scope, host string, port uint16) string
}
type feedHandle struct{ RuleFeed }

var ruleFeed atomic.Pointer[feedHandle]

func InstallRuleFeed(feed RuleFeed) {
	if feed == nil {
		ruleFeed.Store(nil)
		return
	}
	ruleFeed.Store(&feedHandle{feed})
}
func (d *destinationFallback) feedScope(network [32]byte) string {
	if d == nil || d.disk == nil || d.node == nil {
		return ""
	}
	var b [64]byte
	copy(b[:32], d.disk.scope[:])
	copy(b[32:], network[:])
	sum := sha256.Sum256(b[:])
	return hex.EncodeToString(sum[:])
}
func (f *Fallback) RuleScope() string {
	d := f.destination
	if f.Name() != "VERGE-ADAPTIVE" || f.selected.Load() != "" || d == nil {
		return ""
	}
	var network [32]byte
	if d.network != nil {
		raw, ok := d.network()
		if !ok || raw == "" {
			return ""
		}
		network = sha256.Sum256([]byte(raw))
	}
	return d.feedScope(network)
}

// Only committed choices can reach the feed. In particular, ordinary retry,
// stale comparisons, failed probes and old unverified DIRECT rows never do.
func (f *Fallback) observeChoice(key destinationKey, choice string) {
	h := ruleFeed.Load()
	if h == nil || choice == "" || f.Name() != "VERGE-ADAPTIVE" {
		return
	}
	d := f.destination
	scope := d.feedScope(key.network)
	if scope == "" {
		return
	}
	d.update.Lock()
	defer d.update.Unlock()
	current, ok := d.preferred.Get(key)
	if ok && current.choice == choice && f.selected.Load() == "" {
		h.Observe(scope, key.host, key.port, choice != d.node.Name())
	}
}

// Explicit local overrides are scoped to the same exact TCP MATCH path.
// Failed fixed dials are terminal; never retry using another exit.
func (f *Fallback) DialRuleOverride(ctx context.Context, m *C.Metadata) (C.Conn, bool, error) {
	h := ruleFeed.Load()
	if h == nil || m.NetWork != C.TCP || m.Host == "" {
		return nil, false, nil
	}
	scope := f.RuleScope()
	if scope == "" {
		return nil, false, nil
	}
	path := h.Override(scope, strings.TrimSuffix(strings.ToLower(m.Host), "."), m.DstPort)
	if path == "" {
		return nil, false, nil
	}
	for _, p := range f.destination.proxies {
		if (p.Type() == C.Direct) == (path == "DIRECT") {
			c, err := dialDestinationResult(ctx, p, m.Clone())
			if err != nil {
				return nil, true, err
			}
			if f.RuleScope() != scope {
				_ = c.Close()
				return nil, true, C.ErrNotSupport
			}
			c.AppendToChains(f)
			return c, true, nil
		}
	}
	return nil, true, C.ErrNotSupport
}
