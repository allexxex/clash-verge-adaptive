//go:build windows

package subbridge

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
)

func TestStoreWindowsDPAPIAndPrivateACL(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state")
	plain := []byte("private-domain.example / secret-read-token / learned-route")
	for i := 0; i < 2; i++ {
		if err := SaveState(path, plain); err != nil {
			t.Fatal(err)
		}
		disk, err := os.ReadFile(path)
		if err != nil || bytes.Contains(disk, plain) || bytes.Contains(disk, []byte("private-domain.example")) {
			t.Fatalf("DPAPI ciphertext check failed: %v", err)
		}
		data, err := LoadState(path)
		if err != nil || !bytes.Equal(data, plain) {
			t.Fatalf("current-user DPAPI round trip failed: %v", err)
		}
		sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
		if err != nil {
			t.Fatal(err)
		}
		user, err := windows.GetCurrentProcessToken().GetTokenUser()
		if err != nil {
			t.Fatal(err)
		}
		if got := sd.String(); !strings.Contains(got, "D:P") || strings.Count(got, "(A;") != 1 || !strings.Contains(got, user.User.Sid.String()) {
			t.Fatalf("state ACL is not protected and current-user-only: %s", got)
		}
	}
}
