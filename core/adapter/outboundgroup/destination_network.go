package outboundgroup

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net"
	"sort"
	"sync"
	"time"
)

const (
	destinationNetworkRefresh = 2 * time.Second
	destinationNetworkWait    = 35 * time.Millisecond
)

type destinationNetworkRoute struct {
	Interface string
	Adapter   string
	Gateway   string
	Neighbor  string
	Metric    string
}

type destinationNetworkCache struct {
	sync.Mutex
	value   string
	expires time.Time
	pending chan struct{}
}

var destinationNetworks destinationNetworkCache

// Share one OS query across concurrent dials. A brief wait allows even the
// first connection after an idle interval to use the disk cache. A slow or
// failed query must never fall back to the previous network's identity.
func (c *destinationNetworkCache) scope(now time.Time, read func() (string, bool), wait time.Duration) (string, bool) {
	c.Lock()
	if now.Before(c.expires) {
		value := c.value
		c.Unlock()
		return value, value != ""
	}
	ready := c.pending
	if ready == nil {
		ready = make(chan struct{})
		c.pending = ready
		go func() {
			value, ok := read()
			c.Lock()
			defer c.Unlock()
			c.value = ""
			if ok {
				c.value = value
			}
			c.expires = time.Now().Add(destinationNetworkRefresh)
			c.pending = nil
			close(ready)
		}()
	}
	c.Unlock()
	if wait <= 0 {
		return "", false
	}
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-ready:
		c.Lock()
		defer c.Unlock()
		if time.Now().Before(c.expires) {
			return c.value, c.value != ""
		}
	case <-timer.C:
	}
	return "", false
}

func destinationNetworkScope() (string, bool) {
	return destinationNetworks.scope(time.Now(), readDestinationNetwork, destinationNetworkWait)
}

func destinationNetworkDigest(routes []destinationNetworkRoute) (string, bool) {
	if len(routes) == 0 {
		return "", false
	}
	values := make([]string, 0, len(routes))
	for _, route := range routes {
		adapter, e1 := net.ParseMAC(route.Adapter)
		neighbor, e2 := net.ParseMAC(route.Neighbor)
		gateway := net.ParseIP(route.Gateway)
		if route.Interface == "" || e1 != nil || e2 != nil || gateway.To4() == nil ||
			!gateway.IsGlobalUnicast() && !gateway.IsLinkLocalUnicast() ||
			!destinationUnicastMAC(adapter) || !destinationUnicastMAC(neighbor) {
			return "", false
		}
		encoded, _ := json.Marshal([]string{route.Interface, adapter.String(), gateway.String(), neighbor.String(), route.Metric})
		values = append(values, string(encoded))
	}
	sort.Strings(values)
	encoded, _ := json.Marshal(values)
	digest := sha256.Sum256(encoded)
	return hex.EncodeToString(digest[:]), true
}

func destinationUnicastMAC(mac net.HardwareAddr) bool {
	if len(mac) != 6 || mac[0]&1 != 0 {
		return false
	}
	for _, b := range mac {
		if b != 0 {
			return true
		}
	}
	return false
}
