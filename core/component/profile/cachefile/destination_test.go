package cachefile

import (
	"path/filepath"
	"testing"
	"time"

	"github.com/metacubex/bbolt"
)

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
