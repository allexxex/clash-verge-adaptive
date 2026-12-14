package subbridge

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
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
	var result publishResult
	var err error
	switch {
	case !current():
		err = errScope
	case !revoke && !emptyOK && len(rows) == 0:
		err = errors.New("尚无有效规则，保留网站当前版本。如需清空请使用撤回")
	default:
		if err = p.flush(); err == nil {
			result, err = p.send(target, bound, scope, rows, current)
		}
	}
	p.mu.Lock()
	p.schedule(time.Now())
	if err != nil {
		p.remoteErr = err.Error()
		if !d.SyncFailed {
			d.SyncFailed = true
			p.changed()
		}
		p.mu.Unlock()
		_ = p.flush()
		return err
	}
	p.remoteErr = ""
	d.Version = result.version
	d.SyncUserID, d.SyncedAt = result.userID, result.syncedAt
	d.SyncFailed, d.OnlyProtected = false, len(rows) == 0
	// The legacy manager reads Updated. Never synthesize a server timestamp.
	d.Updated = result.syncedAt
	if revoke {
		d.PendingRevoke = false
	}
	p.changed()
	p.mu.Unlock()
	return p.flush()
}

type publishResult struct {
	version          uint64
	userID, syncedAt string
}

func validReceipt(id, at string) bool {
	if id == "" {
		return at == ""
	}
	if len(id) != 12 || strings.Trim(id, "0123456789ABCDEF") != "" {
		return false
	}
	if at == "" {
		return true
	}
	when, err := time.Parse(time.RFC3339Nano, at)
	return err == nil && !when.IsZero() && (strings.HasSuffix(at, "Z") || strings.HasSuffix(at, "+00:00"))
}

type originResponse struct {
	status           int
	body             []byte
	userID, syncedAt string
}

func requestOrigin(ctx context.Context, client *http.Client, target endpoint, method, path string, data []byte) (originResponse, error) {
	var result originResponse
	req, err := http.NewRequestWithContext(ctx, method, target.Base+path, bytes.NewReader(data))
	if err != nil {
		return result, errors.New("网站地址无效")
	}
	req.Header.Set("User-Agent", "Clash-Verge-Adaptive-RulePublisher/1.0")
	req.Header.Set("Authorization", "Bearer "+target.Write)
	req.Header.Set("Content-Type", "application/json")
	res, err := client.Do(req)
	if err != nil {
		return result, originError(err)
	}
	defer res.Body.Close()
	if res.StatusCode == 401 || res.StatusCode == 403 {
		return result, errors.New("网站拒绝写密钥")
	}
	if len(res.Header.Values("X-Read-Hash")) != 1 || res.Header.Get("X-Read-Hash") != hash([]byte(target.Read)) {
		return result, errors.New("请检查网站地址和读密钥，未确认接口身份")
	}
	result.userID = res.Header.Get("X-CVA-Sync-User")
	result.syncedAt = res.Header.Get("X-CVA-Synced-At")
	if len(res.Header.Values("X-CVA-Sync-User")) > 1 || len(res.Header.Values("X-CVA-Synced-At")) > 1 ||
		!validReceipt(result.userID, result.syncedAt) {
		return result, errors.New("网站返回的同步用户 ID 或时间无效")
	}
	result.status = res.StatusCode
	result.body, err = io.ReadAll(io.LimitReader(res.Body, maxStateBytes+1))
	if err != nil || len(result.body) > maxStateBytes {
		return result, errors.New("网站响应不完整或过大")
	}
	return result, nil
}

func (p *Publisher) send(target endpoint, bound, scope string, rules []Rule, current func() bool) (publishResult, error) {
	var result publishResult
	ctx, cancel := context.WithTimeout(p.lifetime, 18*time.Second)
	defer cancel()
	client := p.originClient(ctx, target.Base, bound)
	defer client.CloseIdleConnections()
	get, err := requestOrigin(ctx, client, target, http.MethodGet, "/v1/rules", nil)
	if err != nil {
		return result, err
	}
	var prior Snapshot
	switch get.status {
	case http.StatusNotFound:
	case http.StatusOK:
		prior, err = decodeSiteSnapshot(get.body)
		if err != nil {
			return result, errors.New("网站版本校验失败，暂停覆盖")
		}
	default:
		return result, errors.New("读取网站版本失败")
	}
	if !current() {
		return result, errScope
	}
	// Compare at the current version, including when the uint64 counter is full.
	version := prior.Version
	if version == 0 {
		version = 1
	}
	next, err := MakeSnapshot(scope, version, rules)
	if err != nil {
		return result, errors.New("规则校验失败，未上传")
	}
	method, path := http.MethodPut, "/v1/rules"
	var payload any
	if prior.Digest == next.Digest {
		if get.userID == "" {
			// Older sites know GET and PUT only.
			return publishResult{version: prior.Version}, nil
		}
		method, path = http.MethodPost, "/v1/rules/confirm"
		payload = struct {
			Version string `json:"version"`
			Digest  string `json:"digest"`
		}{strconv.FormatUint(prior.Version, 10), prior.Digest}
	} else {
		if prior.Version == ^uint64(0) {
			return result, errors.New("网站版本号已达上限")
		}
		next.Version = prior.Version + 1
		next.Digest = next.digest()
		payload = next
	}
	data, err := json.Marshal(payload)
	if err != nil || len(data) > maxStateBytes {
		return result, errors.New("规则超过 8 MiB 或编码失败")
	}
	if !current() {
		return result, errScope
	}
	ack, err := requestOrigin(ctx, client, target, method, path, data)
	if err != nil {
		return result, err
	}
	if ack.status == http.StatusConflict {
		return result, errors.New("网站版本已改变，请重新同步")
	}
	if ack.status != http.StatusNoContent || get.userID != "" && get.userID != ack.userID ||
		ack.userID != "" && ack.syncedAt == "" {
		return result, errors.New("网站未确认本次同步，请重试")
	}
	return publishResult{next.Version, ack.userID, ack.syncedAt}, nil
}
