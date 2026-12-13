package outboundgroup

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"sync"
	"sync/atomic"
	"time"

	"github.com/metacubex/mihomo/component/profile/cachefile"
	C "github.com/metacubex/mihomo/constant"
)

type destinationHistory struct {
	scope [32]byte
}

type destinationHistoryUpdate struct {
	key     [32]byte
	choice  byte
	expires time.Time
	barrier chan error
}

var (
	destinationHistoryOnce  sync.Once
	destinationHistoryQueue chan destinationHistoryUpdate
	destinationHistoryReady atomic.Bool
)

func newDestinationHistory(group, network string, proxies [2]C.Proxy) *destinationHistory {
	fields := []string{network, group}
	for _, proxy := range proxies {
		fields = append(fields, proxy.Name(), proxy.Type().String(), proxy.Addr())
	}
	encoded, _ := json.Marshal(fields)
	return &destinationHistory{scope: sha256.Sum256(encoded)}
}

func (h *destinationHistory) key(key destinationKey) [32]byte {
	if key.network != ([32]byte{}) {
		// Bind both disk and memory records to the network observed at dial start.
		encoded, _ := json.Marshal([]any{h.scope, key.network, key.host, key.port})
		return sha256.Sum256(encoded)
	}
	var input [32 + 2 + 253]byte
	copy(input[:32], h.scope[:])
	binary.BigEndian.PutUint16(input[32:34], key.port)
	return sha256.Sum256(input[:34+copy(input[34:], key.host)])
}

func enqueueDestinationHistory(update destinationHistoryUpdate) {
	destinationHistoryOnce.Do(func() {
		destinationHistoryQueue = make(chan destinationHistoryUpdate, 128)
		go func() {
			cache := cachefile.Cache()
			var pending error
			for update := range destinationHistoryQueue {
				if update.barrier != nil {
					update.barrier <- pending
					pending = nil
					continue
				}
				if cache.DB == nil {
					pending = errors.New("destination cache unavailable")
					continue
				}
				if err := cache.StoreDestinationChoice(update.key, update.choice, update.expires, time.Now()); err != nil {
					pending = err
				}
			}
		}()
		destinationHistoryReady.Store(true)
	})
	select {
	case destinationHistoryQueue <- update:
	default:
	}
}

// SyncDestinationHistory waits only for writes enqueued before the barrier.
// A terminated process can still lose later writes, so callers should stop ingress first.
func SyncDestinationHistory(timeout time.Duration) error {
	if !destinationHistoryReady.Load() {
		return nil
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	barrier := make(chan error, 1)
	select {
	case destinationHistoryQueue <- destinationHistoryUpdate{barrier: barrier}:
	case <-timer.C:
		return errors.New("destination cache sync timed out")
	}
	select {
	case err := <-barrier:
		return err
	case <-timer.C:
		return errors.New("destination cache sync timed out")
	}
}

// The second result identifies a preference loaded from disk by this dial.
func (d *destinationFallback) preference(key destinationKey) (string, bool) {
	if current, ok := d.preferred.Get(key); ok || d.disk == nil {
		return current, false
	}
	d.update.Lock()
	defer d.update.Unlock()
	if current, ok := d.preferred.Get(key); ok {
		return current, false
	}
	// An expired in-memory preference must compare paths again, rather than
	// repeatedly reloading a still-valid restart record.
	if _, seen := d.restored.Get(key); seen {
		return "", false
	}
	d.restored.Set(key, true)
	choice, expires := cachefile.Cache().DestinationChoice(d.disk.key(key), time.Now())
	if choice == 0 {
		return "", false
	}
	current := d.proxies[choice-1].Name()
	if limit := time.Now().Add(destinationTTL * time.Second); expires.After(limit) {
		expires = limit
	}
	d.preferred.SetWithExpire(key, current, expires)
	return current, true
}

func (d *destinationFallback) remember(key destinationKey, previous, choice string) {
	d.update.Lock()
	defer d.update.Unlock()
	if current, ok := d.preferred.Get(key); ok && current != previous {
		return
	}
	now := time.Now()
	expires := now.Add(destinationTTL * time.Second)
	if choice != "" {
		d.preferred.SetWithExpire(key, choice, expires)
	} else if d.disk == nil {
		d.preferred.Delete(key)
	} else {
		// Avoid reloading a failed choice while its asynchronous delete is pending.
		d.preferred.SetWithExpire(key, "", expires)
	}
	if d.disk != nil {
		d.restored.Set(key, true)
		var index byte
		for i, proxy := range d.proxies {
			if proxy.Name() == choice {
				index = byte(i + 1)
				break
			}
		}
		enqueueDestinationHistory(destinationHistoryUpdate{key: d.disk.key(key), choice: index, expires: now.Add(destinationDiskTTL)})
	}
}
