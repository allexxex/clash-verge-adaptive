package subbridge

import (
	"bytes"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"go.yaml.in/yaml/v3"
)

const syncRoot = "/bridge/s/" + testReadToken + "/"

func confirmSite(site http.Handler, token, contentType, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodPost, "/bridge/v1/rules/confirm", strings.NewReader(body))
	r.Header.Set("Authorization", "Bearer "+token)
	r.Header.Set("Content-Type", contentType)
	w := httptest.NewRecorder()
	site.ServeHTTP(w, r)
	return w
}

func requireSiteLabel(t *testing.T, site http.Handler, expected string) {
	t.Helper()
	y := requestSite(site, "GET", syncRoot+"sync.yaml", "", nil)
	requireSiteStatus(t, y, 200)
	var doc map[string][]map[string]string
	if err := yaml.Unmarshal(y.Body.Bytes(), &doc); err != nil || len(doc) != 1 || len(doc["proxies"]) != 1 {
		t.Fatalf("unexpected status provider: %v", err)
	}
	p := doc["proxies"][0]
	if len(p) != 2 || p["type"] != "reject" || p["name"] != expected {
		t.Fatalf("unexpected reject proxy: %v", p)
	}
	ss := requestSite(site, "GET", syncRoot+"sync.txt", "", nil)
	requireSiteStatus(t, ss, 200)
	decoded, err := base64.StdEncoding.DecodeString(ss.Body.String())
	if err != nil {
		t.Fatal(err)
	}
	u, err := url.Parse(string(decoded))
	if err != nil || u.Scheme != "ss" || u.User == nil || u.Host != "sync.invalid:1" || u.RawQuery != "" || u.Path != "" || u.Fragment != expected {
		t.Fatalf("unexpected status URI: %v", err)
	}
	placeholder, err := base64.RawURLEncoding.DecodeString(u.User.String())
	if err != nil || string(placeholder) != "aes-128-gcm:display-only" {
		t.Fatal("invalid display placeholder")
	}
}

func TestSiteDisplayAndConfirmation(t *testing.T) {
	site, path := newTestSite(t)
	initial := requestSite(site, "GET", "/v1/rules", testWriteToken, nil)
	requireSiteStatus(t, initial, 404)
	id := initial.Header().Get("X-CVA-Sync-User")
	if !regexp.MustCompile("^[A-F0-9]{12}$").MatchString(id) || id != site.displayID() || initial.Header().Get("X-CVA-Synced-At") != "" {
		t.Fatal("missing display ID or fabricated initial time")
	}
	prefix := "仅展示 · UID " + id + " · "
	requireSiteLabel(t, site, prefix+"待首次同步")
	restarted, err := NewSite(path, testWriteToken, testReadToken, "https://rules.example/bridge")
	if err != nil {
		t.Fatal(err)
	}
	requireSiteLabel(t, restarted, prefix+"待首次同步")
	for _, file := range []string{"sync.yaml", "sync.txt"} {
		requireSiteStatus(t, requestSite(site, "GET", "/s/"+testWriteToken+"/"+file, "", nil), 404)
		head := requestSite(site, "HEAD", syncRoot+file, "", nil)
		requireSiteStatus(t, head, 200)
		if head.Body.Len() != 0 || head.Header().Get("ETag") == "" {
			t.Fatal("status HEAD missing cache validator or sent a body")
		}
		r := httptest.NewRequest("GET", syncRoot+file, nil)
		r.Header.Set("If-None-Match", head.Header().Get("ETag"))
		w := httptest.NewRecorder()
		site.ServeHTTP(w, r)
		requireSiteStatus(t, w, 304)
	}
	now := time.Date(2026, 12, 14, 2, 20, 30, 123000000, time.UTC)
	site.now = func() time.Time { return now }
	snapshot := testSnapshot(t, 3, Rule{Host: "one.example", Port: 443, Path: "PROXY"})
	data := snapshotJSON(t, snapshot)
	body := `{"version":"3","digest":"` + snapshot.Digest + `"}`
	requireSiteStatus(t, confirmSite(site, testWriteToken, "application/json", body), 409)
	sent := requestSite(site, "PUT", "/v1/rules", testWriteToken, data)
	requireSiteStatus(t, sent, 204)
	if sent.Header().Get("X-CVA-Synced-At") != "2026-12-14T02:20:30.123Z" || sent.Header().Get("X-CVA-Sync-User") != id {
		t.Fatal("wrong initial commit headers")
	}
	now = now.Add(time.Hour)
	retry := requestSite(site, "PUT", "/v1/rules", testWriteToken, data)
	requireSiteStatus(t, retry, 204)
	if retry.Header().Get("X-CVA-Synced-At") != sent.Header().Get("X-CVA-Synced-At") {
		t.Fatal("idempotent PUT refreshed the timestamp")
	}
	requireSiteLabel(t, site, prefix+"同步成功 2026-12-14 10:20:30 UTC+8 · v3")
	provider := requestSite(site, "GET", syncRoot+"proxy.yaml", "", nil)
	receipt := confirmSite(site, testWriteToken, "application/json", body)
	requireSiteStatus(t, receipt, 204)
	if receipt.Header().Get("X-Read-Hash") != hash([]byte(testReadToken)) || receipt.Header().Get("X-CVA-Synced-At") != "2026-12-14T03:20:30.123Z" || receipt.Header().Get("X-CVA-Sync-User") != id {
		t.Fatal("wrong confirmation headers")
	}
	restored, err := NewSite(path, testWriteToken, testReadToken, "https://rules.example/bridge")
	if err != nil {
		t.Fatal(err)
	}
	requireSiteLabel(t, restored, prefix+"同步成功 2026-12-14 11:20:30 UTC+8 · v3")
	get := requestSite(restored, "GET", "/v1/rules", testWriteToken, nil)
	if !bytes.Equal(get.Body.Bytes(), data) || get.Header().Get("X-CVA-Synced-At") != receipt.Header().Get("X-CVA-Synced-At") || requestSite(restored, "GET", syncRoot+"proxy.yaml", "", nil).Header().Get("ETag") != provider.Header().Get("ETag") {
		t.Fatal("confirmation changed rule bytes, ETag, or lost its time after restart")
	}
}

func TestSiteRejectsStaleOrMalformedConfirmation(t *testing.T) {
	site, _ := newTestSite(t)
	snapshot := testSnapshot(t, ^uint64(0))
	sent := requestSite(site, "PUT", "/v1/rules", testWriteToken, snapshotJSON(t, snapshot))
	requireSiteStatus(t, sent, 204)
	const max = "18446744073709551615"
	body := `{"version":"` + max + `","digest":"` + snapshot.Digest + `"}`
	denied := confirmSite(site, testReadToken, "application/json", body)
	requireSiteStatus(t, denied, 401)
	if denied.Header().Get("X-CVA-Sync-User") != "" || denied.Header().Get("X-Read-Hash") != "" || denied.Header().Get("X-CVA-Synced-At") != "" {
		t.Fatal("identity leaked to unauthenticated caller")
	}
	requireSiteStatus(t, confirmSite(site, testWriteToken, "text/plain", body), 415)
	requireSiteStatus(t, confirmSite(site, testWriteToken, "application/json", strings.Repeat(" ", 1025)), 413)
	for _, invalid := range []string{
		strings.Replace(body, max, "03", 1),
		strings.Replace(body, max, "18446744073709551616", 1),
		strings.Replace(body, `"`+max+`"`, max, 1),
		strings.Replace(body, `"digest"`, `"digest":null,"digest"`, 1),
		strings.Replace(body, `"version"`, `"extra":1,"version"`, 1),
		strings.Replace(body, snapshot.Digest, strings.ToUpper(snapshot.Digest), 1),
		body + body,
	} {
		requireSiteStatus(t, confirmSite(site, testWriteToken, "application/json", invalid), 400)
	}
	for _, stale := range []string{strings.Replace(body, max, "2", 1), strings.Replace(body, snapshot.Digest, strings.Repeat("b", 64), 1)} {
		requireSiteStatus(t, confirmSite(site, testWriteToken, "application/json", stale), 409)
	}
	get := requestSite(site, "GET", "/v1/rules", testWriteToken, nil)
	if sent.Header().Get("X-CVA-Synced-At") != get.Header().Get("X-CVA-Synced-At") {
		t.Fatal("failure refreshed confirmation")
	}
	requireSiteStatus(t, confirmSite(site, testWriteToken, "application/json", body), 204)
}

func TestSiteLegacyAndInterruptedReceipt(t *testing.T) {
	path := filepath.Join(t.TempDir(), "site.state")
	reopen := func() *ruleSite {
		h, err := NewSite(path, testWriteToken, testReadToken, "https://rules.example/bridge")
		if err != nil {
			t.Fatal(err)
		}
		return h.(*ruleSite)
	}
	legacy := snapshotJSON(t, testSnapshot(t, 1))
	if err := SaveState(path, legacy); err != nil {
		t.Fatal(err)
	}
	site := reopen()
	prefix := "仅展示 · UID " + site.displayID() + " · "
	requireSiteLabel(t, site, prefix+"同步时间未知 · v1 · 仅保护规则")
	retry := requestSite(site, "PUT", "/v1/rules", testWriteToken, legacy)
	requireSiteStatus(t, retry, 204)
	if retry.Header().Get("X-CVA-Synced-At") != "" {
		t.Fatal("old snapshot was assigned a timestamp")
	}
	now := time.Date(2026, 12, 14, 19, 0, 0, 0, time.UTC)
	site.now = func() time.Time { return now }
	requireSiteStatus(t, requestSite(site, "PUT", "/v1/rules", testWriteToken, snapshotJSON(t, testSnapshot(t, 2))), 204)
	next, err := site.prepare(testSnapshot(t, 3))
	if err != nil {
		t.Fatal(err)
	}
	now = now.Add(time.Hour)
	if err := site.saveSync(next); err != nil {
		t.Fatal(err)
	}
	// The last PUT stopped before the signed snapshot was replaced.
	requireSiteLabel(t, reopen(), prefix+"同步成功 2026-12-15 03:00:00 UTC+8 · v2 · 仅保护规则")
	if err := SaveState(path, legacy); err != nil {
		t.Fatal(err)
	}
	requireSiteLabel(t, reopen(), prefix+"同步时间未知 · v1 · 仅保护规则")
	if err := SaveState(path+".sync", []byte("{")); err != nil {
		t.Fatal(err)
	}
	if _, err := NewSite(path, testWriteToken, testReadToken, "https://rules.example/bridge"); err == nil {
		t.Fatal("corrupt sync metadata silently accepted")
	}
}

func TestSiteConcurrentConfirmationKeepsNewestCommit(t *testing.T) {
	site, path := newTestSite(t)
	old := testSnapshot(t, 1)
	requireSiteStatus(t, requestSite(site, "PUT", "/v1/rules", testWriteToken, snapshotJSON(t, old)), 204)
	body := `{"version":"1","digest":"` + old.Digest + `"}`
	latest := snapshotJSON(t, testSnapshot(t, 2))
	result := make(chan int, 1)
	go func() {
		result <- confirmSite(site, testWriteToken, "application/json", body).Code
	}()
	published := requestSite(site, "PUT", "/v1/rules", testWriteToken, latest)
	requireSiteStatus(t, published, 204)
	if code := <-result; code != 204 && code != 409 {
		t.Fatalf("unexpected confirmation status %d", code)
	}
	requireSiteStatus(t, confirmSite(site, testWriteToken, "application/json", body), 409)
	restored, err := NewSite(path, testWriteToken, testReadToken, "https://rules.example/bridge")
	if err != nil {
		t.Fatal(err)
	}
	get := requestSite(restored, "GET", "/v1/rules", testWriteToken, nil)
	if !bytes.Equal(get.Body.Bytes(), latest) || get.Header().Get("X-CVA-Synced-At") != published.Header().Get("X-CVA-Synced-At") {
		t.Fatal("concurrent confirmation replaced newer version or timestamp")
	}
}
