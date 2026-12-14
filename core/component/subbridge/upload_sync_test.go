package subbridge

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"go.yaml.in/yaml/v3"
)

func TestSyncReceiptAndConfirmation(t *testing.T) {
	const id = "ABC012345678"
	const initial = "2026-12-14T02:20:30.123Z"
	const later = "2026-12-14T03:21:31Z"
	var mu sync.Mutex
	var current Snapshot
	var calls []string
	var mode string
	var at string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		calls = append(calls, r.Method+" "+r.URL.Path)
		if r.Header.Get("Authorization") != "Bearer "+testWriteToken {
			t.Error("missing write authorization")
		}
		w.Header().Set("X-Read-Hash", hash([]byte(testReadToken)))
		if mode != "legacy" {
			w.Header().Set("X-CVA-Sync-User", id)
		}
		switch r.Method {
		case "GET":
			if current.Version == 0 {
				http.NotFound(w, r)
				return
			}
			if mode == "invalid" {
				w.Header().Set("X-CVA-Sync-User", "bad-user")
			}
			if mode != "legacy" {
				w.Header().Set("X-CVA-Synced-At", at)
			}
			_ = json.NewEncoder(w).Encode(current)
			return
		case "PUT":
			if json.NewDecoder(r.Body).Decode(&current) != nil || ValidateSnapshot(current) != nil {
				t.Error("invalid signed snapshot")
			}
			at = initial
		case "POST":
			body, err := io.ReadAll(r.Body)
			if err != nil || r.Header.Get("Content-Type") != "application/json" || string(body) != `{"version":"`+strconv.FormatUint(current.Version, 10)+`","digest":"`+current.Digest+`"}` {
				t.Error("unexpected confirmation payload")
			}
			switch mode {
			case "conflict":
				w.WriteHeader(409)
				return
			case "wrong":
				w.Header().Set("X-CVA-Sync-User", "111111111111")
			case "timestamp":
				w.Header().Set("X-CVA-Synced-At", "2026-12-14T00:01:00+08:00")
				w.WriteHeader(204)
				return
			case "missing":
				w.WriteHeader(204)
				return
			case "legacy":
				t.Error("legacy website received confirmation")
			}
			at = later
		}
		if mode != "legacy" {
			w.Header().Set("X-CVA-Synced-At", at)
		}
		w.WriteHeader(204)
	}))
	defer srv.Close()
	switchMode := func(want, next string) {
		t.Helper()
		mu.Lock()
		defer mu.Unlock()
		if strings.Join(calls, ",") != want {
			t.Fatalf("unexpected calls: %v", calls)
		}
		mode, calls = next, nil
	}
	p := fixturePublisher(t, func() string { return testScope })
	doAction(t, p, remoteAction(srv.URL))
	doAction(t, p, Action{Action: "bind", Scope: testScope})
	p.Observe(testScope, "fixture.example", 8443, true)
	publish := Action{Action: "publish", Scope: testScope}
	check := func(version uint64, uid, timestamp string, failed bool) {
		t.Helper()
		state := p.State()
		manager := p.ManagerSummary()
		for _, m := range []map[string]any{state, manager} {
			gotUID, _ := m["syncUserId"].(string)
			gotTime, _ := m["syncedAt"].(string)
			if m["version"] != version || gotUID != uid || gotTime != timestamp || (m["error"] != "") != failed {
				t.Fatalf("bad receipt for v%d: UID %q time %q error %v", version, gotUID, gotTime, m["error"])
			}
		}
		if _, ok := manager["onlyProtected"]; ok {
			t.Fatal("unexpected new manager field")
		}
	}
	check(0, "", "", false)
	doAction(t, p, publish)
	check(1, id, initial, false)
	const put = "GET /v1/rules,PUT /v1/rules"
	const confirm = "GET /v1/rules,POST /v1/rules/confirm"
	switchMode(put, "conflict")
	for _, next := range []string{"wrong", "timestamp", "missing", "invalid"} {
		if p.Action(publish) == nil {
			t.Fatal("failed sync was reported as successful")
		}
		check(1, id, initial, true)
		switchMode(confirm, next)
	}
	if p.Action(publish) == nil {
		t.Fatal("malformed capability accepted")
	}
	switchMode("GET /v1/rules", "")
	restart := func() {
		t.Helper()
		q, err := OpenPublisher(p.file, p.data.Local.Base, p.scope)
		if err != nil {
			t.Fatal(err)
		}
		p.client.CloseIdleConnections()
		p = q
	}
	restart()
	check(1, id, initial, true)
	p.tick(p.next.Add(-time.Second))
	switchMode("", "")
	p.tick(p.next)
	check(1, id, later, false)
	switchMode(confirm, "")
	restart()
	check(1, id, later, false)
	doAction(t, p, publish)
	switchMode(confirm, "")
	p.Observe(testScope, "fixture.example", 8443, false)
	doAction(t, p, publish)
	switchMode(put, "legacy")
	check(2, id, initial, false)
	settings := remoteAction(srv.URL)
	settings.UploadMinutes++
	doAction(t, p, settings)
	check(2, id, initial, false)
	settings.WriteToken = strings.Repeat("x", 36)
	doAction(t, p, settings)
	check(0, "", "", false)
	restart()
	check(0, "", "", false)
	doAction(t, p, remoteAction(srv.URL))
	doAction(t, p, publish)
	switchMode("GET /v1/rules", "legacy")
	check(2, "", "", false)
	p.Observe(testScope, "fixture.example", 8443, true)
	doAction(t, p, publish)
	switchMode(put, "")
	check(3, "", "", false)
	if links, _ := p.Links(); links["sync"] != "" || links["syncShadow"] != "" {
		t.Fatal("legacy website does not support status links")
	}
	doAction(t, p, publish)
	switchMode(confirm, "")
	settings = remoteAction(srv.URL)
	settings.ReadToken = strings.Repeat("y", 36)
	doAction(t, p, settings)
	check(0, "", "", false)
	doAction(t, p, remoteAction(srv.URL))
	doAction(t, p, publish)
	switchMode(confirm, "")
	doAction(t, p, remoteAction("https://other.example"))
	check(0, "", "", false)
	p.client.CloseIdleConnections()
}

func TestStatusExample(t *testing.T) {
	p := fixturePublisher(t, func() string { return testScope })
	if _, err := p.LocalSite(filepath.Join(t.TempDir(), "site.bin")); err != nil {
		t.Fatal(err)
	}
	links, interval := p.Links()
	if !strings.HasSuffix(links["sync"], "/sync.yaml") || !strings.HasSuffix(links["syncShadow"], "/sync.txt") {
		t.Fatal("missing local links before first publish")
	}
	for _, selected := range []string{"同步状态（仅展示）", "cva-sync-status", "仅展示 · UID 123456ABCDEF · 待首次同步"} {
		if _, err := p.Example(selected); err == nil {
			t.Fatal("status accepted as a selected exit")
		}
	}
	example, err := p.Example("Selected")
	if err != nil {
		t.Fatal(err)
	}
	var cfg struct {
		Status map[string]struct {
			Interval int
			URL      string
			Proxy    string
			Health   map[string]bool `yaml:"health-check"`
		} `yaml:"proxy-providers"`
		Groups []struct {
			Name, Type string
			Use        []string
			Proxies    []string
			Empty      string `yaml:"empty-fallback"`
		} `yaml:"proxy-groups"`
		Rules []string
	}
	if err := yaml.Unmarshal(example, &cfg); err != nil {
		t.Fatal(err)
	}
	status := cfg.Status["cva-sync-status"]
	if enabled, ok := status.Health["enable"]; !ok || enabled || status.Interval != interval || status.URL != links["sync"] || status.Proxy != "DIRECT" {
		t.Fatal("invalid display provider")
	}
	if len(cfg.Groups) != 1 || len(cfg.Status) != 1 || len(cfg.Rules) != 3 || cfg.Rules[2] != "MATCH,Selected" {
		t.Fatal("unexpected traffic handling")
	}
	g := cfg.Groups[0]
	if g.Name != "同步状态（仅展示）" || g.Type != "select" || g.Empty != "REJECT" || len(g.Proxies) > 0 || len(g.Use) != 1 || g.Use[0] != "cva-sync-status" {
		t.Fatal("invalid group")
	}
	doAction(t, p, remoteAction("https://legacy.example"))
	example, err = p.Example("Selected")
	if err != nil || strings.Contains(string(example), "cva-sync-status") {
		t.Fatal("remote example enabled an unconfirmed capability")
	}
}
