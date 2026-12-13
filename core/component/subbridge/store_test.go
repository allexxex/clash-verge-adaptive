package subbridge

import (
	"bytes"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func TestStoreRoundTripAndAtomicReplacement(t *testing.T) {
	path := filepath.Join(t.TempDir(), "nested", "state")
	for _, data := range [][]byte{[]byte("private learned domains"), {}, []byte("replacement")} {
		if err := SaveState(path, data); err != nil {
			t.Fatal(err)
		}
		got, err := LoadState(path)
		if err != nil || !bytes.Equal(got, data) {
			t.Fatalf("round trip: got %q, error %v", got, err)
		}
	}
	entries, err := os.ReadDir(filepath.Dir(path))
	if err != nil || len(entries) != 1 {
		t.Fatalf("temporary files leaked: %v, %v", entries, err)
	}
	if err := SaveState(path, make([]byte, maxStateBytes+1)); err == nil {
		t.Fatal("oversized state accepted")
	}
	got, err := LoadState(path)
	if err != nil || string(got) != "replacement" {
		t.Fatalf("failed save changed previous version: %q, %v", got, err)
	}
}

func TestStoreRejectsCorruptionAndOversize(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state")
	if err := SaveState(path, []byte("secret")); err != nil {
		t.Fatal(err)
	}
	original, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	flipped := append([]byte(nil), original...)
	flipped[len(flipped)-1] ^= 0xff
	wrongPlatform := append([]byte(nil), original...)
	wrongPlatform[len(stateMagic)] ^= 1
	for name, data := range map[string][]byte{"empty": {}, "truncated": original[:len(original)/2], "changed": flipped, "platform": wrongPlatform} {
		t.Run(name, func(t *testing.T) {
			if err := os.WriteFile(path, data, 0600); err != nil {
				t.Fatal(err)
			}
			if _, err := LoadState(path); err == nil {
				t.Fatal("corrupt state accepted")
			}
		})
	}
	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := file.Truncate(maxStoredBytes + 1); err != nil {
		t.Fatal(err)
	}
	file.Close()
	if _, err := LoadState(path); err == nil {
		t.Fatal("oversized state accepted")
	}
}

func TestStoreErrorsArePrivate(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "SECRET-TOKEN")
	if _, err := LoadState(path); !errors.Is(err, fs.ErrNotExist) || strings.Contains(err.Error(), "SECRET-TOKEN") {
		t.Fatalf("missing state error: %v", err)
	}
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	if err := SaveState(path, []byte("data")); err == nil || strings.Contains(err.Error(), "SECRET-TOKEN") {
		t.Fatalf("directory save error: %v", err)
	}
	if _, err := LoadState(path); err == nil || strings.Contains(err.Error(), "SECRET-TOKEN") {
		t.Fatalf("directory load error: %v", err)
	}
	if err := SaveState("relative", nil); err == nil {
		t.Fatal("relative path accepted")
	}
}

func TestStoreConcurrentWritesProduceCompleteVersion(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state")
	const count = 8
	var wg sync.WaitGroup
	errors := make(chan error, count)
	for i := 0; i < count; i++ {
		wg.Add(1)
		go func(value byte) {
			defer wg.Done()
			errors <- SaveState(path, bytes.Repeat([]byte{value}, 4096))
		}(byte(i))
	}
	wg.Wait()
	close(errors)
	for err := range errors {
		if err != nil {
			t.Fatal(err)
		}
	}
	data, err := LoadState(path)
	if err != nil || len(data) != 4096 || !bytes.Equal(data, bytes.Repeat(data[:1], len(data))) {
		t.Fatalf("incomplete final state: size=%d err=%v", len(data), err)
	}
}
