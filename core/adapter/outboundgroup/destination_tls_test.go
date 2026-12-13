package outboundgroup

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/metacubex/mihomo/adapter/outbound"
	"github.com/metacubex/mihomo/adapter/provider"
	"github.com/metacubex/mihomo/component/ca"
	C "github.com/metacubex/mihomo/constant"
	P "github.com/metacubex/mihomo/constant/provider"
)

type destinationProbeProxy struct {
	destinationTestProxy
	kind C.AdapterType
}

func (p *destinationProbeProxy) Type() C.AdapterType         { return p.kind }
func (p *destinationProbeProxy) Adapter() C.ProxyAdapter     { return p }
func (p *destinationProbeProxy) AliveForTestUrl(string) bool { return p.kind == C.Direct }

type deferredDestinationConn struct {
	C.Conn
	writes int
	ready  bool
	reject bool
	closed bool
}

func (c *deferredDestinationConn) NeedHandshake() bool { return !c.ready }

func (c *deferredDestinationConn) Write(b []byte) (int, error) {
	c.writes++
	if len(b) != 0 {
		return 0, errors.New("application data in header")
	}
	c.ready = !c.reject
	return 0, nil
}

func (c *deferredDestinationConn) Close() error {
	c.closed = true
	return c.Conn.Close()
}

func TestDestinationHysteria2DeferredStream(t *testing.T) {
	leaf := &destinationProbeProxy{kind: C.Hysteria2}
	leaf.name = "hy2"
	for _, reject := range []bool{false, true} {
		stream := &deferredDestinationConn{Conn: destinationTestConn(leaf), reject: reject}
		leaf.dial = func(context.Context, *C.Metadata) (C.Conn, error) { return stream, nil }
		conn := dialDestination(context.Background(), leaf, &C.Metadata{Host: "example.test", DstPort: 443})
		if stream.writes != 1 || stream.closed != reject || (conn == nil) != reject {
			t.Fatalf("reject=%t writes=%d closed=%t accepted=%t", reject, stream.writes, stream.closed, conn != nil)
		}
		if conn != nil {
			if err := prepareDestinationStream(context.Background(), conn); err != nil || stream.writes != 1 {
				t.Fatalf("repeated header write: %d, %v", stream.writes, err)
			}
			_ = conn.Close()
		}
	}
}

func TestDestinationVMessStreamHeaders(t *testing.T) {
	leaf := &destinationProbeProxy{kind: C.Vmess}
	leaf.name = "vmess"
	for _, early := range []bool{false, true} {
		stream := &deferredDestinationConn{Conn: destinationTestConn(leaf), ready: !early}
		leaf.dial = func(context.Context, *C.Metadata) (C.Conn, error) { return stream, nil }
		conn := dialDestination(context.Background(), leaf, &C.Metadata{Host: "fixture.test", DstPort: 443})
		if conn == nil {
			t.Fatal("failed to open VMess stream")
		}
		if err := prepareDestinationStream(context.Background(), conn); err != nil {
			t.Fatal(err)
		}
		_ = conn.Close()
		if (early && stream.writes != 1) || (!early && stream.writes != 0) {
			t.Fatalf("early=%v unexpected writes=%d", early, stream.writes)
		}
	}
}

func TestDestinationTLSProbe(t *testing.T) {
	for _, kind := range []C.AdapterType{C.Vless, C.Hysteria2, C.Vmess} {
		t.Run(kind.String(), func(t *testing.T) { testDestinationTLSProbe(t, kind) })
	}
}

func testDestinationTLSProbe(t *testing.T, kind C.AdapterType) {
	leaf := &destinationProbeProxy{kind: kind}
	leaf.name = "selected"
	direct := &destinationProbeProxy{kind: C.Direct}
	direct.name = "DIRECT"
	set := map[string]C.Proxy{"selected": leaf, "DIRECT": direct, "COMPATIBLE": direct}
	parse := func(options map[string]any) (*Fallback, error) {
		cfg := map[string]any{
			"name": "test", "type": "fallback", "proxies": []string{"selected", "DIRECT"},
			"destination-aware": true, "destination-tls-probe": true,
		}
		for k, v := range options {
			cfg[k] = v
		}
		providers := map[string]P.ProxyProvider{}
		group, err := ParseProxyGroup(cfg, set, providers, nil, nil)
		if p, ok := providers["test"].(*provider.CompatibleProvider); ok {
			t.Cleanup(func() { _ = p.Close() })
		}
		if err != nil {
			return nil, err
		}
		return group.(*Fallback), nil
	}
	for _, invalid := range []map[string]any{
		{"destination-aware": false}, {"destination-tls-probe": false},
		{"proxies": []string{"DIRECT", "selected"}}, {"include-all": true}, {"exclude-type": "Vless"},
	} {
		if _, err := parse(invalid); err == nil {
			t.Fatalf("accepted invalid probe settings: %v", invalid)
		}
	}
	unsupported := []C.ProxyInfo{{DialerProxy: "other"}, {TFO: true}, {SMUX: true}}
	if kind == C.Vless || kind == C.Vmess {
		unsupported = append(unsupported, C.ProxyInfo{ProbeNetwork: "grpc"}, C.ProxyInfo{ProbeNetwork: "xhttp"})
	}
	for _, info := range unsupported {
		leaf.info = info
		if _, err := parse(nil); err == nil {
			t.Fatalf("accepted unsupported proxy: %+v", info)
		}
	}
	leaf.info = C.ProxyInfo{}
	if persisted, err := parse(map[string]any{"destination-network": "home"}); err != nil || persisted.destination.disk == nil {
		t.Fatal("TLS persistence configuration rejected", err)
	}
	f, err := parse(nil)
	if err != nil {
		t.Fatal(err)
	}
	if f.testUrl != "" || f.Providers()[0].HealthCheckURL() != "" {
		t.Fatal("enabling TLS probes implicitly configured unrelated health checks")
	}
	ctx := context.Background()
	for _, m := range []*C.Metadata{
		{Host: "example.com", DstPort: 80}, {Host: "127.0.0.1", DstPort: 443},
		{Host: "localhost", DstPort: 443}, {Host: "example.com", DstPort: 443, NetWork: C.UDP},
	} {
		if c, why := f.DialDestinationWithDecision(ctx, m); c != nil || why != "fallback" || f.Now() != leaf.Name() {
			t.Fatalf("ineligible target %v: decision %q, fallback %q", m, why, f.Now())
		}
	}

	server := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("probe sent an HTTP request")
	}))
	defer server.Close()
	if err := ca.AddCertificate(string(server.Certificate().Raw)); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(ca.ResetCertificate)
	leaf.dial = func(context.Context, *C.Metadata) (C.Conn, error) {
		return nil, errors.New("unreachable")
	}
	direct.dial = func(ctx context.Context, _ *C.Metadata) (C.Conn, error) {
		c, err := (&net.Dialer{}).DialContext(ctx, "tcp", server.Listener.Addr().String())
		if err != nil {
			return nil, err
		}
		return outbound.NewConn(c, direct), nil
	}
	m := &C.Metadata{Host: "wrong.invalid", DstPort: 443}
	if c, why := f.DialDestinationWithDecision(ctx, m); c != nil || why != "fallback" || f.Now() != leaf.Name() {
		t.Fatalf("invalid certificate selected a route: %s", why)
	}
	if direct.calls.Load() != 0 {
		t.Fatal("direct contacted without a working TLS node")
	}
	m.Host = "example.com"
	// The leaf can open a stream but cannot forward a TLS handshake.
	leaf.dial = func(context.Context, *C.Metadata) (C.Conn, error) { return destinationTestConn(leaf), nil }
	if c, why := f.DialDestinationWithDecision(ctx, m); c != nil || why != "fallback" || direct.calls.Load() != 0 {
		t.Fatal("empty stream permitted a direct probe", why)
	}
	key := destinationKey{host: m.Host, port: m.DstPort}
	if p, _ := f.destination.preference(key); p.choice != "" {
		t.Fatal("unverified TLS leaf learned a route")
	}
	leaf.dial = func(ctx context.Context, m *C.Metadata) (C.Conn, error) {
		time.Sleep(55 * time.Millisecond)
		c, err := (&net.Dialer{}).DialContext(ctx, "tcp", server.Listener.Addr().String())
		if err != nil {
			return nil, err
		}
		return outbound.NewConn(c, leaf), nil
	}
	before := direct.calls.Load()
	for i, want := range []string{"tls-probe", "cache"} {
		c, why := f.DialDestinationWithDecision(ctx, m)
		if c == nil {
			t.Fatalf("no connection for %q: %s", want, why)
		}
		_ = c.Close()
		if why != want || c.Chains().String() != "test[DIRECT]" || direct.calls.Load() != before+int64(i+2) {
			t.Fatalf("decision %q, chain %v, dials %d", why, c.Chains(), direct.calls.Load()-before)
		}
	}
	if err := f.Set("selected"); err != nil {
		t.Fatal(err)
	}
	if c, why := f.DialDestinationWithDecision(ctx, m); c != nil || why != "manual" || f.Now() != "selected" {
		t.Fatalf("cached choice overrode a manual selection: %s", why)
	}
}
