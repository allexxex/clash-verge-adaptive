package cachefile

import (
	"bytes"
	"encoding/binary"
	"errors"
	"math"
	"time"

	"github.com/metacubex/bbolt"
)

var (
	bucketDestinationChoices   = []byte("destination-choices-v2")
	bucketDestinationChoicesV1 = []byte("destination-choices-v1")
)

const (
	destinationChoiceRecordSize   = 8 + 1
	destinationChoiceV1RecordSize = 32 + 8 + 1
	destinationChoiceV1Age        = 24 * 60 * 60
)

// MigrateDestinationChoices is called only when persistent learning is enabled.
// Creating v2 and importing live RC2 records is one transaction. The v2 bucket
// is the migration marker; retained v1 data can never resurrect deleted choices.
func (c *CacheFile) MigrateDestinationChoices(now time.Time) error {
	if c.DB == nil {
		return nil
	}
	var migrated bool
	if err := c.DB.View(func(tx *bbolt.Tx) error {
		migrated = tx.Bucket(bucketDestinationChoices) != nil
		return nil
	}); err != nil || migrated {
		return err
	}
	return c.DB.Update(func(tx *bbolt.Tx) error {
		_, err := destinationChoicesBucket(tx, now)
		return err
	})
}

// DestinationChoice returns a candidate (1 or 2) and its last validation time.
// V2 choices do not expire. Before a successful migration, reads can still use
// valid v1 records without writing, including when the database is read-only.
func (c *CacheFile) DestinationChoice(key [32]byte, now time.Time) (byte, time.Time) {
	if c.DB == nil {
		return 0, time.Time{}
	}
	var choice byte
	var checkedAt time.Time
	err := c.DB.View(func(tx *bbolt.Tx) error {
		if bucket := tx.Bucket(bucketDestinationChoices); bucket != nil {
			choice, checkedAt = decodeDestinationChoice(bucket.Get(key[:]))
		} else if bucket := tx.Bucket(bucketDestinationChoicesV1); bucket != nil {
			slot := destinationChoiceV1Slot(key)
			record := bucket.Get(slot[:])
			if len(record) == destinationChoiceV1RecordSize && bytes.Equal(record[:32], key[:]) {
				choice, checkedAt = decodeDestinationChoiceV1(record, now)
			}
		}
		return nil
	})
	if err != nil || choice == 0 {
		return 0, time.Time{}
	}
	return choice, checkedAt
}

// StoreDestinationChoice saves a full digest, validation time and candidate.
// Choice zero removes that exact digest, including an unreadable stored record.
func (c *CacheFile) StoreDestinationChoice(key [32]byte, choice byte, checkedAt time.Time) error {
	if c.DB == nil {
		return nil
	}
	if choice > 2 {
		return errors.New("invalid destination candidate")
	}
	if choice != 0 && (checkedAt.IsZero() || checkedAt.Unix() < 0) {
		return errors.New("invalid destination validation time")
	}
	return c.DB.Update(func(tx *bbolt.Tx) error {
		bucket, err := destinationChoicesBucket(tx, time.Now())
		if err != nil {
			return err
		}
		if choice == 0 {
			return bucket.Delete(key[:])
		}
		record := encodeDestinationChoice(choice, checkedAt)
		return bucket.Put(key[:], record[:])
	})
}

func destinationChoicesBucket(tx *bbolt.Tx, now time.Time) (*bbolt.Bucket, error) {
	if bucket := tx.Bucket(bucketDestinationChoices); bucket != nil {
		return bucket, nil
	}
	bucket, err := tx.CreateBucket(bucketDestinationChoices)
	if err != nil {
		return nil, err
	}
	if legacy := tx.Bucket(bucketDestinationChoicesV1); legacy != nil {
		err = legacy.ForEach(func(slot, value []byte) error {
			choice, checkedAt := decodeDestinationChoiceV1(value, now)
			if choice == 0 || len(slot) != 2 {
				return nil
			}
			var key [32]byte
			copy(key[:], value[:32])
			expected := destinationChoiceV1Slot(key)
			if !bytes.Equal(slot, expected[:]) {
				return nil
			}
			record := encodeDestinationChoice(choice, checkedAt)
			return bucket.Put(key[:], record[:])
		})
	}
	return bucket, err
}

func encodeDestinationChoice(choice byte, checkedAt time.Time) [destinationChoiceRecordSize]byte {
	var record [destinationChoiceRecordSize]byte
	binary.BigEndian.PutUint64(record[:8], uint64(checkedAt.Unix()))
	record[8] = choice
	return record
}

func decodeDestinationChoice(record []byte) (byte, time.Time) {
	if len(record) != destinationChoiceRecordSize || (record[8] != 1 && record[8] != 2) {
		return 0, time.Time{}
	}
	seconds := binary.BigEndian.Uint64(record[:8])
	if seconds > math.MaxInt64 {
		return 0, time.Time{}
	}
	return record[8], time.Unix(int64(seconds), 0)
}

func decodeDestinationChoiceV1(record []byte, now time.Time) (byte, time.Time) {
	if len(record) != destinationChoiceV1RecordSize || (record[40] != 1 && record[40] != 2) {
		return 0, time.Time{}
	}
	expires := binary.BigEndian.Uint64(record[32:40])
	if expires > math.MaxInt64 || expires < destinationChoiceV1Age || int64(expires) <= now.Unix() {
		return 0, time.Time{}
	}
	return record[40], time.Unix(int64(expires)-destinationChoiceV1Age, 0)
}

func destinationChoiceV1Slot(key [32]byte) [2]byte {
	return [2]byte{key[0] & 0x0f, key[1]}
}
