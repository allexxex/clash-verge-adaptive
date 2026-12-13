package cachefile

import (
	"encoding/binary"
	"errors"
	"path/filepath"
	"testing"
	"time"

	"github.com/metacubex/bbolt"
)

func openDestinationTestCache(t *testing.T) *CacheFile {
	t.Helper()
	db, err := bbolt.Open(filepath.Join(t.TempDir(), "cache.db"), 0o600, &bbolt.Options{NoSync: true})
	if err != nil {
		t.Fatal(err)
	}
	c := &CacheFile{DB: db}
	t.Cleanup(func() { _ = c.Close() })
	return c
}

func TestDestinationChoiceSurvivesReopenAndYears(t *testing.T) {
	path := filepath.Join(t.TempDir(), "cache.db")
	open := func() *CacheFile {
		t.Helper()
		db, err := bbolt.Open(path, 0o600, nil)
		if err != nil {
			t.Fatal(err)
		}
		return &CacheFile{DB: db}
	}
	key, collision := [32]byte{1, 2, 3}, [32]byte{1, 2, 4}
	checkedAt := time.Date(2026, 12, 31, 23, 59, 59, 123, time.UTC)
	future := time.Date(2227, 1, 1, 0, 0, 0, 0, time.UTC)
	c := open()
	if err := c.StoreDestinationChoice(key, 2, checkedAt); err != nil {
		t.Fatal(err)
	}
	if err := c.Close(); err != nil {
		t.Fatal(err)
	}
	c = open()
	defer c.Close()
	if got, checked := c.DestinationChoice(key, future); got != 2 || !checked.Equal(checkedAt.Truncate(time.Second)) {
		t.Fatalf("reopened choice = %d, checked = %v", got, checked)
	}
	if got, _ := c.DestinationChoice(collision, future); got != 0 {
		t.Fatal("another digest reused a choice")
	}
	if err := c.StoreDestinationChoice(collision, 1, future); err != nil {
		t.Fatal(err)
	}
	if got, _ := c.DestinationChoice(key, future); got != 2 {
		t.Fatal("a later write removed an old choice")
	}
	if err := c.StoreDestinationChoice(key, 1, future); err != nil {
		t.Fatal(err)
	}
	if got, checked := c.DestinationChoice(key, checkedAt); got != 1 || !checked.Equal(future) {
		t.Fatal("a corrected choice was lost after the wall clock moved backwards")
	}
	if err := c.StoreDestinationChoice(key, 0, time.Time{}); err != nil {
		t.Fatal(err)
	}
	if got, _ := c.DestinationChoice(key, future); got != 0 {
		t.Fatal("deleted choice was reused")
	}
	if got, _ := c.DestinationChoice(collision, future); got != 1 {
		t.Fatal("deletion affected a different full digest")
	}
}

func TestDestinationChoiceRejectsMalformedRecords(t *testing.T) {
	c := openDestinationTestCache(t)
	now := time.Unix(1000, 0)
	key := [32]byte{1, 2, 3}
	encoded := encodeDestinationChoice(2, now)
	valid := encoded[:]
	changed := func(offset int, value byte) []byte {
		record := append([]byte(nil), valid...)
		record[offset] = value
		return record
	}
	for _, test := range []struct {
		name   string
		record []byte
	}{
		{"empty", nil},
		{"truncated", valid[:8]},
		{"oversized", append(append([]byte(nil), valid...), 0)},
		{"invalid timestamp", changed(0, 0x80)},
		{"zero candidate", changed(8, 0)},
		{"unknown candidate", changed(8, 3)},
	} {
		t.Run(test.name, func(t *testing.T) {
			err := c.DB.Update(func(tx *bbolt.Tx) error {
				bucket, err := tx.CreateBucketIfNotExists(bucketDestinationChoices)
				if err != nil {
					return err
				}
				return bucket.Put(key[:], test.record)
			})
			if err != nil {
				t.Fatal(err)
			}
			if choice, checked := c.DestinationChoice(key, now); choice != 0 || !checked.IsZero() {
				t.Fatalf("malformed record returned choice %d, checked %v", choice, checked)
			}
			if err := c.StoreDestinationChoice(key, 0, time.Time{}); err != nil {
				t.Fatal(err)
			}
			if err := c.DB.View(func(tx *bbolt.Tx) error {
				if tx.Bucket(bucketDestinationChoices).Get(key[:]) != nil {
					t.Error("bad record was not deleted")
				}
				return nil
			}); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestDestinationChoiceInvalidWrites(t *testing.T) {
	c := openDestinationTestCache(t)
	key := [32]byte{1}
	now := time.Unix(1000, 0)
	if err := c.StoreDestinationChoice(key, 1, now); err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		choice  byte
		checked time.Time
	}{
		{3, now}, {1, time.Time{}}, {1, time.Unix(-1, 0)},
	} {
		if err := c.StoreDestinationChoice(key, test.choice, test.checked); err == nil {
			t.Fatal("invalid write succeeded")
		}
	}
	if got, checked := c.DestinationChoice(key, now); got != 1 || !checked.Equal(now) {
		t.Fatal("invalid write changed a valid choice")
	}
}

func TestDestinationChoiceUnavailableDatabase(t *testing.T) {
	now, key := time.Unix(1000, 0), [32]byte{1, 2, 3}
	unavailable := &CacheFile{}
	if choice, checked := unavailable.DestinationChoice(key, now); choice != 0 || !checked.IsZero() {
		t.Fatal("unavailable database returned a choice")
	}
	if err := unavailable.StoreDestinationChoice(key, 1, now); err != nil {
		t.Fatal(err)
	}
	if err := unavailable.MigrateDestinationChoices(now); err != nil {
		t.Fatal(err)
	}
	c := openDestinationTestCache(t)
	if err := c.StoreDestinationChoice(key, 2, now); err != nil {
		t.Fatal(err)
	}
	if err := c.Close(); err != nil {
		t.Fatal(err)
	}
	if choice, checked := c.DestinationChoice(key, now); choice != 0 || !checked.IsZero() {
		t.Fatal("closed database returned a choice")
	}
	if err := c.StoreDestinationChoice(key, 1, now); !errors.Is(err, bbolt.ErrDatabaseNotOpen) {
		t.Fatalf("closed write: %v", err)
	}
	if err := c.MigrateDestinationChoices(now); !errors.Is(err, bbolt.ErrDatabaseNotOpen) {
		t.Fatalf("closed migration: %v", err)
	}
}

func TestDestinationChoicesDoNotEvictCollisions(t *testing.T) {
	c := openDestinationTestCache(t)
	checkedAt := time.Unix(1000, 0)
	keyFor := func(index int) [32]byte {
		key := [32]byte{1, 2}
		binary.BigEndian.PutUint64(key[24:], uint64(index))
		return key
	}
	for index := 0; index < 8192; index++ {
		if err := c.StoreDestinationChoice(keyFor(index), byte(index%2+1), checkedAt); err != nil {
			t.Fatal(err)
		}
	}
	count := 0
	if err := c.DB.View(func(tx *bbolt.Tx) error {
		return tx.Bucket(bucketDestinationChoices).ForEach(func(key, value []byte) error {
			count++
			if len(key) != 32 || len(value) != destinationChoiceRecordSize {
				t.Error("invalid full key or record")
			}
			return nil
		})
	}); err != nil {
		t.Fatal(err)
	}
	if count != 8192 {
		t.Fatalf("8192 same-slot destinations retained %d records", count)
	}
	for index := 0; index < 8192; index++ {
		if choice, checked := c.DestinationChoice(keyFor(index), checkedAt.AddDate(200, 0, 0)); choice != byte(index%2+1) || !checked.Equal(checkedAt) {
			t.Fatalf("destination %d was overwritten or expired", index)
		}
	}
}
