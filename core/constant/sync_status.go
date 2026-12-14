package constant

import "strings"

const (
	SyncStatusProvider    = "cva-sync-status"
	SyncStatusGroup       = "同步状态（仅展示）"
	SyncStatusLabelPrefix = "仅展示 · UID "
	SyncStatusHost        = "sync.invalid"
)

// A converted Shadowrocket entry can lose its label or its original protocol.
func IsSyncStatus(name, server string) bool {
	return name == SyncStatusGroup || name == SyncStatusProvider || strings.HasPrefix(name, SyncStatusLabelPrefix) ||
		strings.EqualFold(strings.TrimSuffix(strings.TrimSpace(server), "."), SyncStatusHost)
}
