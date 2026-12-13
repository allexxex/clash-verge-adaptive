package bridgeweb

import (
	"crypto/rand"
	"encoding/hex"
	"strings"
	"sync"
	"time"
)

// The private desktop control channel returns a fixed status, never an admin
// URL. The shortcut for one launch expires and cannot be used as a cookie.
// Legacy portable installations also keep their per-process admin.url.
type access struct {
	host, session, legacy string
	mu                    sync.Mutex
	tickets               map[string]time.Time
	now                   func() time.Time
}

func nonce() string {
	var b [32]byte
	rand.Read(b[:])
	return hex.EncodeToString(b[:])
}
func newAccess(host string, legacy bool) *access {
	a := &access{host: host, session: nonce(), tickets: make(map[string]time.Time), now: time.Now}
	if legacy {
		a.legacy = nonce()
	}
	return a
}

func (a *access) url(code string) string { return "http://" + a.host + "/open/" + code }

func (a *access) launch() string {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := a.now()
	var oldest string
	for k, deadline := range a.tickets {
		if !now.Before(deadline) {
			delete(a.tickets, k)
		} else if oldest == "" || deadline.Before(a.tickets[oldest]) {
			oldest = k
		}
	}
	if len(a.tickets) >= 64 {
		delete(a.tickets, oldest)
	}
	code := nonce()
	a.tickets[code] = now.Add(time.Minute)
	return a.url(code)
}

func (a *access) consume(path string) bool {
	code, ok := strings.CutPrefix(path, "/open/")
	if !ok || len(code) != 64 {
		return false
	}
	if code == a.legacy {
		return true
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	deadline, ok := a.tickets[code]
	delete(a.tickets, code)
	return ok && a.now().Before(deadline)
}
