package subbridge

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func fixturePublisher(t *testing.T, scope func() string) *Publisher {
	t.Helper()
	p, e := OpenPublisher(filepath.Join(t.TempDir(), "rules.bin"), "http://127.0.0.1:18770", scope)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { p.client.CloseIdleConnections() })
	return p
}
func doAction(t *testing.T, p *Publisher, a Action) {
	t.Helper()
	if e := p.Action(a); e != nil {
		t.Fatal(e)
	}
}
func remoteAction(base string) Action {
	return Action{Action: "settings", Site: base, ReadToken: testReadToken, WriteToken: testWriteToken, Enabled: true, PullMinutes: 13, UploadMinutes: 1}
}
func TestPublisherScopeRestartAndPermanentStorage(t *testing.T) {
	id := testScope
	scope := func() string { return id }
	p := fixturePublisher(t, scope)
	if p.data.Enabled || p.data.Upload != 5 || p.data.Pull != 60 {
		t.Fatal("unsafe defaults")
	}
	p.Observe(id, "no-consent.test", 443, true)
	doAction(t, p, Action{Action: "bind", Scope: id})
	p.Observe(id, "api.openai.com", 443, true)
	for i := 0; i < 5100; i++ {
		p.Observe(id, fmt.Sprintf("host%d.example", i), 443, true)
	}
	p.Observe(id, "host2.example", 443, false)
	doAction(t, p, Action{Action: "rule", Host: "manual.example", Port: 8443, Path: "PROXY", Scope: id})
	id = strings.Repeat("b", 64)
	if p.Override(id, "manual.example", 8443) != "" {
		t.Fatal("override crossed scope")
	}
	if p.Action(Action{Action: "publish", Scope: testScope}) == nil {
		t.Fatal("stale scope")
	}
	p.Observe(id, "skip.example", 443, true)
	doAction(t, p, Action{Action: "bind", Scope: id})
	p.Observe(id, "host1.example", 443, false)
	if e := p.flush(); e != nil {
		t.Fatal(e)
	}
	old := time.Now().Add(-400 * 24 * time.Hour)
	if e := os.Chtimes(p.file, old, old); e != nil {
		t.Fatal(e)
	}
	q, e := OpenPublisher(p.file, p.data.Local.Base, scope)
	if e != nil {
		t.Fatal(e)
	}
	if len(q.data.Records[id]) != 1 || q.data.Records[id]["host1.example:443"].Learned != "PROXY" {
		t.Fatal("bad isolated scope")
	}
	id = testScope
	doAction(t, q, Action{Action: "bind", Scope: id})
	if len(q.data.Records[id]) != 5101 || q.data.Records[id]["host1.example:443"].Learned != "DIRECT" || q.data.Records[id]["host2.example:443"].Learned != "PROXY" || q.Override(id, "manual.example", 8443) != "PROXY" {
		t.Fatal("long-lived restore mismatch")
	}
	if q.data.Local != p.data.Local {
		t.Fatal("links changed")
	}
}
func TestPublisherEditsAtomic(t *testing.T) {
	p := fixturePublisher(t, func() string { return testScope })
	doAction(t, p, Action{Action: "bind", Scope: testScope})
	p.Observe(testScope, "target.example", 443, false)
	if err := p.flush(); err != nil {
		t.Fatal(err)
	}
	p.file = t.TempDir() // not a regular file
	for _, a := range []Action{{Action: "rule", Scope: testScope, Host: "target.example", Port: 443, Path: "DIRECT"}, remoteAction("https://rule.example"), {Action: "revoke"}} {
		if err := p.Action(a); err == nil {
			t.Fatal("unexpected save success")
		}
		if p.data.Enabled || p.data.Remote.Base != "" || p.data.PendingRevoke || p.Override(testScope, "target.example", 443) != "" {
			t.Fatal("failed edit affected active routing")
		}
	}
}
func TestPublisherVersionsRetryAndRevocation(t *testing.T) {
	site, _ := newTestSite(t)
	var down atomic.Bool
	var writes atomic.Int32
	var captured string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.UserAgent() != "Clash-Verge-Adaptive-RulePublisher/1.0" {
			t.Error("publisher user agent missing")
		}
		if r.Method == "PUT" {
			writes.Add(1)
			if down.Load() {
				w.WriteHeader(503)
				return
			}
			b, _ := io.ReadAll(r.Body)
			captured = string(b)
			r.Body = io.NopCloser(strings.NewReader(captured))
		}
		site.ServeHTTP(w, r)
	}))
	defer server.Close()
	var id = testScope
	p := fixturePublisher(t, func() string { return id })
	doAction(t, p, remoteAction(server.URL))
	doAction(t, p, Action{Action: "bind", Scope: id})
	if p.Action(Action{Action: "publish", Scope: id}) == nil || writes.Load() != 0 {
		t.Fatal("published unintended empty snapshot")
	}
	p.Observe(id, "exact.example", 443, true)
	p.tick(p.next.Add(-time.Second))
	if writes.Load() != 0 {
		t.Fatal("early upload")
	}
	p.tick(p.next)
	if p.data.Version != 1 || writes.Load() != 1 {
		t.Fatal("timer", p.State()["error"])
	}
	for _, value := range []string{testScope, testWriteToken, testReadToken, "Learned", "Manual", "Updated", "Remote", "Local"} {
		if strings.Contains(captured, value) {
			t.Fatal("private data in upload")
		}
	}
	p.tick(p.next)
	if writes.Load() != 1 {
		t.Fatal("duplicate upload")
	}
	id = strings.Repeat("a", 64)
	p.tick(p.next)
	if writes.Load() != 1 {
		t.Fatal("changed network should pause")
	}
	id = testScope
	p.Observe(id, "exact.example", 443, false)
	down.Store(true)
	p.tick(p.next)
	if p.data.Version != 1 || p.remoteErr == "" {
		t.Fatal("no warning or lost old version")
	}
	down.Store(false)
	p.tick(p.next)
	if p.data.Version != 2 || p.remoteErr != "" || !strings.Contains(captured, "PROXY") {
		t.Fatal("retry did not correct")
	}
	down.Store(true)
	if p.Action(Action{Action: "revoke"}) == nil || p.data.Enabled || !p.data.PendingRevoke {
		t.Fatal("pending revoke was lost")
	}
	other := remoteAction(server.URL)
	other.Enabled, other.ReadToken, other.WriteToken = false, strings.Repeat("a", 32), strings.Repeat("b", 32)
	if p.Action(other) == nil || p.data.Remote.Read != testReadToken || !p.data.PendingRevoke {
		t.Fatal("pending withdrawal must not follow a change of account")
	}
	q, e := OpenPublisher(p.file, p.data.Local.Base, p.scope)
	if e != nil {
		t.Fatal(e)
	}
	defer q.client.CloseIdleConnections()
	if !q.data.PendingRevoke || q.data.Pull != 13 || q.data.Upload != 1 {
		t.Fatal("settings lost")
	}
	down.Store(false)
	id = ""
	q.tick(q.next)
	if q.data.PendingRevoke || q.data.Version != 3 || !strings.Contains(captured, "\"rules\":[]") {
		t.Fatal("withdrawal did not retry")
	}
	q.tick(q.next.Add(10 * 365 * 24 * time.Hour))
	if q.data.Version != 3 || q.data.Enabled {
		t.Fatal("revocation was undone")
	}
}
func TestPublisherConcurrentEdits(t *testing.T) {
	p := fixturePublisher(t, func() string { return testScope })
	p.Start()
	defer p.Close()
	doAction(t, p, Action{Action: "bind", Scope: testScope})
	var g sync.WaitGroup
	for i := 0; i < 6; i++ {
		g.Add(1)
		go func(j int) {
			defer g.Done()
			for k := 0; k < 100; k++ {
				h := fmt.Sprintf("d%d-%d.example", j, k)
				p.Observe(testScope, h, 443, true)
				_ = p.Override(testScope, h, 443)
				if k%20 == 0 {
					_, _ = json.Marshal(p.State())
				}
			}
		}(i)
	}
	for i := 0; i < 8; i++ {
		doAction(t, p, Action{Action: "rule", Scope: testScope, Host: "fixed.example", Port: 443, Path: "PROXY"})
	}
	g.Wait()
	if len(p.State()["rules"].([]viewRule)) != 601 {
		t.Fatal("concurrent updates lost")
	}
}
func TestPublisherPairAndRedirectProtection(t *testing.T) {
	p := fixturePublisher(t, func() string { return testScope })
	var redirected atomic.Bool
	sink := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { redirected.Store(true) }))
	defer sink.Close()
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, sink.URL, 307) }))
	defer s.Close()
	doAction(t, p, remoteAction(s.URL))
	doAction(t, p, Action{Action: "bind", Scope: testScope})
	p.Observe(testScope, "test.example", 8443, true)
	if p.Action(Action{Action: "publish", Scope: testScope}) == nil || redirected.Load() {
		t.Fatal("unsafe redirection")
	}
	site, _ := newTestSite(t)
	target := httptest.NewServer(site)
	defer target.Close()
	settings := remoteAction(target.URL)
	settings.ReadToken = strings.Repeat("f", 32)
	doAction(t, p, settings)
	if p.Action(Action{Action: "publish", Scope: testScope}) == nil || site.current != nil {
		t.Fatal("incorrect read token was accepted")
	}
}
