package outboundgroup

import (
	"context"
	"crypto/sha256"
	"errors"
	"sync/atomic"
	"testing"

	C "github.com/metacubex/mihomo/constant"
)

func TestDestinationNetworkIsolationDuringDial(t *testing.T) {
	a := &destinationTestProxy{name: "a"}
	b := &destinationTestProxy{name: "b"}
	a.dial = func(context.Context, *C.Metadata) (C.Conn, error) { return nil, errors.New("unavailable") }
	started, release := make(chan struct{}, 1), make(chan struct{})
	b.dial = func(ctx context.Context, _ *C.Metadata) (C.Conn, error) {
		select {
		case started <- struct{}{}:
		default:
		}
		select {
		case <-release:
			return destinationTestConn(b), nil
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	var network atomic.Value
	network.Store("home")
	f := destinationTestGroup(t, a, b, true)
	f.destination.network = func() (string, bool) { n := network.Load().(string); return n, n != "" }
	metadata := &C.Metadata{Host: "network.test", DstPort: 443}
	done := make(chan string, 1)
	go func() {
		c, decision := f.DialDestinationWithDecision(context.Background(), metadata)
		if c != nil {
			_ = c.Close()
		}
		done <- decision
	}()
	<-started
	network.Store("office")
	close(release)
	if got := <-done; got != "race" {
		t.Fatal(got)
	}
	key := destinationKey{host: "network.test", port: 443, network: sha256.Sum256([]byte("home"))}
	if got, _ := f.destination.preference(key); got.choice != "b" {
		t.Fatal("old network lost its result", got)
	}
	key.network = sha256.Sum256([]byte("office"))
	if got, _ := f.destination.preference(key); got.choice != "" {
		t.Fatal("in-flight result leaked into new network", got)
	}
	c, decision := f.DialDestinationWithDecision(context.Background(), metadata)
	if c != nil {
		_ = c.Close()
	}
	if decision != "race" {
		t.Fatal("new network reused a previous preference", decision)
	}
	network.Store("home")
	c, decision = f.DialDestinationWithDecision(context.Background(), metadata)
	if c != nil {
		_ = c.Close()
	}
	if decision != "cache" {
		t.Fatal("return to known network did not reuse preference", decision)
	}
	network.Store("")
	// Unknown identities never use a common cache bucket.
	for i := 0; i < 2; i++ {
		c, decision = f.DialDestinationWithDecision(context.Background(), metadata)
		if c != nil {
			_ = c.Close()
		}
		if decision != "race" {
			t.Fatal("unknown identity reused a preference", decision)
		}
	}
}
