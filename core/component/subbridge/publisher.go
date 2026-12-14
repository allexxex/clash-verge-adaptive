package subbridge

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/metacubex/mihomo/component/dialer"
)

// The local database keeps only exportable decisions. No connection counters,
// original URLs, subscription credentials, or node labels enter a Snapshot.
type destination struct {
	Host          string `json:"-"`
	Port          uint16 `json:"-"`
	Learned       string `json:",omitempty"`
	Manual        string `json:",omitempty"`
	ManualUpdated int64  `json:",omitempty"`
	Withdrawn     bool   `json:",omitempty"`
}

func (d destination) effective() (Rule, string) {
	r := Rule{d.Host, d.Port, d.Learned}
	if d.Manual != "" {
		r.Path = d.Manual
		return r, "manual"
	}
	if d.Withdrawn {
		r.Path = "PROXY"
		return r, "withdrawn"
	}
	return r, "learned"
}

type endpoint struct{ Base, Write, Read string }
type database struct {
	Local, Remote                   endpoint
	Salt, Bound                     string
	Enabled, PendingRevoke, EmptyOK bool
	Upload, Pull                    int
	Version                         uint64
	ManualRevision                  uint64
	Updated                         string
	SyncUserID, SyncedAt            string
	SyncFailed, OnlyProtected       bool
	LinkRevision                    uint64
	Records                         map[string]map[string]destination
}

func (d *database) clearReceipt() {
	d.Version, d.Updated = 0, ""
	d.SyncUserID, d.SyncedAt = "", ""
	d.SyncFailed, d.OnlyProtected = false, false
	d.LinkRevision++
}

func (d *database) target() endpoint {
	if d.Remote.Base != "" {
		return d.Remote
	}
	return d.Local
}
func key(host string, port uint16) string { return host + ":" + strconv.Itoa(int(port)) }
func token() (string, error) {
	var b [32]byte
	_, err := rand.Read(b[:])
	return hex.EncodeToString(b[:]), err
}

type Publisher struct {
	lifetime context.Context
	cancel   context.CancelFunc
	mu       sync.Mutex
	// Serialize administrator edits and snapshots, but never hold mu for I/O.
	ops                sync.Mutex
	disk               sync.Mutex
	file               string
	localID            string
	scope              func() string
	data               database
	client             *http.Client
	dialWorker         workerDialer
	count              int
	pending, stored    uint64
	saveErr, remoteErr string
	next               time.Time
	dirty              chan struct{}
	stop, done         chan struct{}
}

func OpenPublisher(file, localBase string, scope func() string) (*Publisher, error) {
	p := &Publisher{file: file, scope: scope, client: &http.Client{
		Timeout: 12 * time.Second,
		Transport: &http.Transport{
			// The embedded core explicitly forbids net.DefaultResolver. Resolve
			// through Mihomo while retaining the original HTTPS host for SNI
			// and the standard transport's certificate and hostname checks.
			DialContext:     dialer.NewDialer().DialContext,
			IdleConnTimeout: 30 * time.Second, MaxIdleConnsPerHost: 1, DisableCompression: true,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}, dirty: make(chan struct{}, 1), stop: make(chan struct{}), done: make(chan struct{})}
	b, e := LoadState(file)
	d := &p.data
	if errors.Is(e, fs.ErrNotExist) {
		d.Upload = 5
		d.Pull = 60
		d.Records = make(map[string]map[string]destination)
		for _, s := range []*string{&d.Local.Write, &d.Local.Read, &d.Salt} {
			*s, e = token()
			if e != nil {
				return nil, e
			}
		}
	} else if e != nil {
		return nil, e
	} else if json.Unmarshal(b, d) != nil || !validScope(d.Salt) || d.Records == nil || !periods(d.Upload, d.Pull) || d.Bound != "" && d.Records[d.Bound] == nil ||
		d.Remote.Base != "" && ValidateSite(d.Remote.Base, d.Remote.Write, d.Remote.Read) != nil {
		return nil, errors.New("invalid publisher state")
	}
	if !validReceipt(d.SyncUserID, d.SyncedAt) {
		return nil, errors.New("invalid publisher sync receipt")
	}
	if d.SyncFailed {
		p.remoteErr = "上次同步失败，请检查发布设置并重试"
	}
	for id, entries := range d.Records {
		if !validScope(id) || entries == nil {
			return nil, errors.New("invalid stored scope")
		}
		for k, entry := range entries {
			host, port, _ := strings.Cut(k, ":")
			n, err := strconv.ParseUint(port, 10, 16)
			if err != nil {
				return nil, errors.New("invalid stored port")
			}
			entry.Host = host
			entry.Port = uint16(n)
			entries[k] = entry
			r, _ := entry.effective()
			if k != key(entry.Host, entry.Port) || !validRule(r) || entry.Learned != "" && !validRule(Rule{r.Host, r.Port, entry.Learned}) || entry.Manual != "" && !validRule(Rule{r.Host, r.Port, entry.Manual}) {
				return nil, errors.New("invalid stored decision")
			}
			p.count++
		}
	}
	if p.count > MaxRules || len(d.Records) > 512 {
		return nil, errors.New("too many stored records")
	}
	if d.Local.Base != "" && d.Local.Base != localBase {
		return nil, errors.New("local subscription port changed")
	}
	d.Local.Base = localBase
	if err := ValidateSite(localBase, d.Local.Write, d.Local.Read); err != nil {
		return nil, err
	}
	p.pending = 1
	if e = p.flush(); e != nil {
		return nil, e
	}
	p.schedule(time.Now())
	p.lifetime, p.cancel = context.WithCancel(context.Background())
	return p, nil
}
func (p *Publisher) LocalSite(file string) (http.Handler, error) {
	p.mu.Lock()
	d := p.data.Local
	p.mu.Unlock()
	site, err := NewSite(file, d.Write, d.Read, d.Base)
	if err != nil {
		return nil, err
	}
	p.mu.Lock()
	p.localID = site.(*ruleSite).displayID()
	if p.data.Remote.Base == "" && p.data.SyncUserID != "" && p.data.SyncUserID != p.localID {
		p.data.clearReceipt()
		p.remoteErr = ""
		p.changed()
	}
	p.mu.Unlock()
	return site, nil
}
func periods(upload, pull int) bool {
	return upload >= 1 && upload <= 10080 && pull >= 1 && pull <= 43200
}
func (p *Publisher) changed() {
	p.pending++
	select {
	case p.dirty <- struct{}{}:
	default:
	}
}
func (p *Publisher) flush() error {
	p.disk.Lock()
	defer p.disk.Unlock()
	p.mu.Lock()
	n := p.pending
	if n == p.stored {
		p.mu.Unlock()
		return nil
	}
	b, err := json.Marshal(&p.data)
	p.mu.Unlock()
	if err == nil {
		err = SaveState(p.file, b)
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if err != nil {
		p.saveErr = "规则库保存失败，请检查磁盘权限、可用空间及 8 MiB 上限"
		return errors.New(p.saveErr)
	}
	p.stored = n
	p.saveErr = ""
	return nil
}
func (p *Publisher) schedule(now time.Time) {
	p.next = now.Add(time.Duration(p.data.Upload) * time.Minute)
}
func (p *Publisher) Start() {
	go func() {
		defer close(p.done)
		tick := time.NewTicker(time.Second)
		defer tick.Stop()
		for {
			select {
			case <-p.stop:
				return
			case <-p.dirty:
				// Coalesce hot-route changes.
				time.Sleep(75 * time.Millisecond)
				_ = p.flush()
			case now := <-tick.C:
				_ = p.flush()
				p.tick(now)
			}
		}
	}()
}
func (p *Publisher) Close() error { return p.shutdown(false) }

// Disable cancels any outstanding request, then drains administrator writes and
// pauses all automatic sends before returning. A normal application exit uses
// Close and preserves an explicitly configured publishing schedule.
func (p *Publisher) Disable() error { return p.shutdown(true) }

func (p *Publisher) shutdown(pause bool) error {
	p.cancel()
	close(p.stop)
	<-p.done
	p.ops.Lock()
	defer p.ops.Unlock()
	p.client.CloseIdleConnections()
	if pause {
		return p.pause()
	}
	return p.flush()
}

// PauseBeforeStart must run before Start, on an explicit local re-enable.
// Old settings must not silently re-authorize a timed PUT or retry a revoke.
func (p *Publisher) PauseBeforeStart() error { return p.pause() }

func (p *Publisher) pause() error {
	p.mu.Lock()
	if p.data.Enabled || p.data.PendingRevoke {
		p.data.Enabled, p.data.PendingRevoke = false, false
		p.changed()
	}
	p.mu.Unlock()
	return p.flush()
}

func (p *Publisher) Scheduled() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.data.Enabled || p.data.PendingRevoke
}

func (p *Publisher) Observe(scope, host string, port uint16, direct bool) {
	if p.lifetime.Err() != nil || scope == "" || protected(host) {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.lifetime.Err() != nil || scope != p.data.Bound {
		return
	}
	path := "PROXY"
	if direct {
		path = "DIRECT"
	}
	entries := p.data.Records[scope]
	k := key(host, port)
	rec, found := entries[k]
	if rec.Learned == path {
		return
	}
	if !found {
		if p.count >= MaxRules || !validRule(Rule{host, port, path}) {
			return
		}
		p.count++
		rec = destination{Host: host, Port: port}
	}
	rec.Learned = path
	entries[k] = rec
	p.changed()
}
func (p *Publisher) Override(scope, host string, port uint16) string {
	p.mu.Lock()
	defer p.mu.Unlock()
	d := p.data.Records[scope][key(host, port)]
	if d.Manual != "" {
		return d.Manual
	}
	if d.Withdrawn {
		return "PROXY"
	}
	return ""
}

type Action struct {
	Action        string `json:"action"`
	Site          string `json:"site"`
	WriteToken    string `json:"writeToken"`
	ReadToken     string `json:"readToken"`
	UploadMinutes int    `json:"uploadMinutes"`
	PullMinutes   int    `json:"pullMinutes"`
	Enabled       bool   `json:"enabled"`
	Scope         string `json:"scope"`
	Host          string `json:"host"`
	Port          uint16 `json:"port"`
	Path          string `json:"path"`
}

func (p *Publisher) Action(a Action) error {
	p.ops.Lock()
	defer p.ops.Unlock()
	if p.lifetime.Err() != nil {
		return errors.New("发布器已停止")
	}
	current := p.scope()
	if err := p.commit(a, current); err != nil {
		return err
	}
	if a.Action == "publish" || a.Action == "revoke" {
		return p.publish()
	}
	return nil
}

// Prepare an edit without making it visible to live traffic. Keep incoming
// decisions on the live map during the disk write. Replay just the admin edit
// on that map, never overwrite concurrent observations with the saved snapshot.
func (p *Publisher) commit(a Action, current string) error {
	p.disk.Lock()
	defer p.disk.Unlock()
	p.mu.Lock()
	defer p.mu.Unlock()
	if a.Action == "publish" {
		return p.apply(a, current)
	}
	draft := &Publisher{data: p.data, count: p.count}
	draft.data.Records = make(map[string]map[string]destination, len(p.data.Records))
	for id, rows := range p.data.Records {
		if id != current {
			draft.data.Records[id] = rows
			continue
		}
		dst := make(map[string]destination, len(rows))
		for k, r := range rows {
			dst[k] = r
		}
		draft.data.Records[id] = dst
	}
	if err := draft.apply(a, current); err != nil {
		return err
	}
	raw, err := json.Marshal(&draft.data)
	if err != nil {
		return errors.New("无法编码规则库")
	}
	reserve := draft.count > p.count
	if reserve {
		p.count++
	}
	n := p.pending
	p.mu.Unlock()
	err = SaveState(p.file, raw)
	p.mu.Lock()
	if reserve {
		p.count--
	}
	if err != nil {
		p.saveErr = "无法保存设置，保留原配置，请检查权限和可用空间"
		return errors.New(p.saveErr)
	}
	p.saveErr = ""
	if err = p.apply(a, current); err != nil {
		return err
	}
	if p.pending == n+1 {
		p.stored = p.pending
	}
	return nil
}

var errScope = errors.New("自适应范围不可用或已改变，请检查持久化、网络和所选节点并重新确认")

func (p *Publisher) apply(a Action, current string) error {
	d := &p.data
	if d.PendingRevoke && a.Action != "revoke" && a.Action != "settings" {
		return errors.New("撤回尚未送达，请先重试撤回")
	}
	switch a.Action {
	case "settings":
		if !periods(a.UploadMinutes, a.PullMinutes) {
			return errors.New("周期超出允许范围")
		}
		site := strings.TrimRight(strings.TrimSpace(a.Site), "/")
		t := endpoint{}
		if site != "" && site != d.Local.Base {
			t = endpoint{site, a.WriteToken, a.ReadToken}
			if site == d.Remote.Base {
				if t.Read == "" {
					t.Read = d.Remote.Read
				}
				if t.Write == "" {
					t.Write = d.Remote.Write
				}
			}
			if ValidateSite(t.Base, t.Write, t.Read) != nil {
				return errors.New("请使用 HTTPS 网站及不同的读写密钥（各 32–256 位字母、数字、_ 或 -）")
			}
		}
		if d.PendingRevoke && (t != d.Remote || a.Enabled) {
			return errors.New("请先完成原账号撤回。如需更换密钥，请先停用并重新开启本机服务，再核对原账号并手动撤回")
		}
		if t != d.Remote {
			d.EmptyOK = false
			d.clearReceipt()
			p.remoteErr = ""
		}
		d.Remote = t
		d.Upload = a.UploadMinutes
		d.Pull = a.PullMinutes
		d.Enabled = a.Enabled
		p.schedule(time.Now())
	case "revoke":
		if d.Bound == "" {
			return errScope
		}
		d.Enabled = false
		d.PendingRevoke = true
	case "bind":
		if !validScope(current) || current != a.Scope {
			return errScope
		}
		if d.Records[current] == nil {
			if len(d.Records) >= 512 {
				return errors.New("已达到 512 个范围上限")
			}
			d.Records[current] = map[string]destination{}
		}
		if d.Bound != current {
			d.EmptyOK = false
		}
		d.Bound = current
	case "rule", "withdraw", "restore", "publish":
		if current == "" || a.Scope != current || current != d.Bound {
			return errScope
		}
		if a.Action == "publish" {
			return nil
		}
		host, err := renderHost(a.Host)
		if err != nil || a.Port == 0 || protected(host) {
			return errors.New("请填写有效完整域名和 TCP 端口，固定保护域名不可改动")
		}
		d.ManualRevision++
		k := key(host, a.Port)
		rows := d.Records[current]
		r, exists := rows[k]
		if !exists {
			r = destination{Host: host, Port: a.Port}
		}
		switch a.Action {
		case "rule":
			switch a.Path {
			case "DIRECT", "PROXY":
				r.Manual = a.Path
				r.Withdrawn = false
			case "REMOVE":
				r.Manual = ""
			default:
				return errors.New("未知分流动作")
			}
		case "withdraw":
			r.Withdrawn = true
			r.Manual = ""
		case "restore":
			r.Withdrawn = false
			r.Manual = ""
		}
		r.ManualUpdated = time.Now().Unix()
		if r.Learned == "" && r.Manual == "" && !r.Withdrawn {
			if exists {
				delete(rows, k)
				p.count--
				d.EmptyOK = len(rows) == 0
			}
		} else {
			if !exists {
				if p.count >= MaxRules {
					return errors.New("发布库已满")
				}
				p.count++
			}
			rows[k] = r
		}
	default:
		return errors.New("不支持的操作")
	}
	p.changed()
	return nil
}

type viewRule struct {
	Rule
	Kind string `json:"kind"`
}

func (p *Publisher) State() map[string]any { return p.state(true) }

// ManagerSummary omits the console's bound-scope table. The companion
// receives rows separately and exclusively for the current network/node.
func (p *Publisher) ManagerSummary() map[string]any { return p.state(false) }

func (p *Publisher) state(includeRows bool) map[string]any {
	current := p.scope()
	p.mu.Lock()
	defer p.mu.Unlock()
	d := &p.data
	var rows []viewRule
	if includeRows {
		rows = make([]viewRule, 0, len(d.Records[d.Bound]))
		for _, r := range d.Records[d.Bound] {
			rr, kind := r.effective()
			rows = append(rows, viewRule{rr, kind})
		}
		sort.Slice(rows, func(i, j int) bool { return less(rows[i].Rule, rows[j].Rule) })
	}
	status := "手动发布"
	switch {
	case d.PendingRevoke:
		status = "撤回待重试"
	case d.Bound == "":
		status = "等待绑定范围"
	case d.Bound != current:
		status = "范围变化，已暂停"
	case len(d.Records[d.Bound]) == 0:
		status = "等待新规则"
	case d.Enabled:
		status = "定时发布中"
	}
	problem := p.remoteErr
	if p.count >= MaxRules {
		problem = "发布库已达 20,000 条上限，停止接收新目标。已有规则继续更新。"
	}
	if p.saveErr != "" {
		problem = p.saveErr
	}
	state := map[string]any{"status": status, "error": problem, "scope": current, "bound": d.Bound, "uploadMinutes": d.Upload, "pullMinutes": d.Pull, "enabled": d.Enabled, "site": d.target().Base, "local": d.Remote.Base == "", "updated": d.Updated, "version": d.Version, "rules": rows}
	id := p.syncID()
	if id != "" {
		state["syncUserId"] = id
	}
	if d.SyncedAt != "" {
		state["syncedAt"] = d.SyncedAt
	}
	if includeRows {
		state["workerFallback"] = p.dialWorker != nil && workerHost(d.target().Base) != ""
		state["linkRevision"] = d.LinkRevision
		state["onlyProtected"] = d.OnlyProtected
		state["versionText"] = strconv.FormatUint(d.Version, 10)
	}
	return state
}

func (p *Publisher) syncID() string {
	if p.data.Remote.Base == "" {
		return p.localID
	}
	return p.data.SyncUserID
}

func (p *Publisher) Links() (map[string]string, int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	d := p.data.target()
	root := d.Base + "/s/" + d.Read + "/"
	links := map[string]string{"direct": root + "direct.yaml", "proxy": root + "proxy.yaml", "shadow": root + "shadow.conf", "example": "/api/example.yaml"}
	if p.syncID() != "" {
		links["sync"] = root + "sync.yaml"
		links["syncShadow"] = root + "sync.txt"
	}
	return links, p.data.Pull * 60
}
