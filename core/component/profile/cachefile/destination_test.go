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

func TestDestinationChoiceSurvivesReopen(t *testing.T) {
	path := filepath.Join(t.TempDir(), "cache.db")
	open := func() *CacheFile {
		t.Helper()
		db, err := bbolt.Open(path, 0o600, nil)
		if err != nil {
			t.Fatal(err)
		}
		return &CacheFile{DB: db}
	}
	key := [32]byte{1, 2, 3}
	collision := [32]byte{1, 2, 4}
	now := time.Unix(1000, 0)
	expires := now.Add(time.Minute)
	c := open()
	if err := c.StoreDestinationChoice(key, 2, expires, now); err != nil {
		_ = c.Close()
		t.Fatal(err)
	}
	if err := c.Close(); err != nil {
		t.Fatal(err)
	}
	c = open()
	defer c.Close()
	if got, expiration := c.DestinationChoice(key, now); got != 2 || !expiration.Equal(expires) {
		t.Fatalf("reopened choice = %d, expiry = %v", got, expiration)
	}
	if got, _ := c.DestinationChoice(collision, now); got != 0 {
		t.Fatal("another digest reused a colliding slot")
	}
	if got, _ := c.DestinationChoice(key, expires); got != 0 {
		t.Fatal("expired preference was reused")
	}
	other := [32]byte{1, 3, 3}
	if err := c.StoreDestinationChoice(other, 1, expires.Add(time.Minute), expires); err != nil {
		t.Fatal(err)
	}
	err := c.DB.View(func(tx *bbolt.Tx) error {
		slot := destinationChoiceSlot(key)
		if tx.Bucket(bucketDestinationChoices).Get(slot[:]) != nil {
			t.Error("expired preference was left in the cache")
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := c.StoreDestinationChoice(other, 0, time.Time{}, expires); err != nil {
		t.Fatal(err)
	}
	if got, _ := c.DestinationChoice(other, expires); got != 0 {
		t.Fatal("deleted preference was reused")
	}
}

func TestDestinationChoiceRejectsMalformedRecords(t *testing.T) {
	c := openDestinationTestCache(t)
	now := time.Unix(1000, 0)
	key := [32]byte{1, 2, 3}
	valid := make([]byte, destinationChoiceRecordSize)
	copy(valid, key[:])
	binary.BigEndian.PutUint64(valid[32:40], uint64(now.Add(time.Minute).Unix()))
	valid[40] = 2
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
		{"truncated", valid[:40]},
		{"oversized", append(append([]byte(nil), valid...), 0)},
		{"wrong digest", changed(31, 1)},
		{"zero candidate", changed(40, 0)},
		{"unknown candidate", changed(40, 3)},
	} {
		t.Run(test.name, func(t *testing.T) {
			err := c.DB.Update(func(tx *bbolt.Tx) error {
				bucket, err := tx.CreateBucketIfNotExists(bucketDestinationChoices)
				if err != nil {
					return err
				}
				slot := destinationChoiceSlot(key)
				return bucket.Put(slot[:], test.record)
			})
			if err != nil {
				t.Fatal(err)
			}
			if choice, expires := c.DestinationChoice(key, now); choice != 0 || !expires.IsZero() {
				t.Fatalf("malformed record returned choice %d, expiry %v", choice, expires)
			}
		})
	}
}

func TestDestinationChoiceUnavailableDatabase(t *testing.T) {
	now := time.Unix(1000, 0)
	key := [32]byte{1, 2, 3}
	unavailable := &CacheFile{}
	if choice, expires := unavailable.DestinationChoice(key, now); choice != 0 || !expires.IsZero() {
		t.Fatal("unavailable database returned a choice")
	}
	if err := unavailable.StoreDestinationChoice(key, 1, now.Add(time.Minute), now); err != nil {
		t.Fatalf("unavailable cache must remain optional: %v", err)
	}
	c := openDestinationTestCache(t)
	if err := c.StoreDestinationChoice(key, 2, now.Add(time.Minute), now); err != nil {
		t.Fatal(err)
	}
	if err := c.Close(); err != nil {
		t.Fatal(err)
	}
	if choice, expires := c.DestinationChoice(key, now); choice != 0 || !expires.IsZero() {
		t.Fatal("closed database returned a choice")
	}
	if err := c.StoreDestinationChoice(key, 1, now.Add(time.Minute), now); !errors.Is(err, bbolt.ErrDatabaseNotOpen) {
		t.Fatalf("closed database write error = %v", err)
	}
}

func TestDestinationChoiceCapacity(t *testing.T) {
	c := openDestinationTestCache(t)
	now := time.Unix(1000, 0)
	expires := now.Add(time.Minute)
	for index := 0; index < 8192; index++ {
		key := [32]byte{byte(index >> 8), byte(index)}
		if err := c.StoreDestinationChoice(key, 2, expires, now); err != nil {
			t.Fatal(err)
		}
	}
	count := 0
	if err := c.DB.View(func(tx *bbolt.Tx) error {
		return tx.Bucket(bucketDestinationChoices).ForEach(func(key, value []byte) error {
			count++
			if len(key) != 2 || len(value) != destinationChoiceRecordSize {
				t.Error("cache contains an invalid slot or record")
			}
			return nil
		})
	}); err != nil {
		t.Fatal(err)
	}
	if count != 4096 {
		t.Fatalf("8192 destinations retained %d records, want 4096", count)
	}
	for index := 0; index < 4096; index++ {
		old := [32]byte{byte(index >> 8), byte(index)}
		newer := old
		newer[0] |= 0x10
		if choice, _ := c.DestinationChoice(old, now); choice != 0 {
			t.Fatal("evicted digest reused the newer record in its slot")
		}
		if choice, _ := c.DestinationChoice(newer, now); choice != 2 {
			t.Fatal("newer digest was not retained in its slot")
		}
	}
}
