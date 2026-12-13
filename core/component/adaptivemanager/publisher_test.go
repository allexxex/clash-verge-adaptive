package adaptivemanager

import (
	"path/filepath"
	"strings"
	"testing"

	"github.com/metacubex/mihomo/component/subbridge"
	C "github.com/metacubex/mihomo/constant"
)

func TestAutoNetworkReadinessAndPrivatePipe(t *testing.T) {
	m, s := fixture(t)
	id := s.id
	s.id = ""
	SetSource(s)
	if Capture() != "" {
		t.Fatal("unknown network accepted")
	}
	s.id = id
	if Capture() != id {
		t.Fatal("did not recover after initial network discovery")
	}
	upsert(t, m, s, Rule{Domain: "example.org", Match: "suffix", Action: "DIRECT"})
	meta := &C.Metadata{Host: "www.example.org", NetWork: C.UDP, Type: C.HTTP}
	if LocalAction(id, meta) != "" {
		t.Fatal("UDP manual override")
	}
	meta.NetWork = C.TCP
	if LocalAction(id, meta) != "DIRECT" {
		t.Fatal("TCP override missing")
	}
	SetPrivatePipe(false)
	if Capture() != "" || LocalAction(id, meta) != "" || Recording() {
		t.Fatal("manager outside private listener")
	}
}

func TestSharedManualRevisionAndUndo(t *testing.T) {
	m, s := fixture(t)
	p, err := subbridge.OpenPublisher(filepath.Join(t.TempDir(), "manager.db"), "http://127.0.0.1:19683", func() string { return s.id })
	if err != nil {
		t.Fatal(err)
	}
	p.Start()
	defer p.Close()
	SetPublisher(p, nil)
	host := "sample.example.org"
	apply := func(action, path string) {
		t.Helper()
		if err := p.Action(subbridge.Action{Action: action, Scope: s.id, Host: host, Port: 443, Path: path}); err != nil {
			t.Fatal(err)
		}
	}
	apply("bind", "")
	p.Observe(s.id, host, 443, true)
	apply("withdraw", "")
	if p.Override(s.id, host, 443) != "PROXY" {
		t.Fatal("fixture withdrawal failed")
	}
	rule := Rule{Domain: host, Port: 443, Match: "exact", Action: "DIRECT"}
	out := upsert(t, m, s, rule)
	if len(out.Rules) != 1 || out.Rules[0].Publication != "shared" || p.Override(s.id, host, 443) != "DIRECT" {
		t.Fatal("missing shared override")
	}
	out = m.execute(Command{Action: "undo", Scope: s.id, Revision: &out.Revision})
	if out.Error != "" || p.Override(s.id, host, 443) != "PROXY" || len(out.Rules) != 0 {
		t.Fatal("undo incorrectly revived a withdrawn DIRECT", out.Error)
	}
	// Change the publication UI after manager.execute has taken its
	// snapshot, before it acquires the publisher's compare-and-swap lock.
	apply("rule", "PROXY")
	m.mu.Lock()
	conflict, handled := m.executeShared(Command{Action: "upsert", Scope: s.id, Revision: &out.Revision, Rule: &rule}, activeSource(), out)
	m.mu.Unlock()
	if !handled || conflict.Error != "revision-conflict" || p.Override(s.id, host, 443) != "PROXY" {
		t.Fatal("stale shared edit accepted")
	}
	before := m.execute(Command{Action: "status"})
	apply("withdraw", "")
	after := m.execute(Command{Action: "delete", Scope: s.id, ID: before.Rules[0].ID, Revision: &before.Revision})
	if after.Error != "revision-conflict" || p.Override(s.id, host, 443) != "PROXY" {
		t.Fatal("stale delete accepted")
	}
	s.id = strings.Repeat("b", 64)
	if current := m.execute(Command{Action: "status"}); len(current.Rules) > 0 || current.CanUndo {
		t.Fatal("shared rules crossed scopes")
	}
}

func TestManagerProtectedTargetsAndNoPublisher(t *testing.T) {
	m, s := fixture(t)
	upsert(t, m, s, Rule{Domain: "com", Match: "suffix", Action: "DIRECT"})
	if LocalAction(s.id, &C.Metadata{NetWork: C.TCP, Type: C.HTTP, Host: "chatgpt.com"}) != "" {
		t.Fatal("suffix overrode fixed protection")
	}
	status := m.execute(Command{Action: "status"})
	req := Command{Action: "upsert", Scope: s.id, Revision: &status.Revision, Rule: &Rule{Domain: "chatgpt.com", Match: "exact", Port: 443, Action: "DIRECT"}}
	if r := m.execute(req); r.Error != "protected-domain" {
		t.Fatal(r.Error)
	}
	req.Rule.Domain = "sample.example.org"
	if r := m.execute(req); r.Error != "publisher-unavailable" {
		t.Fatal("silently created local-only rule", r.Error)
	}
}
