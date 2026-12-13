package subbridge

import (
	"os"
	"path/filepath"
)

// Keep the per-process bootstrap capability readable only by the current
// account. The protected database never contains this capability.
func WriteShortcut(file, addr string) error {
	f, err := createPrivateStateTemp(filepath.Dir(file))
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = f.WriteString("[InternetShortcut]\r\nURL=" + addr + "\r\n")
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return replaceState(f.Name(), file)
}
