package bridgeweb

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestInstalledAndPortablePaths(t *testing.T) {
	for _, exe := range []string{"Program Files/Clash/verge-mihomo-adaptive.exe", "Applications/Clash.app/Contents/MacOS/verge-mihomo-adaptive", "usr/bin/verge-mihomo-adaptive"} {
		root := t.TempDir()
		home := filepath.Join(root, "user")
		app := filepath.Join(root, exe)
		loc := paths(home, app, "")
		if loc.enabled() || loc.legacy || loc.dir != filepath.Join(home, "rule-publisher") {
			t.Fatal("unexpected installation path")
		}
		if err := loc.prepare(); err != nil {
			t.Fatal(err)
		}
		if err := loc.setEnabled(true); err != nil || !paths(home, app, "").enabled() {
			t.Fatal("not enabled after restart", err)
		}
		if err := loc.setEnabled(false); err != nil || paths(home, app, "").enabled() {
			t.Fatal("not disabled after restart", err)
		}
		if _, err := os.Stat(filepath.Dir(app)); !os.IsNotExist(err) {
			t.Fatal("installation directory accessed for writes")
		}
	}
	base := t.TempDir()
	home := filepath.Join(base, "data")
	exe := filepath.Join(base, "verge-mihomo-adaptive.exe")
	if err := os.WriteFile(filepath.Join(base, "portable.flag"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	loc := paths(home, exe, "")
	if !loc.legacy || loc.dir != filepath.Join(base, "rule-publisher") || loc.enabled() {
		t.Fatal("portable directory lost")
	}
	if err := os.WriteFile(filepath.Join(base, "enable-rule-publisher.flag"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	if !paths(home, exe, "").enabled() {
		t.Fatal("legacy opt-in lost")
	}
	if err := loc.setEnabled(false); err != nil || paths(home, exe, "").enabled() {
		t.Fatal("legacy disable failed")
	}
}

func TestUserDirectoryPrivacy(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows uses current-SID ACLs")
	}
	root := t.TempDir()
	loc := paths(root, filepath.Join(root, "app", "core"), "")
	if err := loc.prepare(); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(loc.dir)
	if err != nil || info.Mode().Perm() != 0700 {
		t.Fatal("directory is not private")
	}
	if err = os.Chmod(loc.dir, 0755); err != nil {
		t.Fatal(err)
	}
	if loc.prepare() == nil {
		t.Fatal("accepted visible directory")
	}
}

func TestLaunchAuthorizationBoundedSingleUse(t *testing.T) {
	a := newAccess("127.0.0.1:18769", false)
	now := time.Now()
	a.now = func() time.Time { return now }
	path := func() string {
		u, e := url.Parse(a.launch())
		if e != nil {
			t.Fatal(e)
		}
		return u.Path
	}
	first := path()
	now = now.Add(time.Minute)
	if a.consume(first) {
		t.Fatal("ticket valid at deadline")
	}
	fresh := path()
	var accepted atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if a.consume(fresh) {
				accepted.Add(1)
			}
		}()
	}
	wg.Wait()
	if accepted.Load() != 1 {
		t.Fatal("ticket not single-use")
	}
	for i := 0; i < 100; i++ {
		_ = path()
	}
	if len(a.tickets) > 64 {
		t.Fatal("unbounded launch tickets")
	}
}

func TestDesktopLaunchRejectsNonLoopbackAndCrossOrigin(t *testing.T) {
	a := newAccess("127.0.0.1:18769", false)
	h := handler(nil, a)
	link := a.launch()
	for _, v := range []struct {
		peer, host, origin string
		status             int
	}{
		{"192.0.2.1:3456", a.host, "", 404},
		{"127.0.0.1:1234", "localhost:18769", "", 404},
		{"127.0.0.1:1234", a.host, "http://untrusted.invalid", 404},
		{"127.0.0.1:1234", a.host, "", 303},
		{"127.0.0.1:1234", a.host, "", 403},
	} {
		r := httptest.NewRequest(http.MethodGet, link, nil)
		r.RemoteAddr = v.peer
		r.Host = v.host
		r.Header.Set("Origin", v.origin)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != v.status || strings.Contains(w.Body.String(), a.session) || strings.Contains(w.Body.String(), link) {
			t.Fatal("incorrect session response", w.Code)
		}
		if v.status == 303 && (w.Header().Get("Location") != "/" || w.Header().Get("Referrer-Policy") != "no-referrer" || !strings.Contains(w.Header().Get("Set-Cookie"), "HttpOnly")) {
			t.Fatal("session not protected")
		}
	}
}
