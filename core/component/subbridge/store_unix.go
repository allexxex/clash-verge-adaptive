//go:build !windows

package subbridge

import "os"

const stateProtection byte = 0

func protectState(data []byte) ([]byte, error)   { return data, nil }
func unprotectState(data []byte) ([]byte, error) { return data, nil }

func createPrivateStateTemp(dir string) (*os.File, error) {
	return os.CreateTemp(dir, ".rules-state-*")
}

func replaceState(from, to string) error {
	return os.Rename(from, to)
}
