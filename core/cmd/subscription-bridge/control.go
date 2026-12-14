package bridgeweb

import (
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"sync/atomic"

	ipc "github.com/metacubex/http"
	"github.com/metacubex/mihomo/adapter/outboundgroup"
	"github.com/metacubex/mihomo/component/adaptivemanager"
	"github.com/metacubex/mihomo/component/subbridge"
	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/tunnel"
)

type locations struct {
	dir, marker, launch string
	legacy, explicit    bool
}

// Keep the old Windows portable paths (including both .cmd switches) intact.
// A normal installation only ever writes under the desktop's per-user -d.
func paths(home, exe, override string) locations {
	base := filepath.Dir(exe)
	portable := regular(filepath.Join(base, "portable.flag")) && filepath.Clean(home) == filepath.Join(base, "data")
	legacyFlag := filepath.Join(base, "enable-rule-publisher.flag")
	dir := filepath.Join(home, "rule-publisher")
	l := locations{dir: dir, marker: filepath.Join(dir, "enabled.flag"), launch: filepath.Join(home, ".adaptive-publisher-launch.url")}
	switch {
	case override != "":
		l.dir, l.marker, l.explicit, l.legacy = override, filepath.Join(override, "disabled.flag"), true, true
	case portable || regular(legacyFlag):
		l.dir, l.marker, l.legacy = filepath.Join(base, "rule-publisher"), legacyFlag, true
	}
	return l
}

func regular(file string) bool {
	fi, err := os.Lstat(file)
	return err == nil && fi.Mode().IsRegular()
}
func (l locations) enabled() bool {
	if l.explicit {
		_, err := os.Lstat(l.marker)
		return errors.Is(err, os.ErrNotExist)
	}
	return regular(l.marker)
}

func (l locations) setEnabled(enabled bool) error {
	if enabled == l.explicit {
		err := os.Remove(l.marker)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if regular(l.marker) {
		return nil
	}
	f, err := os.OpenFile(l.marker, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	return f.Close()
}

func (l locations) prepare() error {
	if !filepath.IsAbs(l.dir) {
		return errors.New("publisher directory must be absolute")
	}
	if err := os.MkdirAll(l.dir, 0700); err != nil {
		return err
	}
	info, err := os.Lstat(l.dir)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return errors.New("invalid publisher directory")
	}
	if runtime.GOOS != "windows" && info.Mode().Perm()&0077 != 0 {
		return errors.New("publisher directory is not private")
	}
	return nil
}

type controller struct {
	mu sync.Mutex
	locations
	run            *running
	failed, closed bool
}
type running struct {
	p           *subbridge.Publisher
	auth        *access
	admin, site *http.Server
}

var desktop atomic.Pointer[controller]

func Start() (func(), error) {
	exe, err := os.Executable()
	if err != nil {
		return nil, err
	}
	c := &controller{locations: paths(C.Path.HomeDir(), exe, os.Getenv("CVA_RULE_DIR"))}
	managed := os.Getenv("CVA_DESKTOP_PUBLISHER") == "1"
	if managed {
		_ = os.Remove(c.launch)
	}
	if c.enabled() {
		err = c.start(false)
		c.failed = err != nil
	}
	// Port conflicts and disk failures are recoverable from the dialog.
	if managed {
		desktop.Store(c)
	}
	return func() {
		desktop.CompareAndSwap(c, nil)
		c.mu.Lock()
		defer c.mu.Unlock()
		c.closed = true
		_ = c.stop(false)
	}, err
}

// start is called under the controller lock, or before exposing the controller.
func (c *controller) start(explicit bool) error {
	if err := c.prepare(); err != nil {
		return err
	}
	a, err := listen("CVA_RULE_PORT", "18769")
	if err != nil {
		return err
	}
	defer func() {
		if c.run == nil {
			_ = a.Close()
		}
	}()
	b, err := listen("CVA_SITE_PORT", "18770")
	if err != nil {
		return err
	}
	defer func() {
		if c.run == nil {
			_ = b.Close()
		}
	}()
	p, err := subbridge.OpenPublisher(filepath.Join(c.dir, "publisher.bin"), "http://"+b.Addr().String(), tunnel.AdaptiveRuleScope)
	if err != nil {
		return err
	}
	p.SetWorkerDialer(tunnel.DialAdaptivePublisher)
	origin, err := p.LocalSite(filepath.Join(c.dir, "site.bin"))
	if err != nil {
		return err
	}
	if explicit {
		if err = p.PauseBeforeStart(); err != nil {
			return err
		}
		if err = c.setEnabled(true); err != nil {
			return err
		}
	}
	auth := newAccess(a.Addr().String(), c.legacy)
	if c.legacy {
		if err = subbridge.WriteShortcut(filepath.Join(c.dir, "admin.url"), auth.url(auth.legacy)); err != nil {
			return err
		}
	}
	c.run = &running{p, auth, serve(a, handler(p, auth)), serve(b, origin)}
	outboundgroup.InstallRuleFeed(p)
	adaptivemanager.SetPublisher(p, auth.launch)
	p.Start()
	return nil
}

func (c *controller) stop(disable bool) error {
	var err error
	if disable {
		err = c.setEnabled(false)
	}
	if c.run != nil {
		r := c.run
		c.run = nil
		adaptivemanager.SetPublisher(nil, nil)
		outboundgroup.InstallRuleFeed(nil)
		_ = r.admin.Close()
		_ = r.site.Close()
		if disable {
			err = errors.Join(err, r.p.Disable())
		} else {
			err = errors.Join(err, r.p.Close())
		}
		if c.legacy {
			_ = os.Remove(filepath.Join(c.dir, "admin.url"))
		}
	}
	if os.Getenv("CVA_DESKTOP_PUBLISHER") == "1" {
		_ = os.Remove(c.launch)
	}
	return err
}

func (c *controller) action(action string) string {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return "unavailable"
	}
	switch action {
	case "start":
		if c.run == nil {
			c.failed = c.start(true) != nil
		}
	case "stop":
		c.failed = c.stop(true) != nil
	case "open":
		if c.run != nil {
			if subbridge.WriteShortcut(c.launch, c.run.auth.launch()) != nil {
				return "failed"
			}
		}
	}
	switch {
	case c.failed:
		return "failed"
	case c.run == nil:
		return "disabled"
	case c.run.p.Scheduled():
		return "scheduled"
	default:
		return "ready"
	}
}

// PrivateControl is mounted only on the desktop's owner-restricted local
// IPC listener. Never add it to router(), which is shared with TCP and TLS.
func PrivateControl(next ipc.Handler) ipc.Handler {
	return ipc.HandlerFunc(func(w ipc.ResponseWriter, r *ipc.Request) {
		if r.URL.Path != "/adaptive/publisher" {
			next.ServeHTTP(w, r)
			return
		}
		if r.Method != "POST" || r.Host != "localhost" || r.URL.RawQuery != "" || r.URL.RawPath != "" || r.URL.IsAbs() ||
			r.Header.Get("X-CVA-Desktop") != "1" || r.Header.Get("Content-Type") != "application/json" ||
			r.Header.Get("Origin") != "" || r.Header.Get("Referer") != "" {
			w.WriteHeader(403)
			return
		}
		// Fixed wire messages avoid duplicate/unknown JSON keys and prevent
		// callers from forwarding data paths, URLs, or credentials.
		data, err := io.ReadAll(io.LimitReader(r.Body, 128))
		var action string
		for _, v := range []string{"status", "start", "stop", "open"} {
			if string(data) == `{"action":"`+v+`"}` {
				action = v
				break
			}
		}
		if err != nil || action == "" {
			w.WriteHeader(400)
			return
		}
		state := "unavailable"
		if c := desktop.Load(); c != nil {
			state = c.action(action)
		}
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = io.WriteString(w, state)
	})
}
