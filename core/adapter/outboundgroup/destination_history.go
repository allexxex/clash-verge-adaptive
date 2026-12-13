package outboundgroup

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"sync"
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
}

var (
	destinationHistoryOnce  sync.Once
	destinationHistoryQueue chan destinationHistoryUpdate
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
			for update := range destinationHistoryQueue {
				_ = cache.StoreDestinationChoice(update.key, update.choice, update.expires, time.Now())
			}
		}()
	})
	select {
	case destinationHistoryQueue <- update:
	default:
	}
}

func (d *destinationFallback) preference(key destinationKey) string {
	if current, ok := d.preferred.Get(key); ok || d.disk == nil {
		return current
	}
	d.update.Lock()
	defer d.update.Unlock()
	if current, ok := d.preferred.Get(key); ok {
		return current
	}
	choice, expires := cachefile.Cache().DestinationChoice(d.disk.key(key), time.Now())
	if choice == 0 {
		return ""
	}
	current := d.proxies[choice-1].Name()
	d.preferred.SetWithExpire(key, current, expires)
	return current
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
		var index byte
		for i, proxy := range d.proxies {
			if proxy.Name() == choice {
				index = byte(i + 1)
				break
			}
		}
		enqueueDestinationHistory(destinationHistoryUpdate{key: d.disk.key(key), choice: index, expires: expires})
	}
}
