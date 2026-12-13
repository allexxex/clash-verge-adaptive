package subbridge

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"
)

// A tick represents a publishing deadline, never an instruction to visit
// learned domains, probe a node or refresh the user's node subscription.
func (p *Publisher) tick(now time.Time) {
	if p.lifetime.Err() != nil || !p.ops.TryLock() {
		return
	}
	defer p.ops.Unlock()
	p.mu.Lock()
	d := &p.data
	due := (d.PendingRevoke || d.Enabled && d.Bound != "") && !now.Before(p.next)
	p.mu.Unlock()
	if due {
		_ = p.publish()
	}
}
func (p *Publisher) publish() error {
	p.mu.Lock()
	d := &p.data
	bound, target, revoke, emptyOK := d.Bound, d.target(), d.PendingRevoke, d.EmptyOK
	scope := hash([]byte(d.Salt + bound))
	rows := make([]Rule, 0, len(d.Records[bound]))
	if !revoke {
		for _, r := range d.Records[bound] {
			rule, _ := r.effective()
			rows = append(rows, rule)
		}
	}
	p.mu.Unlock()
	current := func() bool { return p.lifetime.Err() == nil && (revoke || bound != "" && p.scope() == bound) }
	var version uint64
	var err error
	switch {
	case !current():
		err = errScope
	case !revoke && !emptyOK && len(rows) == 0:
		err = errors.New("尚无有效规则，保留网站当前版本。如需清空请使用撤回")
	default:
		if err = p.flush(); err == nil {
			version, err = p.send(target, scope, rows, current)
		}
	}
	p.mu.Lock()
	p.schedule(time.Now())
	if err != nil {
		p.remoteErr = err.Error()
		p.mu.Unlock()
		return err
	}
	p.remoteErr = ""
	d.Version = version
	d.Updated = time.Now().Format(time.RFC3339)
	if revoke {
		d.PendingRevoke = false
	}
	p.changed()
	p.mu.Unlock()
	return p.flush()
}

func (p *Publisher) send(target endpoint, scope string, rules []Rule, current func() bool) (uint64, error) {
	ctx, cancel := context.WithTimeout(p.lifetime, 18*time.Second)
	defer cancel()
	call := func(method string, data []byte) (int, []byte, error) {
		req, e := http.NewRequestWithContext(ctx, method, target.Base+"/v1/rules", bytes.NewReader(data))
		if e != nil {
			return 0, nil, errors.New("网站地址无效")
		}
		req.Header.Set("User-Agent", "Clash-Verge-Adaptive-RulePublisher/1.0")
		req.Header.Set("Authorization", "Bearer "+target.Write)
		req.Header.Set("Content-Type", "application/json")
		res, e := p.client.Do(req)
		if e != nil {
			return 0, nil, errors.New("网站连接失败或超时，请检查 HTTPS 和网络")
		}
		defer res.Body.Close()
		if res.StatusCode == 401 || res.StatusCode == 403 {
			return 0, nil, errors.New("网站拒绝写密钥")
		}
		if res.Header.Get("X-Read-Hash") != hash([]byte(target.Read)) {
			return 0, nil, errors.New("请检查网站地址和读密钥，未确认接口身份")
		}
		body, e := io.ReadAll(io.LimitReader(res.Body, maxStateBytes+1))
		if e != nil || len(body) > maxStateBytes {
			return 0, nil, errors.New("网站响应不完整或过大")
		}
		return res.StatusCode, body, nil
	}
	status, body, e := call("GET", nil)
	if e != nil {
		return 0, e
	}
	var prior Snapshot
	switch status {
	case http.StatusNotFound:
	case http.StatusOK:
		prior, e = decodeSiteSnapshot(body)
		if e != nil || ValidateSnapshot(prior) != nil {
			return 0, errors.New("网站版本校验失败，暂停覆盖")
		}
	default:
		return 0, errors.New("读取网站版本失败")
	}
	if !current() {
		return 0, errScope
	}
	next, e := MakeSnapshot(scope, prior.Version+1, rules)
	if e != nil {
		return 0, errors.New("规则校验失败，未上传")
	}
	if prior.Scope == scope && prior.Count == next.Count {
		same := true
		for i := range next.Rules {
			if next.Rules[i] != prior.Rules[i] {
				same = false
				break
			}
		}
		if same {
			return prior.Version, nil
		}
	}
	data, e := json.Marshal(next)
	if e != nil || len(data) > maxStateBytes {
		return 0, errors.New("规则超过 8 MiB 或编码失败")
	}
	if !current() {
		return 0, errScope
	}
	status, _, e = call("PUT", data)
	if e != nil {
		return 0, e
	}
	if status != http.StatusNoContent {
		return 0, errors.New("网站未确认整版更新，请重试")
	}
	return next.Version, nil
}
