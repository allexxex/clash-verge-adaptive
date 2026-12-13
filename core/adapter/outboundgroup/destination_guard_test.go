package outboundgroup

import (
	"context"
	"crypto/tls"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"sync/atomic"
	"testing"
	"time"

	"github.com/metacubex/mihomo/adapter/outbound"
	"github.com/metacubex/mihomo/component/ca"
	"github.com/metacubex/mihomo/component/profile/cachefile"
	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/transport/socks5"
)

// The proxy represents a real HTTP CONNECT leaf. Only the independent
// hostname can serve trusted TLS. The application destination returns 502.
func TestDestinationNodeGuard(t *testing.T) {
	const phaseKey = "MIHOMO_TEST_GUARD_PHASE"
	const rootKey = "MIHOMO_TEST_GUARD_TEMP"
	phase := os.Getenv(phaseKey)
	if phase == "" {
		root := t.TempDir()
		for _, step := range []string{"fault", "recover", "restart"} {
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestDestinationNodeGuard$")
			cmd.Env = append(os.Environ(), phaseKey+"="+step, rootKey+"="+root)
			output, err := cmd.CombinedOutput()
			cancel()
			if err != nil {
				t.Fatalf("%s: %v\n%s", step, err, output)
			}
		}
		return
	}
	C.SetHomeDir(os.Getenv(rootKey))
	cache := cachefile.Cache()
	if cache.DB == nil {
		t.Fatal("missing isolated database")
	}
	defer cache.Close()
	cert := httptest.NewTLSServer(nil)
	defer cert.Close()
	if err := ca.AddCertificate(string(cert.Certificate().Raw)); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(ca.ResetCertificate)
	var status, checks, bytes atomic.Int32
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "CONNECT" {
			t.Error("unexpected application request")
			return
		}
		if r.Host != "example.com:443" {
			w.WriteHeader(int(status.Load()))
			return
		}
		checks.Add(1)
		raw, _, err := w.(http.Hijacker).Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		defer raw.Close()
		_ = raw.SetDeadline(time.Now().Add(2 * time.Second))
		_, _ = io.WriteString(raw, "HTTP/1.1 200 Connection established\r\n\r\n")
		secure := tls.Server(raw, cert.TLS)
		if err := secure.Handshake(); err != nil {
			return
		}
		n, _ := io.Copy(io.Discard, secure)
		bytes.Add(int32(n))
	}))
	defer proxy.Close()
	addr := proxy.Listener.Addr().(*net.TCPAddr)
	leaf, err := outbound.NewHttp(outbound.HttpOption{Name: "selected", Server: "127.0.0.1", Port: addr.Port})
	if err != nil {
		t.Fatal(err)
	}
	node := &destinationTestProxy{name: "selected", dial: leaf.DialContext}
	direct := &destinationProbeProxy{kind: C.Direct}
	direct.name = "DIRECT"
	direct.dial = func(context.Context, *C.Metadata) (C.Conn, error) { return destinationTestConn(direct), nil }
	m := &C.Metadata{Host: "target.invalid", DstPort: 443}
	key := destinationKey{host: m.Host, port: m.DstPort}
	previous := destinationPreference{choice: node.Name(), checkedAt: time.Now().AddDate(-1, 0, 0)}
	f := destinationTestGroup(t, direct, node, true)
	d := f.destination
	d.checkHost = "example.com"
	d.disk = newDestinationHistory(f.Name(), "isolated", d.proxies)
	digest := d.disk.key(key)
	if phase == "restart" {
		c, why := f.DialDestinationWithDecision(context.Background(), m)
		if c == nil || why != "disk-cache" || c.Chains().String() != "test[DIRECT]" || node.calls.Load() != 0 {
			t.Fatalf("correction did not survive restart: %s", why)
		}
		_ = c.Close()
		return
	}
	if phase == "fault" {
		if err := cache.StoreDestinationChoice(digest, 2, previous.checkedAt); err != nil {
			t.Fatal(err)
		}
	}
	previous, restored := d.preference(key)
	if !restored || previous.choice != node.Name() || time.Since(previous.checkedAt) < 300*24*time.Hour {
		t.Fatal("node failure replaced proxy preference")
	}
	if f.Now() != node.Name() {
		t.Fatal("ordinary fallback permits DIRECT")
	}
	d.noteVerified(d.epoch, "unrelated.invalid") // old traffic cannot authorize a bypass
	for _, code := range []int32{407, 403, 503} {
		status.Store(code)
		for _, interval := range []time.Duration{0, time.Minute} {
			d.retest.Store(int64(interval))
			if c, _ := f.DialDestinationWithDecision(context.Background(), m); c != nil {
				_ = c.Close()
				t.Fatalf("bypassed HTTP %d", code)
			}
			if p, _ := d.preference(key); p != previous || direct.calls.Load() != 0 || checks.Load() != 0 {
				t.Fatal("node fault changed routing or started a direct attempt")
			}
		}
	}
	if phase == "fault" {
		if err := SyncDestinationHistory(time.Second); err != nil {
			t.Fatal(err)
		}
		return
	}
	d.retest.Store(0)
	status.Store(502)
	c, why := f.DialDestinationWithDecision(context.Background(), m)
	if c == nil || why != "correction" || c.Chains().String() != "test[DIRECT]" || checks.Load() != 1 {
		t.Fatalf("verified failure: %s, checks %d", why, checks.Load())
	}
	_ = c.Close()
	if p, _ := d.preference(key); p.choice != "DIRECT" {
		t.Fatal("verified correction not retained")
	}
	if err := SyncDestinationHistory(2 * time.Second); err != nil {
		t.Fatal(err)
	}
	if bytes.Load() != 0 {
		t.Fatal("independent TLS check carried payload")
	}
	f.ForceSet(node.Name())
	if c, why = f.DialDestinationWithDecision(context.Background(), m); c != nil || why != "manual" || f.Now() != node.Name() {
		t.Fatal("manual node overridden")
	}
}

func TestDestinationConcurrentFaultInvalidatesCorrection(t *testing.T) {
	node := &destinationTestProxy{name: "selected"}
	direct := &destinationProbeProxy{kind: C.Direct}
	direct.name = "DIRECT"
	reached, release := make(chan struct{}), make(chan struct{})
	node.dial = func(ctx context.Context, m *C.Metadata) (C.Conn, error) {
		if m.Host == "one.invalid" {
			close(reached)
			<-release
			return nil, outbound.HTTPDestinationError("502 Bad Gateway")
		}
		return nil, errors.New("HTTP need auth")
	}
	direct.dial = func(context.Context, *C.Metadata) (C.Conn, error) { return destinationTestConn(direct), nil }
	f := destinationTestGroup(t, direct, node, true)
	d := f.destination
	previous := destinationPreference{choice: node.Name(), checkedAt: time.Now()}
	for _, host := range []string{"one.invalid", "two.invalid"} {
		d.preferred.Set(destinationKey{host: host, port: 443}, previous)
	}
	done := make(chan C.Conn, 1)
	go func() {
		done <- f.DialDestination(context.Background(), &C.Metadata{Host: "one.invalid", DstPort: 443})
	}()
	<-reached
	d.noteVerified(0, "concurrent.invalid")
	if c := f.DialDestination(context.Background(), &C.Metadata{Host: "two.invalid", DstPort: 443}); c != nil {
		t.Fatal("authentication failure returned a connection")
	}
	close(release)
	if c := <-done; c != nil || direct.calls.Load() != 0 {
		t.Fatal("concurrent fault did not invalidate evidence")
	}
	if d.remember(destinationKey{host: "one.invalid", port: 443}, previous, direct, 0) {
		t.Fatal("stale correction committed after fault")
	}
}

func TestDestinationUnknownProofAndRecovery(t *testing.T) {
	node := &destinationTestProxy{name: "selected"}
	direct := &destinationProbeProxy{kind: C.Direct}
	direct.name = "DIRECT"
	node.dial = func(_ context.Context, m *C.Metadata) (C.Conn, error) {
		if m.Host == "target.invalid" {
			return nil, outbound.HTTPDestinationError("502 Bad Gateway")
		}
		// A CONNECT tunnel with no valid TLS response proves nothing.
		return destinationTestConn(node), nil
	}
	direct.dial = func(context.Context, *C.Metadata) (C.Conn, error) { return destinationTestConn(direct), nil }
	f := destinationTestGroup(t, direct, node, true)
	d := f.destination
	old := destinationPreference{choice: node.Name(), checkedAt: time.Now().AddDate(-2, 0, 0)}
	key := destinationKey{host: "target.invalid", port: 443}
	d.preferred.Set(key, old)
	m := &C.Metadata{Host: key.host, DstPort: key.port}
	for i := 0; i < 3; i++ {
		if c := f.DialDestination(context.Background(), m); c != nil {
			t.Fatal("unverified route accepted")
		}
	}
	if p, _ := d.preference(key); p != old || node.calls.Load() != 4 || direct.calls.Load() != 0 {
		t.Fatal("proof was not bounded or preference changed")
	}
	node.dial = func(context.Context, *C.Metadata) (C.Conn, error) { return destinationTestConn(node), nil }
	c, why := f.DialDestinationWithDecision(context.Background(), m)
	if c == nil || why != "cache" || c.Chains().String() != "test[selected]" {
		t.Fatal("node recovery did not reuse its preference")
	}
	_ = c.Close()
	d.network = func() (string, bool) { return "", false }
	if c := f.DialDestination(context.Background(), m); c != nil || f.Now() != node.Name() {
		t.Fatal("unknown network used a shared preference")
	}
}

// Cover the transition seen when the system gateway query takes longer than
// the first connection can wait. The selected proxy is the only safe exit
// until a stable network and a fresh forwarding proof are both available.
func TestDestinationColdIdentityGuardsFirstConnection(t *testing.T) {
	cert := httptest.NewTLSServer(nil)
	defer cert.Close()
	if err := ca.AddCertificate(string(cert.Certificate().Raw)); err != nil {
		t.Fatal(err)
	}
	defer ca.ResetCertificate()
	var checks atomic.Int32
	node := &destinationTestProxy{name: "selected"}
	node.dial = func(_ context.Context, m *C.Metadata) (C.Conn, error) {
		if m.Host != "example.com" {
			return destinationTestConn(node), nil
		}
		checks.Add(1)
		app, peer := net.Pipe()
		go func() {
			defer peer.Close()
			_ = peer.SetDeadline(time.Now().Add(time.Second))
			secure := tls.Server(peer, cert.TLS)
			if err := secure.Handshake(); err != nil {
				return
			}
			buf := make([]byte, 1)
			_, _ = secure.Read(buf)
		}()
		return outbound.NewConn(app, node), nil
	}
	direct := &destinationProbeProxy{kind: C.Direct}
	direct.name = "DIRECT"
	direct.dial = func(context.Context, *C.Metadata) (C.Conn, error) {
		return nil, errors.New("synthetic no direct route")
	}
	f := destinationTestGroup(t, direct, node, true)
	f.destination.checkHost = "example.com"
	var cold destinationNetworkCache
	gate := make(chan struct{})
	read := func() (string, bool) {
		<-gate
		return "fixture-active", true
	}
	f.destination.network = func() (string, bool) { return cold.scope(time.Now(), read, destinationNetworkWait) }
	m := &C.Metadata{Host: "desktop-warmup.smoke.test", DstPort: 8080}
	ctx := context.Background()
	conn, why := f.DialDestinationWithDecision(ctx, m)
	close(gate)
	if conn != nil || why != "fallback" || f.Now() != "selected" || direct.calls.Load() != 0 || checks.Load() != 0 {
		t.Fatalf("cold network was not guarded: %s", why)
	}
	c, err := f.DialContext(ctx, m.Clone())
	if err != nil || c == nil || direct.calls.Load() != 0 || node.calls.Load() != 1 {
		t.Fatalf("fallback route %v", err)
	}
	_ = c.Close()
	if _, ok := cold.scope(time.Now(), read, time.Second); !ok {
		t.Fatal("missing new identity")
	}
	for _, expected := range []string{"race", "cache"} {
		c, why := f.DialDestinationWithDecision(ctx, m.Clone())
		if c == nil || why != expected || c.Chains().String() != "test[selected]" {
			t.Fatalf("when network ready, got %s, expected %s", why, expected)
		}
		_ = c.Close()
	}
	if checks.Load() != 1 {
		t.Fatalf("expected one verified TLS probe, got %d", checks.Load())
	}
}

func TestDestinationWriteBacklog(t *testing.T) {
	w := historyWrites{pending: make(map[[32]byte]destinationHistoryUpdate)}
	q := make(chan destinationHistoryUpdate, 1)
	u := destinationHistoryUpdate{choice: 1}
	w.enqueue(q, u)
	u.choice = 2
	w.enqueue(q, u)
	if got, ok := w.lookup(u.key); !ok || got.choice != 2 || w.overflow {
		t.Fatal("newest pending choice not retained")
	}
	u.key[0] = 1
	w.enqueue(q, u)
	if !w.overflow {
		t.Fatal("blocked disk failed silently")
	}
}

func TestDestinationDueDirectSurvivesUnresponsiveNode(t *testing.T) {
	direct := &destinationProbeProxy{kind: C.Direct}
	direct.name = "DIRECT"
	direct.dial = func(context.Context, *C.Metadata) (C.Conn, error) { return destinationTestConn(direct), nil }
	node := &destinationTestProxy{name: "selected"}
	node.dial = func(ctx context.Context, _ *C.Metadata) (C.Conn, error) {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	f := destinationTestGroup(t, direct, node, true)
	d := f.destination
	d.retest.Store(int64(time.Minute))
	key := destinationKey{host: "direct.invalid", port: 443}
	old := destinationPreference{choice: "DIRECT", checkedAt: time.Now().Add(-time.Hour)}
	d.preferred.Set(key, old)
	c, why := f.DialDestinationWithDecision(context.Background(), &C.Metadata{Host: key.host, DstPort: key.port})
	if c == nil || why != "cache" || c.Chains().String() != "test[DIRECT]" {
		t.Fatalf("working direct lost during outage: %s", why)
	}
	_ = c.Close()
	if got, _ := d.preference(key); got != old {
		t.Fatal("failed retest moved deadline")
	}
}

func TestDestinationCustomRetestBoundary(t *testing.T) {
	server := httptest.NewTLSServer(nil)
	defer server.Close()
	if err := ca.AddCertificate(string(server.Certificate().Raw)); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(ca.ResetCertificate)
	node := &destinationTestProxy{name: "selected"}
	direct := &destinationProbeProxy{kind: C.Direct}
	direct.name = "DIRECT"
	direct.dial = func(context.Context, *C.Metadata) (C.Conn, error) { return destinationTestConn(direct), nil }
	node.dial = func(ctx context.Context, m *C.Metadata) (C.Conn, error) {
		if m.Host == "example.com" {
			c, err := (&net.Dialer{}).DialContext(ctx, "tcp", server.Listener.Addr().String())
			if err != nil {
				return nil, err
			}
			return outbound.NewConn(c, node), nil
		}
		time.Sleep(25 * time.Millisecond)
		return destinationTestConn(node), nil
	}
	f := destinationTestGroup(t, direct, node, true)
	d := f.destination
	d.checkHost = "example.com"
	key := destinationKey{host: "check.invalid", port: 443}
	old := destinationPreference{choice: node.Name(), checkedAt: time.Now().AddDate(-10, 0, 0)}
	d.preferred.Set(key, old)
	now := time.Now()
	d.now = func() time.Time { return now }
	dial := func(want, why string) {
		t.Helper()
		c, decision := f.DialDestinationWithDecision(context.Background(), &C.Metadata{Host: key.host, DstPort: key.port})
		if c == nil || decision != why || c.Chains().String() != "test["+want+"]" {
			t.Fatalf("expected %s via %s, got %s", why, want, decision)
		}
		_ = c.Close()
	}
	dial(node.Name(), "cache")
	d.retest.Store(int64(10 * time.Minute))
	now = old.checkedAt.Add(time.Duration(d.retest.Load()) - time.Nanosecond)
	dial(node.Name(), "cache")
	if direct.calls.Load() != 0 {
		t.Fatal("premature DIRECT dial")
	}
	now = now.Add(time.Nanosecond)
	dial("DIRECT", "correction")
	dial("DIRECT", "cache")
	if got, _ := d.preference(key); got.choice != "DIRECT" || got.checkedAt != now {
		t.Fatal("retest result missing")
	}
}

func TestDestinationSOCKSForwardingRequired(t *testing.T) {
	cert := httptest.NewTLSServer(nil)
	defer cert.Close()
	if err := ca.AddCertificate(string(cert.Certificate().Raw)); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(ca.ResetCertificate)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	var forwarding atomic.Bool
	var verified atomic.Int32
	go func() {
		for {
			c, err := listener.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
				// Even when forwarding is off the SOCKS server reports REP=0.
				destination, _, _, err := socks5.ServerHandshake(conn, nil)
				if err != nil || !forwarding.Load() {
					return
				}
				if destination.String() == "example.com:443" {
					secure := tls.Server(conn, cert.TLS)
					if secure.Handshake() == nil {
						verified.Add(1)
					}
				} else {
					_, _ = io.Copy(io.Discard, conn)
				}
			}(c)
		}
	}()
	leaf, err := outbound.NewSocks5(outbound.Socks5Option{Name: "SOCKS", Server: "127.0.0.1", Port: listener.Addr().(*net.TCPAddr).Port})
	if err != nil {
		t.Fatal(err)
	}
	node := &destinationProbeProxy{kind: C.Socks5}
	node.name = "SOCKS"
	node.dial = func(ctx context.Context, m *C.Metadata) (C.Conn, error) {
		if forwarding.Load() && m.Host != "example.com" {
			time.Sleep(30 * time.Millisecond)
		}
		return leaf.DialContext(ctx, m)
	}
	direct := &destinationProbeProxy{kind: C.Direct}
	direct.name = "DIRECT"
	direct.dial = func(context.Context, *C.Metadata) (C.Conn, error) { return destinationTestConn(direct), nil }
	f := destinationTestGroup(t, direct, node, true)
	d := f.destination
	d.checkHost = "example.com"
	m := &C.Metadata{Host: "socks-fixture.invalid", DstPort: 8443}
	key := destinationKey{host: m.Host, port: m.DstPort}
	prior := destinationPreference{choice: node.Name(), checkedAt: time.Now().Add(-time.Hour)}
	for _, want := range []destinationPreference{{}, prior} {
		d.preferred.Set(key, want)
		d.nextCheck = time.Time{}
		d.retest.Store(int64(time.Minute))
		if c := f.DialDestination(context.Background(), m); c != nil {
			_ = c.Close()
			t.Fatal("SOCKS REP=0 then FIN permitted routing")
		}
		if got, _ := d.preference(key); got != want || direct.calls.Load() != 0 {
			t.Fatal("unverified SOCKS target learned or contacted DIRECT")
		}
	}
	d.nextCheck = time.Time{}
	forwarding.Store(true)
	c, why := f.DialDestinationWithDecision(context.Background(), m)
	if c == nil || c.Chains().String() != "test[DIRECT]" || why != "correction" || verified.Load() != 1 {
		t.Fatalf("SOCKS recovery failed %s, checks %d", why, verified.Load())
	}
	_ = c.Close()
}

func TestDestinationEvidenceScopeAndConcurrentInvalidation(t *testing.T) {
	server := httptest.NewTLSServer(nil)
	defer server.Close()
	if err := ca.AddCertificate(string(server.Certificate().Raw)); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(ca.ResetCertificate)
	for _, mode := range []string{"network", "auth", "manual"} {
		t.Run(mode, func(t *testing.T) {
			var current atomic.Value
			current.Store("home")
			verifying, release := make(chan struct{}), make(chan struct{})
			node := &destinationTestProxy{name: "selected"}
			direct := &destinationProbeProxy{kind: C.Direct}
			direct.name = "DIRECT"
			direct.dial = func(context.Context, *C.Metadata) (C.Conn, error) { return destinationTestConn(direct), nil }
			node.dial = func(ctx context.Context, m *C.Metadata) (C.Conn, error) {
				if m.Host == "auth.invalid" {
					return nil, errors.New("HTTP need auth")
				}
				if m.Host != "example.com" {
					return destinationTestConn(node), nil
				}
				close(verifying)
				<-release
				c, err := (&net.Dialer{}).DialContext(ctx, "tcp", server.Listener.Addr().String())
				if err != nil {
					return nil, err
				}
				return outbound.NewConn(c, node), nil
			}
			f := destinationTestGroup(t, direct, node, true)
			f.destination.checkHost = "example.com"
			f.destination.network = func() (string, bool) { return current.Load().(string), true }
			done := make(chan C.Conn, 1)
			go func() {
				done <- f.DialDestination(context.Background(), &C.Metadata{Host: "cold.invalid", DstPort: 443})
			}()
			<-verifying
			switch mode {
			case "network":
				current.Store("office")
			case "auth":
				if c := f.DialDestination(context.Background(), &C.Metadata{Host: "auth.invalid", DstPort: 443}); c != nil {
					t.Fatal("auth failure accepted")
				}
			case "manual":
				f.ForceSet(node.Name())
			}
			close(release)
			if c := <-done; c != nil || direct.calls.Load() != 0 {
				t.Fatal("stale proof permitted a DIRECT connection")
			}
		})
	}
}
