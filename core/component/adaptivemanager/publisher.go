package adaptivemanager

import (
	"crypto/sha256"
	"encoding/binary"
	"net/netip"
	"strconv"
	"strings"
	"sync/atomic"

	"github.com/metacubex/mihomo/component/subbridge"
)

type publisherBinding struct {
	*subbridge.Publisher
	consoleURL func() string
}

var publisher atomic.Pointer[publisherBinding]

func SetPublisher(p *subbridge.Publisher, consoleURL func() string) {
	if p == nil {
		publisher.Store(nil)
	} else {
		publisher.Store(&publisherBinding{p, consoleURL})
	}
}

type sharedUndo struct {
	scope, host, path string
	port              uint16
	revision          uint64
}

func protectedDomain(host string) bool { return subbridge.IsProtected(host) }

func shareable(r Rule) bool {
	_, ipErr := netip.ParseAddr(r.Domain)
	return r.Match == "exact" && r.Port != 0 && r.ProcessPath == "" && r.ExpiresAt == 0 && ipErr != nil
}

func sharedID(host string, port uint16) string {
	return "shared:" + host + ":" + strconv.Itoa(int(port))
}

func managerRevision(local, shared uint64) uint64 {
	var b [16]byte
	binary.BigEndian.PutUint64(b[:8], local)
	binary.BigEndian.PutUint64(b[8:], shared)
	h := sha256.Sum256(b[:])
	return binary.BigEndian.Uint64(h[:8]) >> 16 // Exact in the JavaScript client.
}

func (m *manager) sharedStatus(out *Status) {
	out.Capabilities = map[string]any{"protocol": 2, "publisher": publisher.Load() != nil}
	if p := publisher.Load(); p != nil {
		out.Publisher = p.ManagerSummary()
		if p.consoleURL != nil && out.Active {
			// A one-use launch ticket only travels on the owner-only pipe.
			out.Publisher["consoleURL"] = p.consoleURL()
		}
		rev, rows := p.ManagerState(out.Scope)
		out.Revision = managerRevision(m.state.Revision, rev)
		if out.Active {
			for _, r := range rows {
				out.Rules = append(out.Rules, Rule{ID: sharedID(r.Host, r.Port), Scope: out.Scope, Domain: r.Host, Match: "exact", Port: r.Port, Action: r.Path, UpdatedAt: r.UpdatedAt, Publication: "shared"})
			}
			out.CanUndo = out.CanUndo || m.sharedUndo != nil && m.sharedUndo.scope == out.Scope && m.sharedUndo.revision == rev
		}
	} else {
		out.Revision = managerRevision(m.state.Revision, 0)
	}
}

func (m *manager) executeShared(c Command, b *binding, out Status) (Status, bool) {
	shared := strings.HasPrefix(c.ID, "shared:") || c.Rule != nil && (strings.HasPrefix(c.Rule.ID, "shared:") || c.Rule.ID == "" && shareable(*c.Rule)) || c.Action == "undo" && m.sharedUndo != nil
	if !shared {
		return out, false
	}
	fail := func(e string) (Status, bool) { out.Error = e; return out, true }
	p := publisher.Load()
	if p == nil {
		return fail("publisher-unavailable")
	}
	rev, rows := p.ManagerState(b.id)
	if managerRevision(m.state.Revision, rev) != out.Revision {
		return fail("revision-conflict")
	}
	var host, path string
	var port uint16
	switch c.Action {
	case "upsert":
		if c.Rule == nil || !shareable(*c.Rule) {
			return fail("rule-kind-changed")
		}
		r := *c.Rule
		r.Domain = normalize(r.Domain)
		if err := validRule(r, m.now().Unix()); err != nil {
			return fail(err.Error())
		}
		if subbridge.IsProtected(r.Domain) {
			return fail("protected-domain")
		}
		host, port, path = r.Domain, r.Port, r.Action
		if r.ID != "" {
			if r.ID != sharedID(host, port) {
				return fail("rule-kind-changed")
			}
			found := false
			for _, v := range rows {
				if v.Host == host && v.Port == port {
					found = true
					break
				}
			}
			if !found {
				return fail("rule-not-found")
			}
		}
	case "delete":
		for _, r := range rows {
			if sharedID(r.Host, r.Port) == c.ID {
				host, port = r.Host, r.Port
				break
			}
		}
		if host == "" {
			return fail("rule-not-found")
		}
	case "undo":
		u := m.sharedUndo
		if u == nil || u.scope != b.id || u.revision != rev {
			return fail("no-undo")
		}
		host, port, path = u.host, u.port, u.path
	default:
		return fail("bad-command")
	}
	if activeSource() != b {
		return fail("scope-changed")
	}
	// Edits are serialized by manager.edits. Neither routing nor history
	// observation may wait on a pending remote upload or the file sync.
	m.mu.Unlock()
	previous, err := p.ManagerEdit(rev, b.id, host, port, path)
	m.mu.Lock()
	if err != nil {
		return fail(err.Error())
	}
	m.undo = nil
	if c.Action == "undo" {
		m.sharedUndo = nil
	} else {
		m.sharedUndo = &sharedUndo{b.id, host, previous, port, rev + 1}
	}
	return m.status(activeSource()), true
}
