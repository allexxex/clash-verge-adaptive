package cachefile

import (
	"bytes"
	"encoding/binary"
	"time"

	"github.com/metacubex/bbolt"
)

var bucketDestinationChoices = []byte("destination-choices-v1")

const destinationChoiceRecordSize = 32 + 8 + 1

// DestinationChoice returns the saved candidate index (1 or 2) and its
// expiration. A missing, expired or unreadable record is a cache miss.
func (c *CacheFile) DestinationChoice(key [32]byte, now time.Time) (byte, time.Time) {
	if c.DB == nil {
		return 0, time.Time{}
	}
	slot := destinationChoiceSlot(key)
	var choice byte
	var expires time.Time
	err := c.DB.View(func(tx *bbolt.Tx) error {
		if bucket := tx.Bucket(bucketDestinationChoices); bucket != nil {
			record := bucket.Get(slot[:])
			if len(record) == destinationChoiceRecordSize && bytes.Equal(record[:32], key[:]) {
				expires = time.Unix(int64(binary.BigEndian.Uint64(record[32:40])), 0)
				if expires.After(now) && (record[40] == 1 || record[40] == 2) {
					choice = record[40]
				}
			}
		}
		return nil
	})
	if err != nil || choice == 0 {
		return 0, time.Time{}
	}
	return choice, expires
}

// StoreDestinationChoice saves a candidate, or clears the matching entry
// when choice is zero. Records contain only a hash, expiry and candidate index.
func (c *CacheFile) StoreDestinationChoice(key [32]byte, choice byte, expires, now time.Time) error {
	if c.DB == nil || choice > 2 {
		return nil
	}
	slot := destinationChoiceSlot(key)
	return c.DB.Update(func(tx *bbolt.Tx) error {
		bucket, err := tx.CreateBucketIfNotExists(bucketDestinationChoices)
		if err != nil {
			return err
		}
		if now.Unix()-int64(bucket.Sequence()) >= 60 {
			var expired [][2]byte
			err := bucket.ForEach(func(slot, value []byte) error {
				if len(slot) != 2 {
					return nil
				}
				if len(value) != destinationChoiceRecordSize || int64(binary.BigEndian.Uint64(value[32:40])) <= now.Unix() {
					expired = append(expired, [2]byte{slot[0], slot[1]})
				}
				return nil
			})
			if err != nil {
				return err
			}
			for _, key := range expired {
				if err := bucket.Delete(key[:]); err != nil {
					return err
				}
			}
			if err := bucket.SetSequence(uint64(now.Unix())); err != nil {
				return err
			}
		}
		if choice == 0 || !expires.After(now) {
			if record := bucket.Get(slot[:]); len(record) == destinationChoiceRecordSize && bytes.Equal(record[:32], key[:]) {
				return bucket.Delete(slot[:])
			}
			return nil
		}
		var record [destinationChoiceRecordSize]byte
		copy(record[:32], key[:])
		binary.BigEndian.PutUint64(record[32:40], uint64(expires.Unix()))
		record[40] = choice
		return bucket.Put(slot[:], record[:])
	})
}

// A 12-bit slot limits total records to 4096 across groups and networks.
// Matching the full digest prevents a collision from reusing another route.
func destinationChoiceSlot(key [32]byte) [2]byte {
	return [2]byte{key[0] & 0x0f, key[1]}
}
