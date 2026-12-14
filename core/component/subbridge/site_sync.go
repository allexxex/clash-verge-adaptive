package subbridge

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

type siteReceipt struct {
	Digest string    `json:"digest"`
	At     time.Time `json:"syncedAt"`
}

type siteSync struct {
	UserID   string        `json:"syncUserId"`
	Receipts []siteReceipt `json:"receipts"`
}

func (s *ruleSite) displayID() string { return s.syncUserID }

func (s *ruleSite) restoreSync() error {
	path := s.path + ".sync"
	data, err := LoadState(path)
	if errors.Is(err, fs.ErrNotExist) {
		var id [6]byte
		if _, err := rand.Read(id[:]); err != nil {
			return err
		}
		s.syncUserID = strings.ToUpper(hex.EncodeToString(id[:]))
		b, err := json.Marshal(siteSync{UserID: s.syncUserID})
		if err != nil {
			return err
		}
		return SaveState(path, b)
	}
	if err != nil {
		return err
	}
	var state siteSync
	if err := json.Unmarshal(data, &state); err != nil {
		return err
	}
	if state.UserID == "" || !validReceipt(state.UserID, "") || len(state.Receipts) > 2 {
		return errors.New("invalid sync metadata")
	}
	s.syncUserID = state.UserID
	for i, receipt := range state.Receipts {
		if !validScope(receipt.Digest) || receipt.At.IsZero() || (i > 0 && receipt.Digest == state.Receipts[0].Digest) {
			return errors.New("invalid sync receipt")
		}
		if s.current != nil && s.current.snapshot.Digest == receipt.Digest {
			s.current.syncedAt = receipt.At.UTC()
		}
	}
	return nil
}

// Stage both receipts before atomically replacing the unchanged snapshot format.
// If a PUT is interrupted, only the on-disk snapshot's digest selects a time.
// A confirmation of the same digest commits with this single small write.
func (s *ruleSite) saveSync(next *siteVersion) error {
	next.syncedAt = s.now().UTC().Truncate(time.Millisecond)
	state := siteSync{UserID: s.syncUserID, Receipts: []siteReceipt{{next.snapshot.Digest, next.syncedAt}}}
	if old := s.current; old != nil && !old.syncedAt.IsZero() && next.snapshot.Digest != old.snapshot.Digest {
		state.Receipts = append(state.Receipts, siteReceipt{old.snapshot.Digest, old.syncedAt})
	}
	data, err := json.Marshal(state)
	if err != nil {
		return err
	}
	return SaveState(s.path+".sync", data)
}

func (v *siteVersion) setSyncHeader(w http.ResponseWriter) {
	if !v.syncedAt.IsZero() {
		w.Header().Set("X-CVA-Synced-At", v.syncedAt.Format(time.RFC3339Nano))
	}
}

func (s *ruleSite) confirm(w http.ResponseWriter, r *http.Request) {
	mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "application/json" || (r.Header.Get("Content-Encoding") != "" && r.Header.Get("Content-Encoding") != "identity") {
		http.Error(w, "expected application/json", http.StatusUnsupportedMediaType)
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1024))
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			http.Error(w, "confirmation too large", http.StatusRequestEntityTooLarge)
		} else {
			http.Error(w, "incomplete confirmation", http.StatusBadRequest)
		}
		return
	}
	var fields map[string]string
	if uniqueJSONValue(json.NewDecoder(bytes.NewReader(body)), 0) != nil || json.Unmarshal(body, &fields) != nil || len(fields) != 2 || !validScope(fields["digest"]) {
		http.Error(w, "invalid confirmation", http.StatusBadRequest)
		return
	}
	version, err := strconv.ParseUint(fields["version"], 10, 64)
	if err != nil || version == 0 || strconv.FormatUint(version, 10) != fields["version"] {
		http.Error(w, "invalid confirmation version", http.StatusBadRequest)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.current == nil || version != s.current.snapshot.Version || fields["digest"] != s.current.snapshot.Digest {
		http.Error(w, "snapshot version conflict", http.StatusConflict)
		return
	}
	confirmed := *s.current
	if err := s.saveSync(&confirmed); err != nil {
		http.Error(w, "sync status storage unavailable", http.StatusServiceUnavailable)
		return
	}
	s.current = &confirmed
	confirmed.setSyncHeader(w)
	w.WriteHeader(http.StatusNoContent)
}

func (s *ruleSite) serveSync(w http.ResponseWriter, r *http.Request, current *siteVersion, file string) {
	label := "仅展示 · UID " + s.syncUserID + " · "
	if current == nil {
		label += "待首次同步"
	} else {
		if current.syncedAt.IsZero() {
			label += "同步时间未知"
		} else {
			label += "同步成功 " + current.syncedAt.In(time.FixedZone("UTC+8", 8*3600)).Format("2006-01-02 15:04:05") + " UTC+8"
		}
		label += " · v" + strconv.FormatUint(current.snapshot.Version, 10)
		if current.snapshot.Count == 0 {
			label += " · 仅保护规则"
		}
	}
	if file == "sync.yaml" {
		serveSiteBytes(w, r, []byte("proxies:\n  - name: "+strconv.Quote(label)+"\n    type: reject\n"), "application/yaml; charset=utf-8")
		return
	}
	user := base64.RawURLEncoding.EncodeToString([]byte("aes-128-gcm:display-only"))
	uri := "ss://" + user + "@sync.invalid:1#" + strings.ReplaceAll(url.QueryEscape(label), "+", "%20")
	serveSiteBytes(w, r, []byte(base64.StdEncoding.EncodeToString([]byte(uri))), "text/plain; charset=utf-8")
}
