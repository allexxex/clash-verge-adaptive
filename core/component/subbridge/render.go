package subbridge

import (
	"bytes"
	"fmt"
	"net/netip"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"unicode"

	C "github.com/metacubex/mihomo/constant"
	"go.yaml.in/yaml/v3"
	"golang.org/x/net/idna"
)

const (
	bridgeDirectProvider = "cva-subbridge-direct"
	bridgeProxyProvider  = "cva-subbridge-proxy"
)

// RenderRules exports routing decisions, never node configuration. PROXY means
// the consuming client's own selected exit; it does not identify a remote node.
func RenderRules(rules []Rule) (Artifacts, error) {
	protectedSet := make(map[string]struct{}, len(ProtectedDomains))
	for _, value := range ProtectedDomains {
		host, err := renderHost(value)
		if err != nil {
			return Artifacts{}, fmt.Errorf("invalid protected domain")
		}
		protectedSet[host] = struct{}{}
	}
	protected := make([]string, 0, len(protectedSet))
	for host := range protectedSet {
		protected = append(protected, host)
	}
	sort.Strings(protected)
	type key struct {
		host string
		port uint16
	}
	choices := make(map[key]string, len(rules))
	for index, rule := range rules {
		host, err := renderHost(rule.Host)
		if err != nil {
			return Artifacts{}, fmt.Errorf("rule %d: invalid host", index+1)
		}
		if rule.Port == 0 {
			return Artifacts{}, fmt.Errorf("rule %d: port must be between 1 and 65535", index+1)
		}
		if rule.Path != "DIRECT" && rule.Path != "PROXY" {
			return Artifacts{}, fmt.Errorf("rule %d: path must be DIRECT or PROXY", index+1)
		}
		entry := key{host, rule.Port}
		if choices[entry] != "PROXY" {
			choices[entry] = rule.Path
		}
	}
	keys := make([]key, 0, len(choices))
	for entry := range choices {
		keys = append(keys, entry)
	}
	sort.Slice(keys, func(i, j int) bool {
		if keys[i].host == keys[j].host {
			return keys[i].port < keys[j].port
		}
		return keys[i].host < keys[j].host
	})
	direct := make([]string, 0)
	proxy := make([]string, 0, len(protected))
	shadowProxy := make([]string, 0, len(protected))
	shadowDirect := make([]string, 0)
	for _, host := range protected {
		proxy = append(proxy, "DOMAIN-SUFFIX,"+host)
		shadowProxy = append(shadowProxy, "DOMAIN-SUFFIX,"+host+",PROXY")
	}
	for _, entry := range keys {
		isProtected := false
		for _, suffix := range protected {
			if entry.host == suffix || strings.HasSuffix(entry.host, "."+suffix) {
				isProtected = true
				break
			}
		}
		if isProtected {
			continue
		}
		port := strconv.Itoa(int(entry.port))
		mihomo := "AND,((NETWORK,TCP),(DOMAIN," + entry.host + "),(DST-PORT," + port + "))"
		shadow := "AND,((PROTOCOL,TCP),(DOMAIN," + entry.host + "),(DST-PORT," + port + "))," + choices[entry]
		if choices[entry] == "PROXY" {
			proxy = append(proxy, mihomo)
			shadowProxy = append(shadowProxy, shadow)
		} else {
			direct = append(direct, mihomo)
			shadowDirect = append(shadowDirect, shadow)
		}
	}
	directBytes, err := marshalRuleProvider(direct)
	if err != nil {
		return Artifacts{}, err
	}
	proxyBytes, err := marshalRuleProvider(proxy)
	if err != nil {
		return Artifacts{}, err
	}
	var shadow bytes.Buffer
	shadow.WriteString("# Routing rules only; keep your own selected node in Shadowrocket.\n[General]\n\n[Rule]\n")
	for _, line := range append(shadowProxy, shadowDirect...) {
		shadow.WriteString(line + "\n")
	}
	shadow.WriteString("FINAL,PROXY\n")
	return Artifacts{Direct: directBytes, Proxy: proxyBytes, Shadow: shadow.Bytes()}, nil
}

func marshalRuleProvider(payload []string) ([]byte, error) {
	return yaml.Marshal(struct {
		Payload []string `yaml:"payload"`
	}{Payload: payload})
}

func renderHost(value string) (string, error) {
	if value == "" || strings.TrimSpace(value) != value || strings.ContainsAny(value, ",:/\\()[]#?@*") {
		return "", fmt.Errorf("invalid domain")
	}
	for _, r := range value {
		if unicode.IsControl(r) || unicode.IsSpace(r) {
			return "", fmt.Errorf("invalid domain")
		}
	}
	host, err := idna.Lookup.ToASCII(strings.TrimSuffix(value, "."))
	if err != nil {
		return "", fmt.Errorf("invalid domain")
	}
	host = strings.ToLower(host)
	if _, err := netip.ParseAddr(host); err == nil || len(host) > 253 || !strings.Contains(host, ".") {
		return "", fmt.Errorf("expected domain name")
	}
	for _, label := range strings.Split(host, ".") {
		if len(label) == 0 || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return "", fmt.Errorf("invalid domain label")
		}
		for _, c := range label {
			if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-') {
				return "", fmt.Errorf("invalid domain label")
			}
		}
	}
	return host, nil
}

// MihomoExample is a merge fragment, not a replacement subscription. Existing
// explicit manual routes must precede these provider rules in the user's file.
func MihomoExample(directURL, proxyURL, selected string, intervalSeconds int) ([]byte, error) {
	return mihomoExample(directURL, proxyURL, "", selected, intervalSeconds)
}

// Example uses a single locked view of the current credentials and interval.
func (p *Publisher) Example(selected string) ([]byte, error) {
	links, seconds := p.Links()
	return mihomoExample(links["direct"], links["proxy"], links["sync"], selected, seconds)
}

func mihomoExample(directURL, proxyURL, syncURL, selected string, intervalSeconds int) ([]byte, error) {
	urls := []string{directURL, proxyURL}
	if syncURL != "" {
		urls = append(urls, syncURL)
	}
	for _, raw := range urls {
		parsed, err := url.Parse(raw)
		if err != nil || parsed == nil || (parsed.Scheme != "http" && parsed.Scheme != "https") ||
			parsed.Hostname() == "" || parsed.User != nil || parsed.Fragment != "" || strings.ContainsAny(raw, "\r\n\x00") {
			return nil, fmt.Errorf("rule-provider URL must be HTTP(S), without user information or fragment")
		}
		if port := parsed.Port(); port != "" {
			value, err := strconv.Atoi(port)
			if err != nil || value < 1 || value > 65535 {
				return nil, fmt.Errorf("invalid rule-provider URL port")
			}
		}
	}
	if intervalSeconds < 60 || intervalSeconds > 86400*30 {
		return nil, fmt.Errorf("update interval must be between 60 and 2592000 seconds")
	}
	if selected == "" || C.IsSyncStatus(selected, "") || strings.TrimSpace(selected) != selected || strings.ContainsAny(selected, ",\r\n\x00") {
		return nil, fmt.Errorf("invalid existing exit name")
	}
	for _, c := range selected {
		if unicode.IsControl(c) {
			return nil, fmt.Errorf("invalid existing exit name")
		}
	}
	switch strings.ToUpper(selected) {
	case "DIRECT", "REJECT", "REJECT-DROP", "REJECT-NO-DROP", "PASS", "PASS-RULE", "DNS":
		return nil, fmt.Errorf("select an existing proxy node or manual proxy group")
	}
	type provider struct {
		Type        string          `yaml:"type"`
		Behavior    string          `yaml:"behavior,omitempty"`
		Format      string          `yaml:"format,omitempty"`
		HealthCheck map[string]bool `yaml:"health-check,omitempty"`
		URL         string          `yaml:"url"`
		Interval    int             `yaml:"interval"`
		Proxy       string          `yaml:"proxy,omitempty"`
	}
	// Never let a loopback-only download URL reach the selected proxy.
	// A remote rule origin continues to use the client's normal outbound rules.
	location := func(raw string) provider {
		entry := provider{Type: "http", Behavior: "classical", Format: "yaml", URL: raw, Interval: intervalSeconds}
		u, _ := url.Parse(raw)
		if ip, err := netip.ParseAddr(u.Hostname()); err == nil && ip.IsLoopback() {
			entry.Proxy = "DIRECT"
		}
		return entry
	}
	configuration := struct {
		Status    map[string]provider `yaml:"proxy-providers,omitempty"`
		Groups    []map[string]any    `yaml:"proxy-groups,omitempty"`
		Providers map[string]provider `yaml:"rule-providers"`
		Rules     []string            `yaml:"rules"`
	}{
		Providers: map[string]provider{
			bridgeDirectProvider: location(directURL),
			bridgeProxyProvider:  location(proxyURL),
		},
		Rules: []string{
			"RULE-SET," + bridgeProxyProvider + "," + selected + ",no-resolve",
			"RULE-SET," + bridgeDirectProvider + ",DIRECT,no-resolve",
			"MATCH," + selected,
		},
	}
	if syncURL != "" {
		display := location(syncURL)
		display.Behavior, display.Format = "", ""
		display.HealthCheck = map[string]bool{"enable": false}
		configuration.Status = map[string]provider{C.SyncStatusProvider: display}
		configuration.Groups = []map[string]any{{
			"name": C.SyncStatusGroup, "type": "select", "use": []string{C.SyncStatusProvider},
			"empty-fallback": "REJECT",
		}}
	}
	output, err := yaml.Marshal(configuration)
	if err != nil {
		return nil, err
	}
	return append([]byte("# Merge into your existing configuration; keep the display group out of all traffic paths.\n# Keep explicit manual routes first; place MATCH last, after your other rules.\n"), output...), nil
}
