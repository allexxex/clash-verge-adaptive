package subbridge

import (
	"bytes"
	"net/netip"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"

	"github.com/metacubex/mihomo/common/utils"
	"github.com/metacubex/mihomo/component/resource"
	C "github.com/metacubex/mihomo/constant"
	P "github.com/metacubex/mihomo/constant/provider"
	"github.com/metacubex/mihomo/rules"
	RC "github.com/metacubex/mihomo/rules/common"
	RP "github.com/metacubex/mihomo/rules/provider"
	"go.yaml.in/yaml/v3"
)

type renderTestTunnel struct {
	providers map[string]P.RuleProvider
	callback  *utils.Callback[P.RuleProvider]
}

func (*renderTestTunnel) Providers() map[string]P.ProxyProvider                 { return nil }
func (t *renderTestTunnel) RuleProviders() map[string]P.RuleProvider            { return t.providers }
func (t *renderTestTunnel) RuleUpdateCallback() *utils.Callback[P.RuleProvider] { return t.callback }

func renderTestProviders(t *testing.T, artifacts Artifacts) *renderTestTunnel {
	t.Helper()
	tunnel := &renderTestTunnel{map[string]P.RuleProvider{}, utils.NewCallback[P.RuleProvider]()}
	RP.SetTunnel(tunnel)
	t.Cleanup(func() { RP.SetTunnel(nil) })
	for name, content := range map[string][]byte{bridgeDirectProvider: artifacts.Direct, bridgeProxyProvider: artifacts.Proxy} {
		file := filepath.Join(t.TempDir(), "rules.yaml")
		provider := RP.NewRuleSetProvider(name, P.Classical, P.YamlRule, 0,
			resource.NewFileVehicle(file), nil, nil, rules.ParseRule).(*RP.RuleSetProvider)
		t.Cleanup(func() { _ = provider.Close() })
		// SideUpdate exercises the real file parser, including its streaming YAML
		// handling, without a remote fetch, filesystem watcher or DNS lookup.
		if _, _, err := provider.SideUpdate(content); err != nil {
			t.Fatalf("Mihomo rejected %s: %v", name, err)
		}
		var document struct {
			Payload []string `yaml:"payload"`
		}
		if err := yaml.Unmarshal(content, &document); err != nil {
			t.Fatal(err)
		}
		if provider.Count() != len(document.Payload) {
			t.Fatalf("Mihomo silently skipped provider rules: got %d, want %d", provider.Count(), len(document.Payload))
		}
		tunnel.providers[name] = provider
	}
	return tunnel
}

func TestRenderMihomoExactTCPRules(t *testing.T) {
	artifacts, err := RenderRules([]Rule{
		{Host: "Direct.Example.Test.", Port: 443, Path: "DIRECT"},
		{Host: "direct.example.test", Port: 8443, Path: "DIRECT"},
		{Host: "manual.example.test", Port: 443, Path: "DIRECT"},
		{Host: "manual.example.test", Port: 443, Path: "PROXY"},
		{Host: "manual.example.test", Port: 443, Path: "DIRECT"},
		{Host: "chatgpt.com", Port: 443, Path: "DIRECT"},
		{Host: "ws.chatgpt.com", Port: 443, Path: "DIRECT"},
		{Host: "notchatgpt.com", Port: 443, Path: "DIRECT"},
		{Host: "edge.example.test", Port: 1, Path: "DIRECT"},
		{Host: "edge.example.test", Port: 65535, Path: "DIRECT"},
	})
	if err != nil {
		t.Fatal(err)
	}
	tunnel := renderTestProviders(t, artifacts)
	if tunnel.providers[bridgeDirectProvider].Count() != 5 {
		t.Fatal("incorrect direct exception count")
	}
	for _, test := range []struct {
		name, host    string
		port          uint16
		network       C.NetWork
		direct, proxy bool
	}{
		{"exact", "direct.example.test", 443, C.TCP, true, false},
		{"case", "DIRECT.EXAMPLE.TEST", 443, C.TCP, true, false},
		{"other-port", "direct.example.test", 80, C.TCP, false, false},
		{"explicit-second-port", "direct.example.test", 8443, C.TCP, true, false},
		{"no-port-range", "direct.example.test", 444, C.TCP, false, false},
		{"udp", "direct.example.test", 443, C.UDP, false, false},
		{"subdomain", "sub.direct.example.test", 443, C.TCP, false, false},
		{"suffix-attack", "direct.example.test.evil.test", 443, C.TCP, false, false},
		{"manual-overrides", "manual.example.test", 443, C.TCP, false, true},
		{"manual-other-port", "manual.example.test", 80, C.TCP, false, false},
		{"protected", "chatgpt.com", 443, C.TCP, false, true},
		{"protected-subdomain", "ws.chatgpt.com", 443, C.TCP, false, true},
		{"protected-all-ports", "chatgpt.com", 8443, C.TCP, false, true},
		{"protected-udp", "chatgpt.com", 443, C.UDP, false, true},
		{"boundary-not-suffix", "notchatgpt.com", 443, C.TCP, true, false},
		{"minimum-port", "edge.example.test", 1, C.TCP, true, false},
		{"maximum-port", "edge.example.test", 65535, C.TCP, true, false},
		{"between-boundaries", "edge.example.test", 32768, C.TCP, false, false},
		{"no-domain", "", 443, C.TCP, false, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			metadata := &C.Metadata{Host: test.host, DstPort: test.port, NetWork: test.network, DstIP: netip.MustParseAddr("192.0.2.1")}
			helper := C.RuleMatchHelper{ResolveIP: func() { t.Fatal("domain rules attempted DNS resolution") }}
			if got := tunnel.providers[bridgeDirectProvider].Match(metadata, helper); got != test.direct {
				t.Fatalf("DIRECT: %v", got)
			}
			if got := tunnel.providers[bridgeProxyProvider].Match(metadata, helper); got != test.proxy {
				t.Fatalf("PROXY: %v", got)
			}
		})
	}
}

func TestRenderEmptyProviderAndProtection(t *testing.T) {
	artifacts, err := RenderRules(nil)
	if err != nil {
		t.Fatal(err)
	}
	if string(artifacts.Direct) != "payload: []\n" {
		t.Fatalf("empty provider must not invent a destination: %q", artifacts.Direct)
	}
	tunnel := renderTestProviders(t, artifacts)
	if tunnel.providers[bridgeDirectProvider].Count() != 0 {
		t.Fatal("empty direct provider matched something")
	}
	if len(ProtectedDomains) == 0 {
		t.Fatal("protected defaults missing")
	}
	for _, host := range ProtectedDomains {
		for _, destination := range []string{host, "sub." + host} {
			if !tunnel.providers[bridgeProxyProvider].Match(&C.Metadata{Host: destination, DstPort: 443, NetWork: C.TCP}, C.RuleMatchHelper{}) {
				t.Fatal("protected domain lost its proxy policy")
			}
		}
	}
	if !bytes.HasSuffix(artifacts.Shadow, []byte("FINAL,PROXY\n")) {
		t.Fatal("missing selected-node fallback")
	}
}

func TestRenderDeterministicAndPrivateErrors(t *testing.T) {
	a := []Rule{{"例子.测试", 443, "DIRECT"}, {"b.example.test", 8443, "PROXY"}, {"a.example.test", 443, "DIRECT"}}
	b := []Rule{a[2], a[1], a[0], a[2]}
	first, err := RenderRules(a)
	if err != nil {
		t.Fatal(err)
	}
	second, err := RenderRules(b)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(first.Direct, second.Direct) || !bytes.Equal(first.Proxy, second.Proxy) || !bytes.Equal(first.Shadow, second.Shadow) {
		t.Fatal("output depends on source ordering or duplicates")
	}
	if !bytes.Contains(first.Direct, []byte("xn--fsqu00a.xn--0zwm56d")) {
		t.Fatal("IDN was not normalized")
	}
	for _, host := range []string{"secret-value,REJECT", "secret-value\n[Proxy]", "*.example.test", "127.0.0.1", "[::1]", "example.test:443", "example..test", "example.test..", "localhost", "_bad.example.test", "-bad.example.test", "bad-.example.test", " space.example.test", strings.Repeat("x", 64) + ".test"} {
		output, err := RenderRules([]Rule{{Host: host, Port: 443, Path: "DIRECT"}})
		if err == nil || len(output.Direct)+len(output.Proxy)+len(output.Shadow) != 0 {
			t.Fatal("invalid rule was partially exported")
		}
		if strings.Contains(err.Error(), host) {
			t.Fatal("error includes private input")
		}
	}
	for _, rule := range []Rule{{"a.example.test", 0, "DIRECT"}, {"a.example.test", 443, "SECRET-EXIT"}} {
		if _, err := RenderRules([]Rule{rule}); err == nil {
			t.Fatal("invalid port or policy accepted")
		}
	}
}

func TestMihomoExampleActualRules(t *testing.T) {
	artifacts, err := RenderRules([]Rule{{"direct.example.test", 443, "DIRECT"}, {"manual.example.test", 443, "PROXY"}})
	if err != nil {
		t.Fatal(err)
	}
	renderTestProviders(t, artifacts)
	selected := "Existing selected exit / SG 03"
	content, err := MihomoExample("http://127.0.0.1:8787/direct.yaml", "https://bridge.example.test/proxy.yaml?token=synthetic", selected, 3600)
	if err != nil {
		t.Fatal(err)
	}
	var document struct {
		Providers map[string]map[string]any `yaml:"rule-providers"`
		Rules     []string                  `yaml:"rules"`
	}
	if err := yaml.Unmarshal(content, &document); err != nil {
		t.Fatal(err)
	}
	if document.Providers["cva-subbridge-direct"]["proxy"] != "DIRECT" || document.Providers["cva-subbridge-proxy"]["proxy"] != nil {
		t.Fatal("loopback rule downloads must stay on this device")
	}
	if len(document.Providers) != 2 || len(document.Rules) != 3 {
		t.Fatal("unexpected import fragment")
	}
	parsed := make([]C.Rule, 0, 3)
	for index, value := range document.Rules {
		tp, payload, target, params := RC.ParseRulePayload(value, true)
		if index < 2 && (len(params) != 1 || params[0] != "no-resolve") {
			t.Fatal("no-resolve missing at RULE-SET call")
		}
		rule, err := rules.ParseRule(tp, payload, target, params, nil)
		if err != nil {
			t.Fatal(err)
		}
		parsed = append(parsed, rule)
	}
	for _, test := range []struct {
		host    string
		port    uint16
		network C.NetWork
		want    string
	}{
		{"direct.example.test", 443, C.TCP, "DIRECT"},
		{"direct.example.test", 443, C.UDP, selected},
		{"direct.example.test", 80, C.TCP, selected},
		{"manual.example.test", 443, C.TCP, selected},
		{"chatgpt.com", 443, C.TCP, selected},
		{"unlearned.example.test", 443, C.TCP, selected},
	} {
		got := ""
		for _, rule := range parsed {
			if match, action := rule.Match(&C.Metadata{Host: test.host, DstPort: test.port, NetWork: test.network}, C.RuleMatchHelper{ResolveIP: func() { t.Fatal("resolution attempted") }}); match {
				got = action
				break
			}
		}
		if got != test.want {
			t.Fatalf("unexpected consumer route: %s", got)
		}
	}
}

func TestMihomoExampleRejectsInjection(t *testing.T) {
	for _, selected := range []string{"", "DIRECT", "REJECT", "bad,REJECT", "bad\nproxies:", " name", "name\tvalue"} {
		if _, err := MihomoExample("https://example.test/direct", "https://example.test/proxy", selected, 3600); err == nil {
			t.Fatal("invalid exit name accepted")
		}
	}
	for _, address := range []string{"file:///tmp/rules", "https://user:secret@example.test/rules", "https://example.test/rules#fragment", "https:///rules", "http://example.test/\npassword", "https://example.test:0/rules", "https://example.test:65536/rules"} {
		if _, err := MihomoExample(address, "https://example.test/proxy", "Selected", 3600); err == nil {
			t.Fatal("invalid provider URL accepted")
		} else if strings.Contains(err.Error(), "secret") || strings.Contains(err.Error(), "password") {
			t.Fatal("URL credential echoed")
		}
	}
	for _, interval := range []int{-1, 0, 59, 2592001} {
		if _, err := MihomoExample("https://example.test/direct", "https://example.test/proxy", "Selected", interval); err == nil {
			t.Fatal("invalid update interval accepted")
		}
	}
}

// This checks the documented Shadowrocket grammar independently. It is not a
// replacement for importing the configuration into the closed-source client.
func TestShadowRulesDocumentedGrammar(t *testing.T) {
	artifacts, err := RenderRules([]Rule{{"direct.example.test", 443, "DIRECT"}, {"manual.example.test", 443, "DIRECT"}, {"manual.example.test", 443, "PROXY"}, {"chatgpt.com", 443, "DIRECT"}})
	if err != nil {
		t.Fatal(err)
	}
	text := string(artifacts.Shadow)
	if strings.Count(text, "[General]") != 1 || strings.Count(text, "[Rule]") != 1 || strings.Contains(text, "update-url") || strings.Contains(text, "[Proxy") || strings.Contains(text, "RULE-SET") {
		t.Fatal("configuration contains extra sections or external subscriptions")
	}
	pattern := regexp.MustCompile(`^AND,\(\(PROTOCOL,TCP\),\(DOMAIN,([a-z0-9.-]+)\),\(DST-PORT,([0-9]+)\)\),(DIRECT|PROXY)$`)
	var lines []string
	seenDirect := false
	for _, line := range strings.Split(text, "\n") {
		if line == "" || strings.HasPrefix(line, "#") || line == "[General]" || line == "[Rule]" {
			continue
		}
		if strings.HasPrefix(line, "DOMAIN-SUFFIX,") {
			fields := strings.Split(line, ",")
			if len(fields) != 3 || fields[2] != "PROXY" || seenDirect {
				t.Fatal("invalid protection or precedence")
			}
		} else if line != "FINAL,PROXY" {
			match := pattern.FindStringSubmatch(line)
			if match == nil {
				t.Fatalf("unexpected documented grammar: %s", line)
			}
			port, err := strconv.Atoi(match[2])
			if err != nil || port < 1 || port > 65535 {
				t.Fatal("invalid port")
			}
			if match[3] == "DIRECT" {
				seenDirect = true
			} else if seenDirect {
				t.Fatal("manual proxy follows learned direct")
			}
		}
		lines = append(lines, line)
	}
	if lines[len(lines)-1] != "FINAL,PROXY" {
		t.Fatal("missing default selected exit")
	}
	for _, test := range []struct {
		host, network string
		port          int
		want          string
	}{
		{"direct.example.test", "TCP", 443, "DIRECT"}, {"direct.example.test", "UDP", 443, "PROXY"},
		{"direct.example.test", "TCP", 80, "PROXY"}, {"sub.direct.example.test", "TCP", 443, "PROXY"},
		{"manual.example.test", "TCP", 443, "PROXY"}, {"chatgpt.com", "TCP", 443, "PROXY"},
		{"new.example.test", "TCP", 443, "PROXY"},
	} {
		decision := ""
		for _, line := range lines {
			if line == "FINAL,PROXY" {
				decision = "PROXY"
				break
			}
			if strings.HasPrefix(line, "DOMAIN-SUFFIX,") {
				suffix := strings.Split(line, ",")[1]
				if test.host == suffix || strings.HasSuffix(test.host, "."+suffix) {
					decision = "PROXY"
					break
				}
			} else if match := pattern.FindStringSubmatch(line); match != nil {
				port, _ := strconv.Atoi(match[2])
				if test.network == "TCP" && test.host == match[1] && test.port == port {
					decision = match[3]
					break
				}
			}
		}
		if decision != test.want {
			t.Fatal("documented Shadowrocket routing mismatch")
		}
	}
}
