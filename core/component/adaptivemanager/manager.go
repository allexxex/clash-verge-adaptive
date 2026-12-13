package adaptivemanager

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	C "github.com/metacubex/mihomo/constant"
	"golang.org/x/net/idna"
)

const (
	maxRules     = 4096
	maxRuleBytes = 4 << 20
)

type Source interface {
	DestinationScope() (string, string)
	ManagerProxies() [2]C.Proxy
}

type binding struct {
	source   Source
	id, node string
}

var source atomic.Pointer[binding]
var ruleMode atomic.Bool
var privatePipe atomic.Bool
var recording atomic.Bool

// Hide the manager entirely outside the desktop's user-only named pipe.
// Durable overrides survive a restart. Process history starts only after the
// companion requests status in this core session.
func SetPrivatePipe(enabled bool) {
	privatePipe.Store(enabled)
	if !enabled {
		recording.Store(false)
	}
}

func Recording() bool { return privatePipe.Load() && recording.Load() }

var once sync.Once
var current *manager

func init() { ruleMode.Store(true) }

func SetSource(adapter any) {
	var b *binding
	if s, ok := adapter.(Source); ok {
		// Auto network discovery can finish after config installation.
		b = &binding{source: s}
	}
	source.Store(b)
}

func SetRuleMode(enabled bool) { ruleMode.Store(enabled) }

func activeSource() *binding {
	for {
		b := source.Load()
		if b == nil || !ruleMode.Load() || !privatePipe.Load() {
			return nil
		}
		id, node := b.source.DestinationScope()
		if id == "" || node == "" {
			return nil
		}
		if id == b.id && node == b.node {
			return b
		}
		next := &binding{b.source, id, node}
		if source.CompareAndSwap(b, next) {
			return next
		}
	}
}

func NeedsProcess() bool {
	if Recording() {
		return true
	}
	m := instance()
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, r := range m.state.Rules {
		if r.ProcessPath != "" {
			return true
		}
	}
	return false
}

type Rule struct {
	Publication string `json:"publication,omitempty"`
	ID          string `json:"id"`
	Scope       string `json:"scope"`
	Domain      string `json:"domain"`
	Match       string `json:"match"`
	ProcessPath string `json:"processPath,omitempty"`
	Port        uint16 `json:"port,omitempty"`
	Action      string `json:"action"`
	ExpiresAt   int64  `json:"expiresAt,omitempty"`
	UpdatedAt   int64  `json:"updatedAt"`
}

type diskState struct {
	Version  int    `json:"version"`
	Revision uint64 `json:"revision"`
	Rules    []Rule `json:"rules"`
}

type Row struct {
	Domain      string `json:"domain"`
	Port        uint16 `json:"port"`
	Network     string `json:"network"`
	Process     string `json:"process"`
	ProcessPath string `json:"processPath"`
	PID         uint32 `json:"pid,omitempty"`
	Chosen      string `json:"chosen"`
	Decision    string `json:"decision"`
	LastSeen    int64  `json:"lastSeen"`
	Count       uint64 `json:"count"`
	Failed      bool   `json:"failed"`
	Scope       string `json:"-"`
}

type manager struct {
	edits        sync.Mutex // serialize writes without blocking routing on disk/remote I/O
	mu           sync.Mutex
	path         string
	state        diskState
	undo         []Rule
	undoScope    string
	sharedUndo   *sharedUndo
	problem      string
	history      map[string]Row
	historyTimer *time.Timer
	historyDue   time.Time
	historyWrite sync.Mutex
	historyDirty bool
	historyError string
	now          func() time.Time
}

func instance() *manager {
	once.Do(func() { current = load(filepath.Join(C.Path.HomeDir(), "adaptive-manual-rules.json")) })
	return current
}

func load(path string) *manager {
	m := &manager{path: path, state: diskState{Version: 1, Rules: []Rule{}}, history: make(map[string]Row), now: time.Now}
	m.loadHistory()
	f, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return m
	}
	if err != nil {
		m.problem = "state-inaccessible"
		return m
	}
	defer f.Close()
	if info, err := f.Stat(); err != nil || info.Size() > maxRuleBytes {
		m.problem = "state-inaccessible"
		return m
	}
	dec := json.NewDecoder(io.LimitReader(f, maxRuleBytes))
	dec.DisallowUnknownFields()
	var state diskState
	if dec.Decode(&state) != nil || dec.Decode(new(any)) != io.EOF || state.Version != 1 || len(state.Rules) > maxRules {
		m.problem = "state-inaccessible"
		return m
	}
	seen := make(map[string]bool)
	selectors := make(map[string]bool)
	for _, r := range state.Rules {
		if r.ID == "" || seen[r.ID] || selectors[selector(r)] || r.Scope == "" || validRule(r, 0) != nil || r.UpdatedAt <= 0 {
			m.problem = "state-inaccessible"
			return m
		}
		seen[r.ID] = true
		selectors[selector(r)] = true
	}
	m.state = state
	return m
}

func normalize(raw string) string {
	s := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(raw), "."))
	if ip, err := netip.ParseAddr(s); err == nil {
		return ip.Unmap().String()
	}
	s, err := idna.Lookup.ToASCII(s)
	if err != nil || len(s) == 0 || len(s) > 253 {
		return ""
	}
	for _, label := range strings.Split(s, ".") {
		if len(label) == 0 || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return ""
		}
		for _, c := range label {
			if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-') {
				return ""
			}
		}
	}
	return s
}

func validRule(r Rule, now int64) error {
	if r.Domain == "" || normalize(r.Domain) != r.Domain || (r.Match != "exact" && r.Match != "suffix") || (r.Action != "DIRECT" && r.Action != "PROXY") || len(r.ProcessPath) > 32768 || strings.ContainsAny(r.ProcessPath, "\x00\r\n") || r.ExpiresAt < 0 || (now > 0 && r.ExpiresAt > 0 && r.ExpiresAt <= now) {
		return errors.New("invalid-rule")
	}
	if _, err := netip.ParseAddr(r.Domain); err == nil && r.Match != "exact" {
		return errors.New("ip-needs-exact")
	}
	return nil
}

func processPath(path string) string {
	if runtime.GOOS == "windows" {
		return strings.ToLower(strings.ReplaceAll(path, "/", `\`))
	}
	return path
}

func selector(r Rule) string {
	value, _ := json.Marshal([]any{r.Scope, r.Domain, r.Match, r.Port, processPath(r.ProcessPath)})
	return string(value)
}

func (m *manager) persist(next diskState) error {
	data, err := json.MarshalIndent(next, "", "  ")
	if err != nil {
		return err
	}
	if len(data) > maxRuleBytes {
		return errors.New("rule-file-too-large")
	}
	if err = os.MkdirAll(filepath.Dir(m.path), 0700); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(m.path), ".adaptive-rules-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if err = f.Chmod(0600); err == nil {
		_, err = f.Write(data)
	}
	if err == nil {
		err = f.Sync()
	}
	if e := f.Close(); err == nil {
		err = e
	}
	if err != nil {
		return err
	}
	return os.Rename(f.Name(), m.path)
}

func (m *manager) match(scope string, metadata *C.Metadata) *Rule {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.problem != "" || len(m.state.Rules) == 0 {
		return nil
	}
	host := normalize(metadata.Host)
	if host == "" && metadata.DstIP.IsValid() {
		host = metadata.DstIP.Unmap().String()
	}
	var best *Rule
	bestScore := -1
	for _, r := range m.state.Rules {
		if r.Scope != scope || r.ExpiresAt > 0 && r.ExpiresAt <= m.now().Unix() || r.Port != 0 && r.Port != metadata.DstPort || r.ProcessPath != "" && processPath(r.ProcessPath) != processPath(metadata.ProcessPath) {
			continue
		}
		if host != r.Domain && !(r.Match == "suffix" && strings.HasSuffix(host, "."+r.Domain)) {
			continue
		}
		score := len(r.Domain) * 4
		if r.Match == "exact" {
			score += 2
		}
		if r.Port != 0 {
			score++
		}
		if r.ProcessPath != "" {
			score += 2048
		}
		if score > bestScore || score == bestScore && best != nil && r.UpdatedAt >= best.UpdatedAt {
			copy := r
			best = &copy
			bestScore = score
		}
	}
	return best
}

// LocalAction never intercepts an upstream rule. The caller only consults
// it after resolving a top-level TCP MATCH to the adaptive group.
func LocalAction(scope string, metadata *C.Metadata) string {
	if scope == "" || metadata.NetWork != C.TCP || metadata.Type == C.INNER || metadata.SpecialProxy != "" || metadata.SpecialRules != "" || metadata.RematchName != "" {
		return ""
	}
	if b := activeSource(); b == nil || b.id != scope {
		return ""
	}
	if r := instance().match(scope, metadata); r != nil && !protectedDomain(normalize(metadata.Host)) {
		return r.Action
	}
	return ""
}

// Capture binds a record to the source at connection establishment. A later
// node switch must not relabel an older connection as belonging to the new node.
func Capture() string {
	if b := activeSource(); b != nil {
		return b.id
	}
	return ""
}

func Observe(scope string, metadata *C.Metadata, chain []string, rule C.Rule, decision string, failed bool) {
	if !Recording() || scope == "" || metadata.Type == C.INNER || metadata.SpecialProxy != "" || metadata.SpecialRules != "" || metadata.RematchName != "" {
		return
	}
	m := instance()
	m.mu.Lock()
	defer m.mu.Unlock()
	host := normalize(metadata.Host)
	if host == "" && metadata.DstIP.IsValid() {
		host = metadata.DstIP.Unmap().String()
	}
	if host == "" || metadata.DstPort == 0 {
		return
	}
	chosen := ""
	if len(chain) > 0 {
		chosen = chain[0]
	} else if rule != nil {
		chosen = rule.Adapter()
	}
	if decision == "" {
		if rule != nil && rule.RuleType() != C.MATCH {
			decision = "fixed-rule"
		} else {
			decision = "fallback"
		}
	}
	key := historyKey(scope, host, metadata.NetWork.String(), metadata.ProcessPath, metadata.DstPort)
	row := m.history[key]
	if row.Count == 0 && len(m.history) >= 1000 {
		var oldest string
		at := int64(1<<63 - 1)
		for k, v := range m.history {
			if v.LastSeen < at {
				oldest, at = k, v.LastSeen
			}
		}
		delete(m.history, oldest)
	}
	m.history[key] = Row{Domain: host, Port: metadata.DstPort, Network: metadata.NetWork.String(), Process: metadata.Process, ProcessPath: metadata.ProcessPath, PID: metadata.ProcessID, Chosen: chosen, Decision: decision, LastSeen: m.now().Unix(), Count: row.Count + 1, Failed: failed, Scope: scope}
	m.historyDirty = true
	m.scheduleHistoryLocked()
}

type Command struct {
	Action        string  `json:"action"`
	Scope         string  `json:"scope,omitempty"`
	Revision      *uint64 `json:"revision,omitempty"`
	Rule          *Rule   `json:"rule,omitempty"`
	ID            string  `json:"id,omitempty"`
	Domain        string  `json:"domain,omitempty"`
	Port          uint16  `json:"port,omitempty"`
	IncludeDirect bool    `json:"includeDirect,omitempty"`
}

type Status struct {
	Capabilities          map[string]any `json:"capabilities"`
	Publisher             map[string]any `json:"publisher,omitempty"`
	Error                 string         `json:"error,omitempty"`
	Active                bool           `json:"active"`
	Scope                 string         `json:"scope"`
	Node                  string         `json:"node"`
	Revision              uint64         `json:"revision"`
	Rules                 []Rule         `json:"rules"`
	History               []Row          `json:"history"`
	CanUndo               bool           `json:"canUndo"`
	Probe                 *ProbeResult   `json:"probe,omitempty"`
	HistoryError          string         `json:"historyError,omitempty"`
	HistoryRetentionHours int            `json:"historyRetentionHours"`
}

func (m *manager) status(b *binding) Status {
	if m.pruneHistoryLocked() {
		m.scheduleHistoryLocked()
	}
	out := Status{Error: m.problem, Revision: m.state.Revision, Rules: []Rule{}, History: []Row{}, HistoryError: m.historyError, HistoryRetentionHours: 72}
	if b == nil {
		m.sharedStatus(&out)
		return out
	}
	out.Active = true
	out.Scope = b.id
	out.Node = b.node
	out.CanUndo = m.undo != nil && m.undoScope == b.id
	for _, r := range m.state.Rules {
		if r.Scope == b.id {
			r.Publication = "local-only"
			out.Rules = append(out.Rules, r)
		}
	}
	for _, r := range m.history {
		if r.Scope == b.id {
			out.History = append(out.History, r)
		}
	}
	m.sharedStatus(&out)
	sort.Slice(out.History, func(i, j int) bool { return historyLess(out.History[i], out.History[j]) })
	sort.Slice(out.Rules, func(i, j int) bool {
		if out.Rules[i].UpdatedAt != out.Rules[j].UpdatedAt {
			return out.Rules[i].UpdatedAt > out.Rules[j].UpdatedAt
		}
		return selector(out.Rules[i]) < selector(out.Rules[j])
	})
	return out
}

func historyLess(a, b Row) bool {
	if a.LastSeen != b.LastSeen {
		return a.LastSeen > b.LastSeen
	}
	if a.Domain != b.Domain {
		return a.Domain < b.Domain
	}
	if a.ProcessPath != b.ProcessPath {
		return a.ProcessPath < b.ProcessPath
	}
	if a.Port != b.Port {
		return a.Port < b.Port
	}
	return a.Network < b.Network
}

func (m *manager) execute(c Command) Status {
	if c.Action != "status" {
		m.edits.Lock()
		defer m.edits.Unlock()
	}
	if c.Action == "clear-history" {
		return m.clearHistory(c)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	b := activeSource()
	out := m.status(b)
	if c.Action == "status" {
		return out
	}
	fail := func(s string) Status { out.Error = s; return out }
	if m.problem != "" {
		return out
	}
	if b == nil {
		return fail("no-adaptive")
	}
	if c.Scope != b.id {
		return fail("scope-changed")
	}
	if c.Revision == nil || *c.Revision != out.Revision {
		return fail("revision-conflict")
	}
	if c.Action == "upsert" && c.Rule != nil {
		r := *c.Rule
		r.Domain = normalize(r.Domain)
		if protectedDomain(r.Domain) {
			return fail("protected-domain")
		}
		if r.ID != "" && strings.HasPrefix(r.ID, "shared:") != shareable(r) {
			return fail("rule-kind-changed")
		}
		c.Rule = &r
	}
	if shared, handled := m.executeShared(c, b, out); handled {
		return shared
	}
	next := diskState{Version: 1, Revision: m.state.Revision + 1, Rules: append([]Rule{}, m.state.Rules...)}
	switch c.Action {
	case "upsert":
		if c.Rule == nil {
			return fail("invalid-rule")
		}
		r := *c.Rule
		r.Publication = ""
		r.Domain = normalize(r.Domain)
		r.Scope = b.id
		r.UpdatedAt = m.now().Unix()
		if err := validRule(r, m.now().Unix()); err != nil {
			return fail(err.Error())
		}
		index := -1
		for i, v := range next.Rules {
			if v.ID == r.ID && v.Scope == b.id {
				index = i
				break
			}
			if r.ID == "" && selector(v) == selector(r) {
				index, r.ID = i, v.ID
				break
			}
		}
		if r.ID != "" && index < 0 {
			return fail("rule-not-found")
		}
		for i, v := range next.Rules {
			if i != index && selector(v) == selector(r) {
				return fail("duplicate-rule")
			}
		}
		if index < 0 {
			if len(next.Rules) >= maxRules {
				return fail("rule-limit")
			}
			var id [16]byte
			if _, err := rand.Read(id[:]); err != nil {
				return fail("entropy")
			}
			r.ID = hex.EncodeToString(id[:])
			next.Rules = append(next.Rules, r)
		} else {
			next.Rules[index] = r
		}
	case "delete":
		found := false
		for i, r := range next.Rules {
			if r.ID == c.ID && r.Scope == b.id {
				next.Rules = append(next.Rules[:i], next.Rules[i+1:]...)
				found = true
				break
			}
		}
		if !found {
			return fail("rule-not-found")
		}
	case "undo":
		if m.undo == nil || m.undoScope != b.id {
			return fail("no-undo")
		}
		next.Rules = append([]Rule{}, m.undo...)
	default:
		return fail("bad-command")
	}
	if activeSource() != b {
		return fail("scope-changed")
	}
	m.mu.Unlock()
	err := m.persist(next)
	m.mu.Lock()
	if err != nil {
		return fail("write-failed")
	}
	m.sharedUndo = nil
	if c.Action == "undo" {
		m.undo = nil
		m.undoScope = ""
	} else {
		m.undo = append([]Rule{}, m.state.Rules...)
		m.undoScope = b.id
	}
	m.state = next
	return m.status(activeSource())
}
