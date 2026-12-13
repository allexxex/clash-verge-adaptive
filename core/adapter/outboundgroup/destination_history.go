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
	key       [32]byte
	choice    byte
	checkedAt time.Time
	barrier   chan error
}

var (
	destinationHistoryMigration sync.Once
	destinationHistoryOnce      sync.Once
	destinationHistoryQueue     chan destinationHistoryUpdate
	destinationHistoryReady     atomic.Bool
	destinationWrites           = historyWrites{pending: make(map[[32]byte]destinationHistoryUpdate)}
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

// Coalesce queued updates per digest. A slow disk must not hold the dial
// lock or make an evicted preference reload a superseded value.
type historyWrites struct {
	sync.Mutex
	pending  map[[32]byte]destinationHistoryUpdate
	active   destinationHistoryUpdate
	overflow bool
}

func (w *historyWrites) enqueue(queue chan destinationHistoryUpdate, update destinationHistoryUpdate) {
	w.Lock()
	defer w.Unlock()
	if _, queued := w.pending[update.key]; !queued {
		select {
		case queue <- update:
		default:
			w.overflow = true
			return
		}
	}
	w.pending[update.key] = update
}

func (w *historyWrites) lookup(key [32]byte) (destinationHistoryUpdate, bool) {
	w.Lock()
	defer w.Unlock()
	if u, ok := w.pending[key]; ok {
		return u, true
	}
	return w.active, w.active.choice != 0 && w.active.key == key
}

func (w *historyWrites) write(queue chan destinationHistoryUpdate) {
	cache := cachefile.Cache()
	var pending error
	for event := range queue {
		w.Lock()
		if event.barrier != nil {
			if w.overflow {
				pending = errors.New("destination cache write backlog exceeded")
			}
			w.overflow = false
			w.Unlock()
			event.barrier <- pending
			pending = nil
			continue
		}
		update := w.pending[event.key]
		delete(w.pending, event.key)
		w.active = update
		w.Unlock()
		if cache.DB == nil {
			pending = errors.New("destination cache unavailable")
		} else if err := cache.StoreDestinationChoice(update.key, update.choice, update.checkedAt); err != nil {
			pending = err
		}
		w.Lock()
		w.active = destinationHistoryUpdate{}
		w.Unlock()
	}
}

func enqueueDestinationHistory(update destinationHistoryUpdate) {
	destinationHistoryOnce.Do(func() {
		destinationHistoryQueue = make(chan destinationHistoryUpdate, 8192)
		go destinationWrites.write(destinationHistoryQueue)
		destinationHistoryReady.Store(true)
	})
	destinationWrites.enqueue(destinationHistoryQueue, update)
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

type destinationPreference struct {
	choice    string
	checkedAt time.Time
}

// RC.2 and RC.3-local.1 have no proof marker. Preserve their selected-node
// choices, but only trust DIRECT in the verified namespace. Legacy rows stay
// untouched for rollback. Fresh choices supersede both kinds of legacy rows.
func (d *destinationFallback) storageKey(key destinationKey) [32]byte {
	legacy := d.disk.key(key)
	if d.node == nil {
		return legacy
	}
	return sha256.Sum256(append([]byte("verified-forwarding-v1:"), legacy[:]...))
}

// The second result identifies a preference loaded from disk by this dial.
func (d *destinationFallback) preference(key destinationKey) (destinationPreference, bool) {
	if current, ok := d.preferred.Get(key); ok || d.disk == nil {
		return current, false
	}
	d.update.Lock()
	defer d.update.Unlock()
	if current, ok := d.preferred.Get(key); ok {
		return current, false
	}
	cache := cachefile.Cache()
	now := d.now()
	destinationHistoryMigration.Do(func() {
		// Reads can still use valid legacy records if migration is unavailable.
		go func() { _ = cache.MigrateDestinationChoices(now) }()
	})
	digest := d.storageKey(key)
	pending, queued := destinationWrites.lookup(digest)
	choice, checkedAt := pending.choice, pending.checkedAt
	if !queued {
		choice, checkedAt = cache.DestinationChoice(digest, now)
	}
	if choice == 0 && d.node != nil {
		choice, checkedAt = cache.DestinationChoice(d.disk.key(key), now)
		if choice != 0 && d.proxies[choice-1].Type() == C.Direct {
			choice = 0
		}
	}
	if choice == 0 {
		return destinationPreference{}, false
	}
	current := destinationPreference{choice: d.proxies[choice-1].Name(), checkedAt: checkedAt}
	d.preferred.Set(key, current)
	return current, true
}

// Commit only a completed comparison. A failed attempt cannot erase a
// preference or move its retest deadline. Concurrent stale decisions lose.
func (d *destinationFallback) remember(key destinationKey, previous destinationPreference, winner C.Proxy, epoch uint64) bool {
	d.update.Lock()
	defer d.update.Unlock()
	if d.node != nil && (d.epoch != epoch || d.scope != key.network) {
		return false
	}
	current, _ := d.preferred.Get(key)
	if current != previous {
		return false
	}
	next := destinationPreference{choice: winner.Name(), checkedAt: d.now()}
	d.preferred.Set(key, next)
	if d.disk != nil {
		index := byte(1)
		if d.proxies[1].Name() == next.choice {
			index = 2
		}
		enqueueDestinationHistory(destinationHistoryUpdate{key: d.storageKey(key), choice: index, checkedAt: next.checkedAt})
	}
	return true
}
