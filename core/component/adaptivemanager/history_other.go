//go:build !windows

package adaptivemanager

import "errors"

func sealHistory([]byte) ([]byte, error) {
	return nil, errors.New("encrypted-history-requires-windows")
}
func unsealHistory([]byte) ([]byte, error) {
	return nil, errors.New("encrypted-history-requires-windows")
}
