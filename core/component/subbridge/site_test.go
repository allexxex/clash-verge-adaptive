package subbridge

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

const testWriteToken = "write_012345678901234567890123456789"
const testReadToken = "read_0123456789012345678901234567890"
const testScope = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

func newTestSite(t *testing.T) (*ruleSite, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "site.state")
	handler, err := NewSite(path, testWriteToken, testReadToken, "https://rules.example/bridge")
	if err != nil {
		t.Fatal(err)
	}
	return handler.(*ruleSite), path
}

func testSnapshot(t *testing.T, version uint64, rules ...Rule) Snapshot {
	t.Helper()
	snapshot, err := MakeSnapshot(testScope, version, rules)
	if err != nil {
		t.Fatal(err)
	}
	return snapshot
}

func snapshotJSON(t *testing.T, snapshot Snapshot) []byte {
	t.Helper()
	data, err := json.Marshal(snapshot)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func requestSite(site http.Handler, method, path, token string, body []byte) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, bytes.NewReader(body))
	if token != "" {
		r.Header.Set("Authorization", "Bearer "+token)
	}
	w := httptest.NewRecorder()
	site.ServeHTTP(w, r)
	return w
}

func requireSiteStatus(t *testing.T, response *httptest.ResponseRecorder, code int) {
	t.Helper()
	if response.Code != code {
		t.Fatalf("status=%d want=%d body=%s", response.Code, code, response.Body.String())
	}
}

func TestSitePublishRestoreETagAndWithdraw(t *testing.T) {
	site, path := newTestSite(t)
	initial := requestSite(site, http.MethodGet, "/v1/rules", testWriteToken, nil)
	requireSiteStatus(t, initial, http.StatusNotFound)
	readHash := sha256.Sum256([]byte(testReadToken))
	if initial.Header().Get("X-Read-Hash") != hex.EncodeToString(readHash[:]) {
		t.Fatal("initial response omitted read token pairing")
	}
	snapshot := testSnapshot(t, 1, Rule{Host: "learned.example", Port: 443, Path: "DIRECT"})
	published := requestSite(site, http.MethodPut, "/v1/rules", testWriteToken, snapshotJSON(t, snapshot))
	requireSiteStatus(t, published, http.StatusNoContent)
	if published.Header().Get("X-Read-Hash") != initial.Header().Get("X-Read-Hash") {
		t.Fatal("publish response omitted read token pairing")
	}
	for _, file := range []string{"direct.yaml", "proxy.yaml", "shadow.conf"} {
		url := "/s/" + testReadToken + "/" + file
		first := requestSite(site, http.MethodGet, url, "", nil)
		requireSiteStatus(t, first, http.StatusOK)
		r := httptest.NewRequest(http.MethodGet, url, nil)
		r.Header.Set("If-None-Match", `"unrelated", W/`+first.Header().Get("ETag"))
		cached := httptest.NewRecorder()
		site.ServeHTTP(cached, r)
		requireSiteStatus(t, cached, http.StatusNotModified)
		if cached.Body.Len() != 0 {
			t.Fatal("304 included a body")
		}
		restored, err := NewSite(path, testWriteToken, testReadToken, "https://rules.example/bridge")
		if err != nil {
			t.Fatal(err)
		}
		after := requestSite(restored, http.MethodGet, url, "", nil)
		if after.Body.String() != first.Body.String() || after.Header().Get("ETag") != first.Header().Get("ETag") {
			t.Fatal("restart changed successful artifact")
		}
	}
	r := httptest.NewRequest(http.MethodGet, "/bridge/s/"+testReadToken+"/shadow.conf", nil)
	r.Host = "attacker.invalid"
	shadow := httptest.NewRecorder()
	site.ServeHTTP(shadow, r)
	requireSiteStatus(t, shadow, http.StatusOK)
	if !strings.Contains(shadow.Body.String(), "[General]\nupdate-url = https://rules.example/bridge/s/"+testReadToken+"/shadow.conf") || strings.Contains(shadow.Body.String(), "attacker.invalid") || strings.Contains(shadow.Body.String(), testWriteToken) {
		t.Fatal("update URL did not use administrator base or exposed write token")
	}
	withdrawal := testSnapshot(t, 2)
	requireSiteStatus(t, requestSite(site, http.MethodPut, "/v1/rules", testWriteToken, snapshotJSON(t, withdrawal)), http.StatusNoContent)
	for _, file := range []string{"direct.yaml", "proxy.yaml", "shadow.conf"} {
		got := requestSite(site, http.MethodGet, "/s/"+testReadToken+"/"+file, "", nil)
		requireSiteStatus(t, got, http.StatusOK)
		if strings.Contains(got.Body.String(), "learned.example") {
			t.Fatal("withdrawn rule still published")
		}
	}
	restored, err := NewSite(path, testWriteToken, testReadToken, "https://rules.example/bridge")
	if err != nil {
		t.Fatal(err)
	}
	latest := requestSite(restored, http.MethodGet, "/v1/rules", testWriteToken, nil)
	if !bytes.Equal(latest.Body.Bytes(), snapshotJSON(t, withdrawal)) {
		t.Fatal("withdrawal was not persisted")
	}
}

func TestSiteFirstExplicitEmptySnapshotIsValid(t *testing.T) {
	site, _ := newTestSite(t)
	requireSiteStatus(t, requestSite(site, http.MethodPut, "/v1/rules", testWriteToken, nil), http.StatusBadRequest)
	empty := testSnapshot(t, 1)
	requireSiteStatus(t, requestSite(site, http.MethodPut, "/v1/rules", testWriteToken, snapshotJSON(t, empty)), http.StatusNoContent)
	get := requestSite(site, http.MethodGet, "/v1/rules", testWriteToken, nil)
	if !bytes.Equal(get.Body.Bytes(), snapshotJSON(t, empty)) {
		t.Fatal("initial complete zero-rule snapshot was not saved")
	}
}

func TestSiteRejectsInvalidPublishesAndKeepsPrevious(t *testing.T) {
	site, path := newTestSite(t)
	previous := snapshotJSON(t, testSnapshot(t, 1, Rule{Host: "old.example", Port: 443, Path: "DIRECT"}))
	requireSiteStatus(t, requestSite(site, http.MethodPut, "/v1/rules", testWriteToken, previous), http.StatusNoContent)
	valid := string(snapshotJSON(t, testSnapshot(t, 2, Rule{Host: "new.example", Port: 443, Path: "PROXY"})))
	invalid := map[string]string{
		"empty": "", "partial": valid[:len(valid)-5], "two_values": valid + valid,
		"unknown_field":    strings.Replace(valid, `"version":2`, `"version":2,"unknown":true`, 1),
		"duplicate_field":  strings.Replace(valid, `"version":2`, `"version":1,"version":2`, 1),
		"nested_duplicate": strings.Replace(valid, `"port":443`, `"port":80,"port":443`, 1),
		"nested_unknown":   strings.Replace(valid, `"port":443`, `"port":443,"x":0`, 1),
		"case_alias":       strings.Replace(valid, `"host":`, `"Host":`, 1),
		"missing_count":    strings.Replace(valid, `,"count":1`, "", 1),
		"wrong_count":      strings.Replace(valid, `"count":1`, `"count":0`, 1),
		"wrong_digest":     strings.Replace(valid, `"digest":"`, `"digest":"0`, 1),
		"invalid_path":     strings.Replace(valid, `"path":"PROXY"`, `"path":"NODE-NAME"`, 1),
		"null_rules":       strings.Replace(valid, `[{"host":"new.example","port":443,"path":"PROXY"}]`, "null", 1),
	}
	for name, body := range invalid {
		t.Run(name, func(t *testing.T) {
			requireSiteStatus(t, requestSite(site, http.MethodPut, "/v1/rules", testWriteToken, []byte(body)), http.StatusBadRequest)
			get := requestSite(site, http.MethodGet, "/v1/rules", testWriteToken, nil)
			if !bytes.Equal(get.Body.Bytes(), previous) {
				t.Fatal("invalid publish changed active snapshot")
			}
		})
	}
	requireSiteStatus(t, requestSite(site, http.MethodPut, "/v1/rules", testWriteToken, bytes.Repeat([]byte{' '}, maxStateBytes+1)), http.StatusRequestEntityTooLarge)
	stored, err := LoadState(path)
	if err != nil || !bytes.Equal(stored, previous) {
		t.Fatalf("invalid publish changed disk state: %v", err)
	}
}

func TestSiteVersionOrderingAndIdempotence(t *testing.T) {
	site, _ := newTestSite(t)
	current := testSnapshot(t, 5, Rule{Host: "current.example", Port: 443, Path: "PROXY"})
	data := snapshotJSON(t, current)
	for i := 0; i < 2; i++ {
		requireSiteStatus(t, requestSite(site, http.MethodPut, "/v1/rules", testWriteToken, data), http.StatusNoContent)
	}
	for _, snapshot := range []Snapshot{
		testSnapshot(t, 4),
		testSnapshot(t, 5, Rule{Host: "other.example", Port: 443, Path: "DIRECT"}),
	} {
		requireSiteStatus(t, requestSite(site, http.MethodPut, "/v1/rules", testWriteToken, snapshotJSON(t, snapshot)), http.StatusConflict)
	}
	changedScope := testSnapshot(t, 6)
	changedScope.Scope = strings.Repeat("a", 64)
	changedScope.Digest = changedScope.digest()
	requireSiteStatus(t, requestSite(site, http.MethodPut, "/v1/rules", testWriteToken, snapshotJSON(t, changedScope)), http.StatusNoContent)
	requireSiteStatus(t, requestSite(site, http.MethodPut, "/v1/rules", testWriteToken, data), http.StatusConflict)
}

func TestSiteStorageFailureKeepsPrevious(t *testing.T) {
	site, path := newTestSite(t)
	previous := snapshotJSON(t, testSnapshot(t, 1))
	requireSiteStatus(t, requestSite(site, http.MethodPut, "/v1/rules", testWriteToken, previous), http.StatusNoContent)
	// The target parent is a regular file, giving a real filesystem failure.
	site.path = filepath.Join(path, "unwritable-child")
	requireSiteStatus(t, requestSite(site, http.MethodPut, "/v1/rules", testWriteToken, snapshotJSON(t, testSnapshot(t, 2))), http.StatusServiceUnavailable)
	get := requestSite(site, http.MethodGet, "/v1/rules", testWriteToken, nil)
	if !bytes.Equal(get.Body.Bytes(), previous) {
		t.Fatal("failed save changed active snapshot")
	}
	stored, err := LoadState(path)
	if err != nil || !bytes.Equal(stored, previous) {
		t.Fatalf("failed save changed disk snapshot: %v", err)
	}
	if err := os.WriteFile(path, []byte("corrupt"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := NewSite(path, testWriteToken, testReadToken, "https://rules.example"); err == nil {
		t.Fatal("corrupt state was silently discarded")
	}
}

func TestSiteSeparateCredentialsAndMethods(t *testing.T) {
	site, _ := newTestSite(t)
	for _, token := range []string{"", testReadToken, "wrong"} {
		response := requestSite(site, http.MethodGet, "/v1/rules", token, nil)
		requireSiteStatus(t, response, http.StatusUnauthorized)
		if response.Header().Get("X-Read-Hash") != "" {
			t.Fatal("unauthenticated request exposed pairing hash")
		}
	}
	requireSiteStatus(t, requestSite(site, http.MethodPut, "/v1/rules", testReadToken, snapshotJSON(t, testSnapshot(t, 1))), http.StatusUnauthorized)
	requireSiteStatus(t, requestSite(site, http.MethodPost, "/v1/rules", testWriteToken, nil), http.StatusMethodNotAllowed)
	requireSiteStatus(t, requestSite(site, http.MethodGet, "/s/"+testWriteToken+"/direct.yaml", "", nil), http.StatusNotFound)
	requireSiteStatus(t, requestSite(site, http.MethodPut, "/s/"+testReadToken+"/direct.yaml", "", nil), http.StatusMethodNotAllowed)
	requireSiteStatus(t, requestSite(site, http.MethodGet, "/s/"+testReadToken+"/unknown", "", nil), http.StatusNotFound)
}

func TestSiteConcurrentPublishingKeepsNewestCompleteVersion(t *testing.T) {
	site, path := newTestSite(t)
	var wg sync.WaitGroup
	const count = 12
	results := make(chan int, count)
	for version := 1; version <= count; version++ {
		body := snapshotJSON(t, testSnapshot(t, uint64(version)))
		wg.Add(1)
		go func(data []byte) {
			defer wg.Done()
			results <- requestSite(site, http.MethodPut, "/v1/rules", testWriteToken, data).Code
		}(body)
	}
	wg.Wait()
	close(results)
	for code := range results {
		if code != http.StatusNoContent && code != http.StatusConflict {
			t.Fatalf("unexpected concurrent publication status: %d", code)
		}
	}
	data, err := LoadState(path)
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := decodeSiteSnapshot(data)
	if err != nil || snapshot.Version != count {
		t.Fatalf("newest complete version lost: version=%d error=%v", snapshot.Version, err)
	}
}

type incompleteSiteBody struct{ data []byte }

func (b *incompleteSiteBody) Read(p []byte) (int, error) {
	if len(b.data) == 0 {
		return 0, io.ErrUnexpectedEOF
	}
	n := copy(p, b.data)
	b.data = b.data[n:]
	return n, nil
}
func (b *incompleteSiteBody) Close() error { return nil }

func TestSiteIncompleteTransportBodyIsNotPublished(t *testing.T) {
	site, _ := newTestSite(t)
	r := httptest.NewRequest(http.MethodPut, "/v1/rules", nil)
	r.Header.Set("Authorization", "Bearer "+testWriteToken)
	r.Body = &incompleteSiteBody{data: snapshotJSON(t, testSnapshot(t, 1))}
	w := httptest.NewRecorder()
	site.ServeHTTP(w, r)
	requireSiteStatus(t, w, http.StatusBadRequest)
	requireSiteStatus(t, requestSite(site, http.MethodGet, "/v1/rules", testWriteToken, nil), http.StatusNotFound)
}

func TestValidateSiteURLsAndTokens(t *testing.T) {
	for _, base := range []string{"https://rules.example", "https://rules.example/prefix/", "http://127.0.0.1:9999", "http://[::1]:9999/path"} {
		if err := ValidateSite(base, testWriteToken, testReadToken); err != nil {
			t.Errorf("valid URL rejected: %s: %v", base, err)
		}
	}
	for _, base := range []string{"http://example.com", "http://localhost:9999", "ftp://example.com", "https://secret@example.com", "https://example.com?token=SECRET", "https://example.com/#SECRET", "https://example.com/a/../b", "https://example.com/%0aSECRET", "https://example.com:99999"} {
		if err := ValidateSite(base, testWriteToken, testReadToken); err == nil || strings.Contains(err.Error(), "SECRET") {
			t.Errorf("invalid URL accepted or leaked: %s: %v", base, err)
		}
	}
	for _, token := range []string{"short", testReadToken, strings.Repeat("a", 31) + "/", strings.Repeat("a", 257)} {
		if err := ValidateSite("https://rules.example", token, testReadToken); err == nil {
			t.Error("invalid or shared token accepted")
		}
	}
}

func TestSiteRealLoopbackHTTP(t *testing.T) {
	site, _ := newTestSite(t)
	server := httptest.NewServer(site)
	defer server.Close()
	data := snapshotJSON(t, testSnapshot(t, 1, Rule{Host: "local-test.example", Port: 443, Path: "DIRECT"}))
	req, err := http.NewRequest(http.MethodPut, server.URL+"/v1/rules", bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+testWriteToken)
	response, err := server.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusNoContent {
		t.Fatalf("publish status=%d", response.StatusCode)
	}
	response, err = server.Client().Get(server.URL + "/s/" + testReadToken + "/direct.yaml")
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(response.Body)
	response.Body.Close()
	if err != nil || response.StatusCode != http.StatusOK || !bytes.Contains(body, []byte("local-test.example")) {
		t.Fatalf("loopback subscription read failed: status=%d error=%v", response.StatusCode, err)
	}
}
