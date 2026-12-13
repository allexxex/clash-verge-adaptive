package adaptivemanager

import (
	"bytes"
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	N "github.com/metacubex/mihomo/common/net"
	"github.com/metacubex/mihomo/component/ca"
	C "github.com/metacubex/mihomo/constant"
)

type testProxy struct {
	C.Proxy
	name  string
	dial  func(context.Context, *C.Metadata) (C.Conn, error)
	calls atomic.Int32
}

type testConn struct {
	N.ExtendedConn
	C.Connection
}

func (p *testProxy) Name() string           { return p.name }
func (p *testProxy) Addr() string           { return "" }
func (p *testProxy) ProxyInfo() C.ProxyInfo { return C.ProxyInfo{} }
func (p *testProxy) DialContext(ctx context.Context, m *C.Metadata) (C.Conn, error) {
	p.calls.Add(1)
	return p.dial(ctx, m)
}

type testSource struct {
	id, node string
	proxies  [2]C.Proxy
}

func (s *testSource) DestinationScope() (string, string) { return s.id, s.node }
func (s *testSource) ManagerProxies() [2]C.Proxy         { return s.proxies }

func fixture(t *testing.T) (*manager, *testSource) {
	t.Helper()
	m := load(filepath.Join(t.TempDir(), "rules.json"))
	m.now = func() time.Time { return time.Unix(1800000000, 0) }
	s := &testSource{strings.Repeat("a", 64), "chosen", [2]C.Proxy{&testProxy{name: "DIRECT"}, &testProxy{name: "chosen"}}}
	SetPrivatePipe(true)
	recording.Store(true)
	SetSource(s)
	SetRuleMode(true)
	current = m
	once = sync.Once{}
	once.Do(func() {})
	t.Cleanup(func() {
		m.mu.Lock()
		if m.historyTimer != nil {
			m.historyTimer.Stop()
			m.historyTimer = nil
		}
		m.mu.Unlock()
		SetSource(nil)
		SetPrivatePipe(false)
		SetPublisher(nil, nil)
		SetRuleMode(true)
		current = nil
		once = sync.Once{}
	})
	return m, s
}

func upsert(t *testing.T, m *manager, s *testSource, r Rule) Status {
	t.Helper()
	revision := m.execute(Command{Action: "status"}).Revision
	out := m.execute(Command{Action: "upsert", Scope: s.id, Revision: &revision, Rule: &r})
	if out.Error != "" {
		t.Fatalf("save: %s", out.Error)
	}
	return out
}

func TestPersistenceExpiryAndUndo(t *testing.T) {
	m, s := fixture(t)
	out := upsert(t, m, s, Rule{Domain: "EXAMPLE.com.", Match: "suffix", Action: "PROXY"})
	if len(out.Rules) != 1 || out.Rules[0].Domain != "example.com" || !out.CanUndo {
		t.Fatal(out)
	}
	reloaded := load(m.path)
	if reloaded.problem != "" || reloaded.state.Revision != 1 || len(reloaded.state.Rules) != 1 {
		t.Fatal("save not durable")
	}
	stale := uint64(0)
	if out := m.execute(Command{Action: "delete", Scope: s.id, Revision: &stale, ID: out.Rules[0].ID}); out.Error != "revision-conflict" {
		t.Fatal("stale writer accepted")
	}
	upsert(t, m, s, Rule{Domain: "example.com", Match: "suffix", Action: "DIRECT", ExpiresAt: 1800000010})
	if len(m.state.Rules) != 1 {
		t.Fatal("duplicate selector")
	}
	metadata := &C.Metadata{Host: "x.example.com", DstPort: 443}
	if r := m.match(s.id, metadata); r == nil || r.Action != "DIRECT" {
		t.Fatal("manual direct missing")
	}
	m.now = func() time.Time { return time.Unix(1800000010, 0) }
	if m.match(s.id, metadata) != nil {
		t.Fatal("expired rule active")
	}
	revision := m.execute(Command{Action: "status"}).Revision
	if out = m.execute(Command{Action: "undo", Scope: s.id, Revision: &revision}); out.Error != "" || out.CanUndo || len(out.Rules) != 1 || out.Rules[0].Action != "PROXY" {
		t.Fatal(out)
	}
	if m.match(s.id, metadata).Action != "PROXY" {
		t.Fatal("undo not applied")
	}
}

func TestMatchingPrecedenceAndIsolation(t *testing.T) {
	m, s := fixture(t)
	upsert(t, m, s, Rule{Domain: "example.com", Match: "suffix", Action: "PROXY"})
	upsert(t, m, s, Rule{Domain: "api.example.com", Match: "exact", Action: "DIRECT"})
	upsert(t, m, s, Rule{Domain: "example.com", Match: "suffix", ProcessPath: `C:\Apps\Browser.exe`, Port: 443, Action: "PROXY"})
	metadata := &C.Metadata{Host: "api.example.com", DstPort: 443, Type: C.HTTP, NetWork: C.TCP}
	scope := s.id
	if LocalAction(scope, metadata) != "DIRECT" {
		t.Fatal("specific domain did not win")
	}
	metadata.ProcessPath = `C:\Apps\Browser.exe`
	if runtime.GOOS == "windows" {
		metadata.ProcessPath = `c:\apps\browser.EXE`
	}
	if LocalAction(scope, metadata) != "PROXY" {
		t.Fatal("process override did not win")
	}
	if runtime.GOOS == "windows" {
		metadata.ProcessPath = `C:/Apps/Browser.exe`
		if LocalAction(scope, metadata) != "PROXY" {
			t.Fatal("Windows path slash mismatch")
		}
	}
	metadata.Host = "notexample.com"
	if LocalAction(scope, metadata) != "" {
		t.Fatal("suffix boundary")
	}
	metadata.Host = "api.example.com"
	metadata.Type = C.INNER
	if LocalAction(scope, metadata) != "" {
		t.Fatal("inner matched")
	}
	metadata.Type = C.HTTP
	SetRuleMode(false)
	if LocalAction(scope, metadata) != "" {
		t.Fatal("non-rule mode matched")
	}
	SetRuleMode(true)
	s.id = strings.Repeat("b", 64)
	if LocalAction(scope, metadata) != "" {
		t.Fatal("changed source matched")
	}
	SetSource(s)
	if LocalAction(scope, metadata) != "" {
		t.Fatal("other scope matched")
	}
}

func TestFailedPersistenceAndCorruptState(t *testing.T) {
	m, s := fixture(t)
	blocked := filepath.Join(t.TempDir(), "blocked")
	if err := os.WriteFile(blocked, []byte("file"), 0600); err != nil {
		t.Fatal(err)
	}
	m.path = filepath.Join(blocked, "rules.json")
	revision := m.execute(Command{Action: "status"}).Revision
	out := m.execute(Command{Action: "upsert", Scope: s.id, Revision: &revision, Rule: &Rule{Domain: "example.com", Match: "exact", Action: "DIRECT"}})
	if out.Error != "write-failed" || m.state.Revision != 0 || len(m.state.Rules) != 0 {
		t.Fatal("failed write activated a rule")
	}
	corrupt := filepath.Join(t.TempDir(), "corrupt.json")
	if err := os.WriteFile(corrupt, []byte(`{"version":1,"rules":[`), 0600); err != nil {
		t.Fatal(err)
	}
	m = load(corrupt)
	if m.execute(Command{Action: "status"}).Error != "state-inaccessible" {
		t.Fatal("corruption hidden")
	}
	if m.execute(Command{Action: "delete", Scope: s.id, Revision: &revision}).Error != "state-inaccessible" {
		t.Fatal("corruption overwritten")
	}
}

func TestTLSProbeMeasuresBothPathsWithoutApplicationRequest(t *testing.T) {
	m, s := fixture(t)
	_ = m
	var requests atomic.Int32
	server := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { requests.Add(1) }))
	defer server.Close()
	if err := ca.AddCertificate(string(server.Certificate().Raw)); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(ca.ResetCertificate)
	for _, p := range s.proxies {
		p := p.(*testProxy)
		p.dial = func(ctx context.Context, _ *C.Metadata) (C.Conn, error) {
			c, err := (&net.Dialer{}).DialContext(ctx, "tcp", server.Listener.Addr().String())
			if err != nil {
				return nil, err
			}
			return &testConn{ExtendedConn: N.NewExtendedConn(c)}, nil
		}
	}
	out := probe(context.Background(), Command{Action: "probe", Scope: s.id, Domain: "example.com", Port: 443, IncludeDirect: true})
	if out.Error != "" || out.Probe == nil {
		t.Fatal(out.Error)
	}
	for _, measurement := range []*Measurement{out.Probe.Direct, out.Probe.Proxy} {
		if measurement == nil || measurement.Successes != 3 || measurement.Total != 3 || measurement.MedianMS == nil || *measurement.MedianMS <= 0 {
			t.Fatalf("bad samples: %+v", measurement)
		}
	}
	if requests.Load() != 0 {
		t.Fatal("sent application request")
	}
	out = probe(context.Background(), Command{Action: "probe", Scope: s.id, Domain: "wrong.invalid", Port: 443})
	if out.Probe.Direct != nil || s.proxies[0].(*testProxy).calls.Load() != 3 || out.Probe.Proxy.Successes != 0 || out.Probe.Proxy.MedianMS != nil {
		t.Fatal("unrequested direct probe or invalid certificate accepted")
	}
	s.proxies[1].(*testProxy).dial = func(context.Context, *C.Metadata) (C.Conn, error) { return nil, errors.New("offline") }
	out = probe(context.Background(), Command{Action: "probe", Scope: s.id, Domain: "example.com", Port: 443})
	if out.Probe.Proxy.Samples[0].Error != "connect-failed" {
		t.Fatal("failure mislabeled")
	}
}

func TestDomainValidation(t *testing.T) {
	for _, s := range []string{"https://example.com", "x.com/path", "*.x.com", "x..com", "x.com\nMATCH,DIRECT", "x.com:443"} {
		if normalize(s) != "" {
			t.Errorf("accepted %q", s)
		}
	}
	if normalize("例子.中国") != "xn--fsqu00a.xn--fiqs8s" {
		t.Fatal("IDNA conversion")
	}
	if validRule(Rule{Domain: "127.0.0.1", Match: "suffix", Action: "DIRECT"}, 0) == nil {
		t.Fatal("IP suffix")
	}
}

func TestDuplicateEditsAndPersistentSizeLimit(t *testing.T) {
	m, s := fixture(t)
	a := upsert(t, m, s, Rule{Domain: "a.example.com", Match: "exact", Action: "DIRECT"}).Rules[0]
	upsert(t, m, s, Rule{Domain: "b.example.com", Match: "exact", Action: "PROXY"})
	a.Domain = "b.example.com"
	revision := m.execute(Command{Action: "status"}).Revision
	if out := m.execute(Command{Action: "upsert", Scope: s.id, Revision: &revision, Rule: &a}); out.Error != "duplicate-rule" {
		t.Fatal("conflicting edit accepted")
	}
	next := diskState{Version: 1, Rules: []Rule{{Domain: strings.Repeat("x", maxRuleBytes)}}}
	if m.persist(next) == nil {
		t.Fatal("wrote a state larger than loader limit")
	}
	if reloaded := load(m.path); reloaded.problem != "" || len(reloaded.state.Rules) != 2 {
		t.Fatal("oversize write replaced valid state")
	}
}

func TestEncryptedHistoryRetentionAndClear(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("DPAPI is a Windows feature")
	}
	m, s := fixture(t)
	at := time.Now()
	m.now = func() time.Time { return at }
	upsert(t, m, s, Rule{Domain: "example.com", Match: "exact", Action: "DIRECT"})
	metadata := &C.Metadata{Host: "example.com", DstPort: 443, NetWork: C.TCP, Type: C.HTTP, Process: "browser.exe", ProcessPath: `C:\Apps\browser.exe`, ProcessID: 12345}
	Observe(s.id, metadata, []string{"DIRECT"}, nil, "cache", false)
	other := strings.Repeat("b", 64)
	Observe(other, metadata, []string{"DIRECT"}, nil, "race", false)
	m.flushHistory()
	if time.Until(m.historyDue) < 30*time.Second {
		t.Fatal("idle expiration was not scheduled")
	}
	Observe(s.id, metadata, []string{"DIRECT"}, nil, "cache", false)
	if time.Until(m.historyDue) > 3*time.Second {
		t.Fatal("idle timer delayed a new observation")
	}
	m.flushHistory()
	data, err := os.ReadFile(m.historyPath())
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(data, []byte("example.com")) || bytes.Contains(data, []byte("browser.exe")) {
		t.Fatal("history is plaintext")
	}
	reloaded := load(m.path)
	if reloaded.historyError != "" || len(reloaded.history) != 2 {
		t.Fatal("history not restored")
	}
	for _, r := range reloaded.history {
		if r.PID != 12345 {
			t.Fatal("PID lost")
		}
	}
	revision := m.execute(Command{Action: "status"}).Revision
	out := m.execute(Command{Action: "clear-history", Scope: s.id, Revision: &revision})
	if out.HistoryError != "" || len(out.History) != 0 || len(out.Rules) != 1 {
		t.Fatal("clear affected rules or failed")
	}
	reloaded = load(m.path)
	if len(reloaded.history) != 1 {
		t.Fatal("clear not durable or crossed scope")
	}
	for _, r := range reloaded.history {
		if r.Scope != other {
			t.Fatal("wrong scope retained")
		}
	}
	m.now = func() time.Time { return at.Add(historyLifetime + time.Second) }
	m.flushHistory()
	reloaded = load(m.path)
	if len(reloaded.history) != 0 {
		t.Fatal("expired history retained")
	}
	if err = os.WriteFile(m.historyPath(), []byte("broken"), 0600); err != nil {
		t.Fatal(err)
	}
	reloaded = load(m.path)
	if reloaded.historyError != "history-unavailable" || reloaded.problem != "" || len(reloaded.state.Rules) != 1 {
		t.Fatal("corrupt history affected manual rules")
	}
	reloaded.historyDirty = true
	reloaded.flushHistory()
	data, err = os.ReadFile(m.historyPath())
	if err != nil || string(data) != "broken" || reloaded.historyError != "history-unavailable" {
		t.Fatal("corruption silently overwritten")
	}
}

func TestHistorySortIsStable(t *testing.T) {
	m, s := fixture(t)
	for _, domain := range []string{"z.example.com", "a.example.com", "m.example.com"} {
		r := Row{Domain: domain, Port: 443, Network: "tcp", LastSeen: m.now().Unix(), Scope: s.id}
		m.history[domain] = r
	}
	for i := 0; i < 10; i++ {
		out := m.execute(Command{Action: "status"})
		if len(out.History) != 3 || out.History[0].Domain != "a.example.com" || out.History[1].Domain != "m.example.com" || out.History[2].Domain != "z.example.com" {
			t.Fatal("equal-time rows shuffled")
		}
	}
}

func TestHistoryObservationDuringPersistence(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("DPAPI is a Windows feature")
	}
	m, s := fixture(t)
	m.now = time.Now
	metadata := &C.Metadata{Host: "example.com", DstPort: 443, NetWork: C.TCP, Type: C.HTTP}
	var workers sync.WaitGroup
	for i := 0; i < 3; i++ {
		workers.Add(1)
		go func() {
			defer workers.Done()
			for j := 0; j < 20; j++ {
				Observe(s.id, metadata, []string{"DIRECT"}, nil, "cache", false)
				m.execute(Command{Action: "status"})
			}
		}()
	}
	workers.Add(1)
	go func() {
		defer workers.Done()
		for i := 0; i < 4; i++ {
			m.flushHistory()
		}
	}()
	workers.Wait()
	m.flushHistory()
	reloaded := load(m.path)
	if len(reloaded.history) != 1 {
		t.Fatal("missing concurrently observed row")
	}
	for _, r := range reloaded.history {
		if r.Count != 60 {
			t.Fatalf("lost observations: %d", r.Count)
		}
	}
}
