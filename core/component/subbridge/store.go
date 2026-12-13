package subbridge

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sync"
)

const maxStateBytes = 8 << 20
const maxStoredBytes = maxStateBytes + (1 << 20)
const stateMagic = "CVRULE01"

var stateWriteMu sync.Mutex

// SaveState atomically replaces a private state file. Windows encrypts it with
// current-user DPAPI; other systems protect plaintext with file permissions.
func SaveState(path string, data []byte) error {
	stateWriteMu.Lock()
	defer stateWriteMu.Unlock()
	if !filepath.IsAbs(path) || len(data) > maxStateBytes {
		return errors.New("invalid state path or size")
	}
	if info, err := os.Lstat(path); err == nil {
		if !info.Mode().IsRegular() {
			return errors.New("state target is not a regular file")
		}
	} else if !errors.Is(err, fs.ErrNotExist) {
		return stateFileError("inspect", err)
	}
	payload := make([]byte, 8+sha256.Size+len(data))
	binary.BigEndian.PutUint64(payload, uint64(len(data)))
	digest := sha256.Sum256(data)
	copy(payload[8:], digest[:])
	copy(payload[8+sha256.Size:], data)
	sealed, err := protectState(payload)
	if err != nil {
		return errors.New("state encryption failed")
	}
	if len(sealed)+len(stateMagic)+1 > maxStoredBytes {
		return errors.New("encrypted state exceeds size limit")
	}
	dir := filepath.Dir(path)
	if err = os.MkdirAll(dir, 0700); err != nil {
		return stateFileError("create directory", err)
	}
	f, err := createPrivateStateTemp(dir)
	if err != nil {
		return stateFileError("create", err)
	}
	temp := f.Name()
	defer os.Remove(temp)
	_, err = f.Write(append(append([]byte(stateMagic), stateProtection), sealed...))
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil {
		return stateFileError("write", err)
	}
	if closeErr != nil {
		return stateFileError("close", closeErr)
	}
	if err = replaceState(temp, path); err != nil {
		return stateFileError("replace", err)
	}
	return nil
}

func LoadState(path string) ([]byte, error) {
	if !filepath.IsAbs(path) {
		return nil, errors.New("state path must be absolute")
	}
	info, err := os.Lstat(path)
	if err != nil {
		return nil, stateFileError("inspect", err)
	}
	if !info.Mode().IsRegular() || info.Size() > maxStoredBytes {
		return nil, errors.New("invalid state file or size")
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, stateFileError("open", err)
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxStoredBytes+1))
	if err != nil {
		return nil, stateFileError("read", err)
	}
	if len(data) > maxStoredBytes || len(data) < len(stateMagic)+1 || string(data[:len(stateMagic)]) != stateMagic || data[len(stateMagic)] != stateProtection {
		return nil, errors.New("invalid state format")
	}
	payload, err := unprotectState(data[len(stateMagic)+1:])
	if err != nil {
		return nil, errors.New("state decryption failed")
	}
	if len(payload) < 8+sha256.Size || len(payload) > maxStateBytes+8+sha256.Size || binary.BigEndian.Uint64(payload) != uint64(len(payload)-8-sha256.Size) {
		return nil, errors.New("invalid state payload")
	}
	plain := payload[8+sha256.Size:]
	digest := sha256.Sum256(plain)
	if !bytes.Equal(digest[:], payload[8:8+sha256.Size]) {
		return nil, errors.New("state checksum mismatch")
	}
	return plain, nil
}

func stateFileError(operation string, err error) error {
	for _, known := range []error{fs.ErrNotExist, fs.ErrPermission, fs.ErrExist} {
		if errors.Is(err, known) {
			return fmt.Errorf("state %s failed: %w", operation, known)
		}
	}
	return fmt.Errorf("state %s failed", operation)
}
