package config

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/metacubex/mihomo/adapter/outboundgroup"
	"github.com/metacubex/mihomo/adapter/provider"
	C "github.com/metacubex/mihomo/constant"

	"github.com/stretchr/testify/require"
)

const syncLabel = "仅展示 · UID 0123456789AB · 同步成功 2026-12-14 10:20:30 UTC+8 · v3"

func syncConfig() RawConfig {
	return RawConfig{
		ProxyProvider: map[string]map[string]any{
			"cva-sync-status": {"type": "inline", "payload": []map[string]any{{"name": syncLabel, "type": "reject"}}},
		},
		ProxyGroup: []map[string]any{
			{"name": "同步状态（仅展示）", "type": "select", "use": []string{"cva-sync-status"}},
		},
	}
}

func TestSyncStatusSelection(t *testing.T) {
	cfg := syncConfig()
	cfg.Proxy = []map[string]any{{"name": "renamed", "type": "http", "server": "SYNC.invalid.", "port": 1}}
	cfg.ProxyProvider["nodes"] = map[string]any{"type": "inline", "payload": []map[string]any{
		{"name": syncLabel, "type": "reject"},
		{"name": "ss placeholder", "type": "ss", "server": "sync.invalid", "port": 1, "cipher": "aes-128-gcm", "password": "display-only"},
		{"name": "other", "type": "socks5", "server": "127.0.0.1", "port": 8081},
		{"name": "selected", "type": "http", "server": "127.0.0.1", "port": 8082},
	}}
	cfg.ProxyGroup = append(cfg.ProxyGroup,
		map[string]any{"name": "manual", "type": "select", "use": []string{"nodes"}, "proxies": []string{"REJECT"}},
		map[string]any{"name": "all", "type": "select", "include-all": true},
		map[string]any{"name": "providers", "type": "select", "include-all-providers": true},
	)
	proxies, _, err := parseProxies(&cfg)
	require.NoError(t, err)
	display := proxies[C.SyncStatusGroup].Adapter().(*outboundgroup.Selector)
	require.Equal(t, syncLabel, display.Now())
	require.Equal(t, C.Reject, display.Proxies()[0].Type())
	require.Equal(t, C.Reject, display.EmptyFallback().Type())
	for _, name := range []string{"manual", "all", "providers", "GLOBAL"} {
		group := proxies[name].Adapter().(*outboundgroup.Selector)
		if name != "GLOBAL" {
			require.NoError(t, group.Set("selected"))
		}
		before := group.Now()
		for _, disallowed := range []string{C.SyncStatusGroup, syncLabel, "ss placeholder", "renamed"} {
			require.Error(t, group.Set(disallowed), name)
			require.Equal(t, before, group.Now(), name)
		}
	}
	manual := proxies["manual"].Adapter().(*outboundgroup.Selector)
	manual.ForceSet("deleted node")
	require.Equal(t, "REJECT", manual.Now())
}

func TestSyncStatusOnly(t *testing.T) {
	cfg := syncConfig()
	cfg.ProxyGroup = append(cfg.ProxyGroup, map[string]any{"name": "all", "type": "select", "include-all": true})
	proxies, _, err := parseProxies(&cfg)
	require.NoError(t, err)
	require.Equal(t, "REJECT", proxies["all"].Adapter().(*outboundgroup.Selector).Now())
}

func TestSyncStatusRefresh(t *testing.T) {
	defer C.SetHomeDir(C.Path.HomeDir())
	C.SetHomeDir(t.TempDir())
	cfg := syncConfig()
	path := filepath.Join(C.Path.HomeDir(), "sync.yaml")
	cfg.ProxyProvider[C.SyncStatusProvider] = map[string]any{"type": "file", "path": path}
	proxies, providers, err := parseProxies(&cfg)
	require.NoError(t, err)
	source := providers[C.SyncStatusProvider].(*provider.ProxySetProvider)
	defer source.Close()
	display := proxies[C.SyncStatusGroup].Adapter().(*outboundgroup.Selector)
	require.Equal(t, "REJECT", display.Now())
	refresh := func(name, kind string) error {
		data := "proxies:\n  - {name: '" + name + "', type: " + kind + "}\n"
		require.NoError(t, os.WriteFile(path, []byte(data), 0600))
		return source.Update()
	}
	pending := "仅展示 · UID 0123456789AB · 待首次同步"
	require.NoError(t, refresh(pending, "reject"))
	require.NoError(t, display.Set(pending))
	require.NoError(t, refresh(syncLabel, "reject"))
	require.Equal(t, syncLabel, display.Now())
	require.Error(t, refresh(pending, "direct"))
	require.Equal(t, syncLabel, display.Now())
	require.Equal(t, C.Reject, display.Proxies()[0].Type())
}

func TestSyncStatusRejectsMisconfiguration(t *testing.T) {
	for _, group := range []map[string]any{
		{"name": "manual", "type": "select", "use": []string{C.SyncStatusProvider}},
		{"name": "manual", "type": "select", "proxies": []string{C.SyncStatusGroup}},
		{"name": "adaptive", "type": "fallback", "destination-aware": true, "proxies": []string{"DIRECT", C.SyncStatusGroup}},
	} {
		cfg := syncConfig()
		cfg.ProxyGroup = append(cfg.ProxyGroup, group)
		_, _, err := parseProxies(&cfg)
		require.Error(t, err)
	}
	cfg := syncConfig()
	cfg.ProxyProvider[C.SyncStatusProvider]["payload"] = []map[string]any{{"name": syncLabel, "type": "direct"}}
	_, _, err := parseProxies(&cfg)
	require.Error(t, err)
}
