package subbridge

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"sort"
	"strings"
)

const MaxRules = 20000

type Rule struct {
	Host string `json:"host"`
	Port uint16 `json:"port"`
	Path string `json:"path"`
}
type Artifacts struct{ Direct, Proxy, Shadow []byte }

var ProtectedDomains = []string{"chatgpt.com", "openai.com", "oaistatic.com", "oaiusercontent.com"}

type Snapshot struct {
	Scope   string `json:"scope"`
	Version uint64 `json:"version"`
	Rules   []Rule `json:"rules"`
	Count   int    `json:"count"`
	Digest  string `json:"digest"`
}

func hash(data []byte) string { h := sha256.Sum256(data); return hex.EncodeToString(h[:]) }
func validScope(s string) bool {
	_, err := hex.DecodeString(s)
	return err == nil && len(s) == 64 && strings.ToLower(s) == s
}
func protected(host string) bool {
	for _, suffix := range ProtectedDomains {
		if host == suffix || strings.HasSuffix(host, "."+suffix) {
			return true
		}
	}
	return false
}
func less(a, b Rule) bool { return a.Host < b.Host || a.Host == b.Host && a.Port < b.Port }
func validRule(r Rule) bool {
	h, e := renderHost(r.Host)
	return e == nil && h == r.Host && r.Port != 0 && (r.Path == "PROXY" || r.Path == "DIRECT" && !protected(h))
}
func (s Snapshot) digest() string { s.Digest = ""; b, _ := json.Marshal(s); return hash(b) }
func ValidateSnapshot(s Snapshot) error {
	if s.Count > MaxRules || !validScope(s.Scope) || s.Version == 0 || s.Rules == nil || len(s.Rules) != s.Count || s.Digest != s.digest() {
		return errors.New("invalid snapshot boundary or digest")
	}
	for i, r := range s.Rules {
		if !validRule(r) || i > 0 && !less(s.Rules[i-1], r) {
			return errors.New("invalid, conflicting or unsorted rules")
		}
	}
	return nil
}
func MakeSnapshot(scope string, version uint64, rules []Rule) (Snapshot, error) {
	s := Snapshot{Scope: scope, Version: version, Rules: append([]Rule{}, rules...), Count: len(rules)}
	sort.Slice(s.Rules, func(i, j int) bool { return less(s.Rules[i], s.Rules[j]) })
	s.Digest = s.digest()
	return s, ValidateSnapshot(s)
}
