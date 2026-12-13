//go:build !windows

package subbridge

import (
	"os"
	"path/filepath"
	"testing"
)

func TestStoreUnixPrivatePermissions(t *testing.T) {
	path := filepath.Join(t.TempDir(), "private", "state")
	if err := SaveState(path, []byte("rules")); err != nil {
		t.Fatal(err)
	}
	for _, entry := range []struct {
		path string
		mode os.FileMode
	}{{path, 0600}, {filepath.Dir(path), 0700}} {
		info, err := os.Stat(entry.path)
		if err != nil || info.Mode().Perm() != entry.mode {
			t.Fatalf("private permissions: %v, %v", info, err)
		}
	}
}
