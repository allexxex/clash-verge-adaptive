package tunnel

import (
	"runtime"
	"testing"
	"time"

	C "github.com/metacubex/mihomo/constant"
)

func TestDestinationTCPInitialProviderLoad(t *testing.T) {
	defer status.Store(Status())
	status.Store(Inner)
	gate := tcpStartup{ready: make(chan struct{}), pending: make(chan struct{}, 1)}
	if !isHandle(C.INNER) || isHandle(C.HTTP) || gate.wait(C.INNER, time.Second) {
		t.Fatal("only provider traffic should run during initialization")
	}
	if gate.wait(C.HTTP, 0) || len(gate.pending) != 0 {
		t.Fatal("a timed out connection must be rejected and free its slot")
	}

	first := make(chan bool, 1)
	go func() { first <- gate.wait(C.HTTP, 5*time.Second) }()
	deadline := time.Now().Add(2 * time.Second)
	for len(gate.pending) == 0 {
		if time.Now().After(deadline) {
			t.Fatal("first connection did not wait for providers")
		}
		runtime.Gosched()
	}
	if gate.wait(C.SOCKS5, 0) {
		t.Fatal("the startup queue must be bounded")
	}
	status.Store(Running)
	gate.open()
	if !<-first || len(gate.pending) != 0 {
		t.Fatal("the waiting connection was lost after provider load")
	}
	status.Store(Suspend)
	if gate.wait(C.HTTPS, time.Second) {
		t.Fatal("startup must not bypass a later suspension")
	}
	gate.open()
}
