package cachefile

import (
	"encoding/binary"
	"errors"
	"path/filepath"
	"testing"
	"time"

	"github.com/metacubex/bbolt"
)

func legacyDestinationRecord(key [32]byte, choice byte, expires time.Time) []byte {
	record := make([]byte, destinationChoiceV1RecordSize)
	copy(record, key[:])
	binary.BigEndian.PutUint64(record[32:40], uint64(expires.Unix()))
	record[40] = choice
	return record
}

func putLegacyDestination(t *testing.T, c *CacheFile, key [32]byte, choice byte, expires time.Time) {
	t.Helper()
	if err := c.DB.Update(func(tx *bbolt.Tx) error {
		bucket, err := tx.CreateBucketIfNotExists(bucketDestinationChoicesV1)
		if err != nil {
			return err
		}
		slot := destinationChoiceV1Slot(key)
		return bucket.Put(slot[:], legacyDestinationRecord(key, choice, expires))
	}); err != nil {
		t.Fatal(err)
	}
}

func destinationTransactionID(t *testing.T, c *CacheFile) int {
	t.Helper()
	var id int
	if err := c.DB.View(func(tx *bbolt.Tx) error { id = tx.ID(); return nil }); err != nil {
		t.Fatal(err)
	}
	return id
}

func TestDestinationChoiceMigration(t *testing.T) {
	c := openDestinationTestCache(t)
	now := time.Date(2026, 12, 31, 23, 0, 0, 0, time.UTC)
	live, expired, invalid := [32]byte{1, 2}, [32]byte{1, 3}, [32]byte{1, 4}
	putLegacyDestination(t, c, live, 2, now.Add(time.Hour))
	putLegacyDestination(t, c, expired, 1, now)
	putLegacyDestination(t, c, invalid, 3, now.Add(time.Hour))
	if err := c.DB.Update(func(tx *bbolt.Tx) error {
		bucket := tx.Bucket(bucketDestinationChoicesV1)
		if err := bucket.Put([]byte{1, 5}, []byte{1}); err != nil {
			return err
		}
		// A full record under the wrong slot must not become a trusted key.
		return bucket.Put([]byte{1, 7}, legacyDestinationRecord([32]byte{1, 6}, 1, now.Add(time.Hour)))
	}); err != nil {
		t.Fatal(err)
	}
	before := destinationTransactionID(t, c)
	if choice, checked := c.DestinationChoice(live, now); choice != 2 || !checked.Equal(now.Add(-23*time.Hour)) {
		t.Fatalf("v1 fallback = %d, %v", choice, checked)
	}
	if destinationTransactionID(t, c) != before {
		t.Fatal("a read migrated history without explicit enablement")
	}
	if err := c.MigrateDestinationChoices(now); err != nil {
		t.Fatal(err)
	}
	if choice, checked := c.DestinationChoice(live, now.AddDate(100, 0, 0)); choice != 2 || !checked.Equal(now.Add(-23*time.Hour)) {
		t.Fatalf("migrated record expired or changed validation time: %d, %v", choice, checked)
	}
	for _, key := range [][32]byte{expired, invalid, {1, 5}, {1, 6}} {
		if choice, _ := c.DestinationChoice(key, now.Add(-time.Hour)); choice != 0 {
			t.Fatal("an expired or malformed v1 record was imported")
		}
	}
	late := [32]byte{1, 8}
	putLegacyDestination(t, c, late, 1, now.Add(time.Hour))
	before = destinationTransactionID(t, c)
	if err := c.MigrateDestinationChoices(now); err != nil {
		t.Fatal(err)
	}
	if destinationTransactionID(t, c) != before {
		t.Fatal("completed migration opened another write transaction")
	}
	if choice, _ := c.DestinationChoice(late, now); choice != 0 {
		t.Fatal("v1 was imported again after migration completed")
	}
	if err := c.StoreDestinationChoice(live, 0, time.Time{}); err != nil {
		t.Fatal(err)
	}
	if choice, _ := c.DestinationChoice(live, now); choice != 0 {
		t.Fatal("deletion resurrected the retained v1 record")
	}
}

func TestDestinationChoiceMigrationRollback(t *testing.T) {
	c := openDestinationTestCache(t)
	now := time.Now().Truncate(time.Second)
	key := [32]byte{1, 2}
	putLegacyDestination(t, c, key, 2, now.Add(time.Hour))
	abort := errors.New("abort migration transaction")
	if err := c.DB.Update(func(tx *bbolt.Tx) error {
		if _, err := destinationChoicesBucket(tx, now); err != nil {
			return err
		}
		return abort
	}); !errors.Is(err, abort) {
		t.Fatal(err)
	}
	if err := c.DB.View(func(tx *bbolt.Tx) error {
		if tx.Bucket(bucketDestinationChoices) != nil {
			t.Error("failed migration left its completion marker")
		}
		if tx.Bucket(bucketDestinationChoicesV1) == nil {
			t.Error("failed migration removed legacy history")
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if choice, _ := c.DestinationChoice(key, now); choice != 2 {
		t.Fatal("failed migration prevented v1 fallback")
	}
	other := [32]byte{1, 2, 1}
	if err := c.StoreDestinationChoice(other, 1, now); err != nil {
		t.Fatal(err)
	}
	if choice, _ := c.DestinationChoice(key, now.AddDate(1, 0, 0)); choice != 2 {
		t.Fatal("first write did not migrate legacy history")
	}
	if choice, _ := c.DestinationChoice(other, now); choice != 1 {
		t.Fatal("first v2 write was lost")
	}
}

func TestDestinationChoiceReadOnly(t *testing.T) {
	for _, version := range []string{"v1", "v2"} {
		t.Run(version, func(t *testing.T) {
			file := filepath.Join(t.TempDir(), "cache.db")
			db, err := bbolt.Open(file, 0o600, nil)
			if err != nil {
				t.Fatal(err)
			}
			c := &CacheFile{DB: db}
			now, key := time.Now().Truncate(time.Second), [32]byte{1, 2}
			if version == "v1" {
				putLegacyDestination(t, c, key, 2, now.Add(24*time.Hour))
			} else if err := c.StoreDestinationChoice(key, 2, now); err != nil {
				t.Fatal(err)
			}
			if err := c.Close(); err != nil {
				t.Fatal(err)
			}
			db, err = bbolt.Open(file, 0o600, &bbolt.Options{ReadOnly: true})
			if err != nil {
				t.Fatal(err)
			}
			c = &CacheFile{DB: db}
			defer c.Close()
			if choice, checked := c.DestinationChoice(key, now); choice != 2 || !checked.Equal(now) {
				t.Fatal("read-only cache did not return its saved preference")
			}
			err = c.MigrateDestinationChoices(now)
			if version == "v1" {
				if !errors.Is(err, bbolt.ErrDatabaseReadOnly) {
					t.Fatalf("read-only v1 migration: %v", err)
				}
				if choice, _ := c.DestinationChoice(key, now.Add(24*time.Hour)); choice != 0 {
					t.Fatal("unmigrated v1 fallback ignored the legacy expiration")
				}
			} else {
				if err != nil {
					t.Fatalf("read-only v2 required a redundant migration: %v", err)
				}
				if choice, _ := c.DestinationChoice(key, now.AddDate(100, 0, 0)); choice != 2 {
					t.Fatal("read-only v2 preference expired")
				}
			}
			if err := c.StoreDestinationChoice(key, 0, time.Time{}); !errors.Is(err, bbolt.ErrDatabaseReadOnly) {
				t.Fatalf("read-only deletion: %v", err)
			}
			if choice, _ := c.DestinationChoice(key, now); choice != 2 {
				t.Fatal("failed deletion changed history")
			}
		})
	}
}
