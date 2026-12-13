package outboundgroup

import (
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestDestinationNetworkLive(t *testing.T) {
	if os.Getenv("MIHOMO_TEST_DESTINATION_NETWORK") != "1" {
		t.Skip("set MIHOMO_TEST_DESTINATION_NETWORK=1 to require an existing IPv4 gateway neighbor")
	}
	first, ok := readDestinationNetwork()
	if !ok || len(first) != 64 {
		t.Fatal("local network identity was unavailable")
	}
	second, ok := readDestinationNetwork()
	if !ok || first != second {
		t.Fatal("stable network did not produce a repeatable scope")
	}
}

func TestDestinationNetworkIdentity(t *testing.T) {
	home := []destinationNetworkRoute{{"ethernet", "02:12:34:56:78:90", "192.168.1.1", "02:10:20:30:40:50", "100"}}
	first, ok := destinationNetworkDigest(home)
	if !ok || len(first) != 64 {
		t.Fatal("complete identity rejected")
	}
	hotel := append([]destinationNetworkRoute{}, home...)
	hotel[0].Neighbor = "02:10:20:30:40:51"
	second, ok := destinationNetworkDigest(hotel)
	if !ok || first == second {
		t.Fatal("equal subnets with different gateways shared a scope")
	}
	if strings.Contains(first, "ethernet") || strings.Contains(first, "192.168") {
		t.Fatal("raw network identity exposed")
	}
	reprioritized := append([]destinationNetworkRoute{}, home...)
	reprioritized[0].Metric = "200"
	if changed, ok := destinationNetworkDigest(reprioritized); !ok || changed == first {
		t.Fatal("changed default route metric reused the old scope")
	}
	hotel[0].Neighbor = ""
	if _, ok := destinationNetworkDigest(hotel); ok {
		t.Fatal("missing neighbor identity was accepted")
	}
	hotel[0].Neighbor = "00:00:00:00:00:00"
	if _, ok := destinationNetworkDigest(hotel); ok {
		t.Fatal("incomplete neighbor identity was accepted")
	}
	hotel[0].Neighbor = "ff:ff:ff:ff:ff:ff"
	if _, ok := destinationNetworkDigest(hotel); ok {
		t.Fatal("multicast neighbor was accepted")
	}
	routes := append(home, destinationNetworkRoute{"wifi", "02:12:34:56:78:91", "10.0.0.1", "02:10:20:30:40:52", "200"})
	a, _ := destinationNetworkDigest(routes)
	routes[0], routes[1] = routes[1], routes[0]
	b, _ := destinationNetworkDigest(routes)
	if a != b {
		t.Fatal("OS enumeration order changed the identity")
	}
}

func TestDestinationNetworkRefreshDoesNotReuseStaleIdentity(t *testing.T) {
	c := &destinationNetworkCache{value: "old", expires: time.Now().Add(-time.Second)}
	entered, release := make(chan struct{}), make(chan struct{})
	read := func() (string, bool) { close(entered); <-release; return "", false }
	if got, ok := c.scope(time.Now(), read, time.Millisecond); ok || got != "" {
		t.Fatal("returned expired network")
	}
	<-entered
	var calls sync.WaitGroup
	for i := 0; i < 32; i++ {
		calls.Add(1)
		go func() {
			defer calls.Done()
			if _, ok := c.scope(time.Now(), read, 0); ok {
				t.Error("returned old scope while refreshing")
			}
		}()
	}
	calls.Wait()
	close(release)
	deadline := time.Now().Add(time.Second)
	for {
		c.Lock()
		done := c.pending == nil
		c.Unlock()
		if done {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("reader did not finish")
		}
		time.Sleep(time.Millisecond)
	}
	if got, ok := c.scope(time.Now(), func() (string, bool) { t.Error("repeated failed read without backoff"); return "", false }, 0); ok || got != "" {
		t.Fatal("failure kept the previous identity")
	}
	c.Lock()
	c.value = "new"
	c.expires = time.Now().Add(time.Second)
	c.Unlock()
	if got, ok := c.scope(time.Now(), read, 0); !ok || got != "new" {
		t.Fatal("fresh scope not returned")
	}
}

func TestDestinationNetworkFirstDialAfterIdle(t *testing.T) {
	c := &destinationNetworkCache{value: "home", expires: time.Now().Add(-time.Second)}
	next := func() (string, bool) { return "office", true }
	if got, ok := c.scope(time.Now(), next, time.Second); !ok || got != "office" {
		t.Fatal("first dial did not use newly observed network")
	}
	// Repeated dials within the window must not issue another OS query.
	if got, ok := c.scope(time.Now(), func() (string, bool) {
		t.Error("queried the OS for a warm cache hit")
		return "", false
	}, time.Second); !ok || got != "office" {
		t.Fatal("warm dial lost its fresh observation")
	}
}
