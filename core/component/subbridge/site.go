package subbridge

import (
	"bytes"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

type ruleSite struct {
	mu         sync.RWMutex
	path       string
	writeHash  [sha256.Size]byte
	readHash   [sha256.Size]byte
	basePath   string
	updateURL  string
	syncUserID string
	now        func() time.Time
	current    *siteVersion
}

type siteVersion struct {
	snapshot Snapshot
	syncedAt time.Time
	json     []byte
	files    map[string][]byte
}

// NewSite uses administrator-supplied URLs only; incoming Host headers never
// influence subscriptions. Run a single site instance for each state path.
func NewSite(path, writeToken, readToken, publicBase string) (http.Handler, error) {
	if !filepath.IsAbs(path) {
		return nil, errors.New("site state path must be absolute")
	}
	if err := ValidateSite(publicBase, writeToken, readToken); err != nil {
		return nil, err
	}
	base, _ := url.Parse(publicBase)
	base.Path = strings.TrimRight(base.Path, "/")
	base.RawPath = ""
	s := &ruleSite{
		path: path, writeHash: sha256.Sum256([]byte(writeToken)), readHash: sha256.Sum256([]byte(readToken)),
		basePath: base.Path, now: time.Now,
	}
	base.Path += "/s/" + readToken + "/shadow.conf"
	s.updateURL = base.String()
	data, err := LoadState(path)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return nil, errors.New("cannot restore site state")
	}
	if err == nil {
		snapshot, err := decodeSiteSnapshot(data)
		if err != nil {
			return nil, errors.New("invalid saved site snapshot")
		}
		s.current, err = s.prepare(snapshot)
		if err != nil {
			return nil, errors.New("cannot restore site artifacts")
		}
	}
	if err := s.restoreSync(); err != nil {
		return nil, errors.New("cannot restore site sync status")
	}
	return s, nil
}

func ValidateSite(publicBase, writeToken, readToken string) error {
	if !validSiteToken(writeToken) || !validSiteToken(readToken) || writeToken == readToken {
		return errors.New("invalid site tokens")
	}
	base, err := url.Parse(publicBase)
	if err != nil || base.Hostname() == "" || base.User != nil || base.RawQuery != "" || base.ForceQuery || base.Fragment != "" || base.Opaque != "" {
		return errors.New("invalid public base URL")
	}
	if base.Scheme != "https" {
		ip := net.ParseIP(base.Hostname())
		if base.Scheme != "http" || ip == nil || !ip.IsLoopback() {
			return errors.New("public base requires HTTPS or literal loopback HTTP")
		}
	}
	if strings.ContainsAny(base.Path, "\r\n\x00") || strings.Contains(base.Path, "\\") {
		return errors.New("invalid public base path")
	}
	for _, part := range strings.Split(base.Path, "/") {
		if part == "." || part == ".." {
			return errors.New("invalid public base path")
		}
	}
	if port := base.Port(); port != "" {
		n, err := strconv.Atoi(port)
		if err != nil || n < 1 || n > 65535 {
			return errors.New("invalid public base port")
		}
	}
	return nil
}

func validSiteToken(token string) bool {
	if len(token) < 32 || len(token) > 256 {
		return false
	}
	for _, c := range token {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-' || c == '_') {
			return false
		}
	}
	return true
}

func (s *ruleSite) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Cache-Control", "private, no-cache")
	path := r.URL.Path
	if s.basePath != "" && strings.HasPrefix(path, s.basePath+"/") {
		path = strings.TrimPrefix(path, s.basePath)
	}
	if path == "/v1/rules" || path == "/v1/rules/confirm" {
		w.Header().Set("Cache-Control", "no-store")
		provided := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		if !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") || !siteTokenEqual(provided, s.writeHash) {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		w.Header().Set("X-Read-Hash", hex.EncodeToString(s.readHash[:]))
		w.Header().Set("X-CVA-Sync-User", s.syncUserID)
		if path == "/v1/rules/confirm" {
			if r.Method != http.MethodPost {
				w.Header().Set("Allow", "POST")
				http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
				return
			}
			s.confirm(w, r)
			return
		}
		switch r.Method {
		case http.MethodGet:
			s.mu.RLock()
			current := s.current
			s.mu.RUnlock()
			if current == nil {
				http.NotFound(w, r)
				return
			}
			current.setSyncHeader(w)
			serveSiteBytes(w, r, current.json, "application/json")
		case http.MethodPut:
			s.put(w, r)
		default:
			w.Header().Set("Allow", "GET, PUT")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
		return
	}
	parts := strings.Split(strings.TrimPrefix(path, "/"), "/")
	if len(parts) != 3 || parts[0] != "s" || !siteTokenEqual(parts[1], s.readHash) {
		http.NotFound(w, r)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	s.mu.RLock()
	current := s.current
	s.mu.RUnlock()
	if parts[2] == "sync.yaml" || parts[2] == "sync.txt" {
		s.serveSync(w, r, current, parts[2])
		return
	}
	if current == nil {
		http.NotFound(w, r)
		return
	}
	data, ok := current.files[parts[2]]
	if !ok {
		http.NotFound(w, r)
		return
	}
	typeName := "application/yaml; charset=utf-8"
	if parts[2] == "shadow.conf" {
		typeName = "text/plain; charset=utf-8"
	}
	serveSiteBytes(w, r, data, typeName)
}

func siteTokenEqual(token string, expected [sha256.Size]byte) bool {
	actual := sha256.Sum256([]byte(token))
	return subtle.ConstantTimeCompare(actual[:], expected[:]) == 1
}

func (s *ruleSite) prepare(snapshot Snapshot) (*siteVersion, error) {
	if err := ValidateSnapshot(snapshot); err != nil {
		return nil, err
	}
	artifacts, err := RenderRules(snapshot.Rules)
	if err != nil {
		return nil, err
	}
	if bytes.Count(artifacts.Shadow, []byte("[General]")) != 1 || bytes.Contains(bytes.ToLower(artifacts.Shadow), []byte("update-url")) {
		return nil, errors.New("invalid Shadowrocket template")
	}
	shadow := bytes.Replace(artifacts.Shadow, []byte("[General]"), []byte("[General]\nupdate-url = "+s.updateURL), 1)
	data, err := json.Marshal(snapshot)
	if err != nil {
		return nil, err
	}
	return &siteVersion{snapshot: snapshot, json: data, files: map[string][]byte{
		"direct.yaml": artifacts.Direct, "proxy.yaml": artifacts.Proxy, "shadow.conf": shadow,
	}}, nil
}

func (s *ruleSite) put(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Content-Encoding") != "" && r.Header.Get("Content-Encoding") != "identity" {
		http.Error(w, "unsupported content encoding", http.StatusUnsupportedMediaType)
		return
	}
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxStateBytes))
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			http.Error(w, "snapshot too large", http.StatusRequestEntityTooLarge)
		} else {
			http.Error(w, "incomplete snapshot body", http.StatusBadRequest)
		}
		return
	}
	snapshot, err := decodeSiteSnapshot(data)
	if err != nil {
		http.Error(w, "invalid snapshot", http.StatusBadRequest)
		return
	}
	prepared, err := s.prepare(snapshot)
	if err != nil {
		http.Error(w, "invalid snapshot rules", http.StatusBadRequest)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if current := s.current; current != nil {
		if snapshot.Version == current.snapshot.Version && snapshot.Digest == current.snapshot.Digest && snapshot.Scope == current.snapshot.Scope {
			current.setSyncHeader(w)
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if snapshot.Version <= current.snapshot.Version {
			http.Error(w, "snapshot version conflict", http.StatusConflict)
			return
		}
	}
	if err := s.saveSync(prepared); err != nil {
		http.Error(w, "sync status storage unavailable", http.StatusServiceUnavailable)
		return
	}
	if err := SaveState(s.path, prepared.json); err != nil {
		http.Error(w, "snapshot storage unavailable", http.StatusServiceUnavailable)
		return
	}
	s.current = prepared
	prepared.setSyncHeader(w)
	w.WriteHeader(http.StatusNoContent)
}

func serveSiteBytes(w http.ResponseWriter, r *http.Request, data []byte, contentType string) {
	digest := sha256.Sum256(data)
	etag := `"` + hex.EncodeToString(digest[:]) + `"`
	w.Header().Set("ETag", etag)
	w.Header().Set("Content-Type", contentType)
	for _, tag := range strings.Split(r.Header.Get("If-None-Match"), ",") {
		tag = strings.TrimSpace(tag)
		if tag == "*" || strings.TrimPrefix(tag, "W/") == etag {
			w.WriteHeader(http.StatusNotModified)
			return
		}
	}
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(data)
	}
}

func decodeSiteSnapshot(data []byte) (Snapshot, error) {
	var snapshot Snapshot
	check := json.NewDecoder(bytes.NewReader(data))
	if err := uniqueJSONValue(check, 0); err != nil {
		return snapshot, err
	}
	if _, err := check.Token(); err != io.EOF {
		return snapshot, errors.New("snapshot must contain one JSON value")
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil || len(fields) != 5 {
		return snapshot, errors.New("snapshot fields are required")
	}
	for _, key := range []string{"scope", "version", "rules", "count", "digest"} {
		value, ok := fields[key]
		if !ok || bytes.Equal(bytes.TrimSpace(value), []byte("null")) {
			return snapshot, errors.New("snapshot fields cannot be missing or null")
		}
	}
	var rules []map[string]json.RawMessage
	if err := json.Unmarshal(fields["rules"], &rules); err != nil {
		return snapshot, errors.New("invalid rule fields")
	}
	for _, rule := range rules {
		if len(rule) != 3 {
			return snapshot, errors.New("rule fields are required")
		}
		for _, key := range []string{"host", "port", "path"} {
			value, ok := rule[key]
			if !ok || bytes.Equal(bytes.TrimSpace(value), []byte("null")) {
				return snapshot, errors.New("invalid rule fields")
			}
		}
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&snapshot); err != nil {
		return snapshot, err
	}
	if err := ValidateSnapshot(snapshot); err != nil {
		return snapshot, err
	}
	return snapshot, nil
}

func uniqueJSONValue(decoder *json.Decoder, depth int) error {
	if depth > 8 {
		return errors.New("snapshot JSON is too deeply nested")
	}
	token, err := decoder.Token()
	if err != nil {
		return err
	}
	delimiter, compound := token.(json.Delim)
	if !compound {
		return nil
	}
	if delimiter != '{' && delimiter != '[' {
		return errors.New("invalid JSON delimiter")
	}
	keys := map[string]bool{}
	for decoder.More() {
		if delimiter == '{' {
			key, err := decoder.Token()
			if err != nil {
				return err
			}
			name, ok := key.(string)
			if !ok || keys[name] {
				return errors.New("duplicate JSON field")
			}
			keys[name] = true
		}
		if err := uniqueJSONValue(decoder, depth+1); err != nil {
			return err
		}
	}
	_, err = decoder.Token()
	return err
}
