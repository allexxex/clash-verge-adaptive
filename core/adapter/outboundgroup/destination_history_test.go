package outboundgroup

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"testing"
	"time"

	"github.com/metacubex/mihomo/component/profile/cachefile"
	C "github.com/metacubex/mihomo/constant"
)

func TestDestinationHistoryRestart(t *testing.T) {
	const phaseEnv = "MIHOMO_DESTINATION_TEST_PHASE"
	const cacheEnv = "MIHOMO_DESTINATION_TEST_CACHE"
	phase := os.Getenv(phaseEnv)
	if phase == "" {
		root := t.TempDir()
		for _, childPhase := range []string{"learn", "restart"} {
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestDestinationHistoryRestart$")
			cmd.Env = append(os.Environ(), phaseEnv+"="+childPhase, cacheEnv+"="+root)
			output, err := cmd.CombinedOutput()
			cancel()
			if err != nil {
				t.Fatalf("%s process: %v\n%s", childPhase, err, output)
			}
		}
		return
	}

	C.SetHomeDir(os.Getenv(cacheEnv))
	cache := cachefile.Cache()
	if cache.DB == nil {
		t.Fatal("test cache did not open")
	}
	defer cache.Close()

	a := &destinationTestProxy{name: "a"}
	b := &destinationTestProxy{name: "b"}
	a.dial = func(context.Context, *C.Metadata) (C.Conn, error) {
		return nil, errors.New("test candidate unavailable")
	}
	b.dial = func(context.Context, *C.Metadata) (C.Conn, error) {
		return destinationTestConn(b), nil
	}
	f := destinationTestGroup(t, a, b, true)
	f.destination.disk = newDestinationHistory(f.Name(), "home", f.destination.proxies)
	metadata := &C.Metadata{Host: "example.test", DstPort: 443}
	conn := f.DialDestination(context.Background(), metadata)
	if conn == nil {
		t.Fatal("no destination connection")
	}
	_ = conn.Close()

	key := destinationKey{host: metadata.Host, port: metadata.DstPort}
	if phase == "learn" {
		digest := f.destination.disk.key(key)
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			if choice, _ := cache.DestinationChoice(digest, time.Now()); choice == 2 {
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatal("best candidate was not persisted")
	}
	if a.calls.Load() != 0 || b.calls.Load() != 1 {
		t.Fatalf("restarted selector dialed A %d times and B %d times", a.calls.Load(), b.calls.Load())
	}

	office := destinationTestGroup(t, a, b, true)
	office.destination.disk = newDestinationHistory(office.Name(), "office", office.destination.proxies)
	if choice := office.destination.preference(key); choice != "" {
		t.Fatalf("a different network reused candidate %q", choice)
	}
}
