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
	conn, decision := f.DialDestinationWithDecision(context.Background(), metadata)
	if conn == nil {
		t.Fatal("no destination connection")
	}
	_ = conn.Close()

	key := destinationKey{host: metadata.Host, port: metadata.DstPort}
	if phase == "learn" {
		if err := SyncDestinationHistory(2 * time.Second); err != nil {
			t.Fatalf("sync learned preference: %v", err)
		}
		if choice, _ := cache.DestinationChoice(f.destination.disk.key(key), time.Now()); choice != 2 {
			t.Fatal("sync returned before the best candidate was persisted")
		}
		return
	}
	if decision != "disk-cache" {
		t.Fatalf("restart decision = %q, expected a restored choice", decision)
	}
	if a.calls.Load() != 0 || b.calls.Load() != 1 {
		t.Fatalf("restarted selector dialed A %d times and B %d times", a.calls.Load(), b.calls.Load())
	}
	now := time.Now()
	choice, expires := cache.DestinationChoice(f.destination.disk.key(key), now)
	if choice != 2 || !expires.After(now.Add(10*time.Minute)) || expires.After(now.Add(24*time.Hour)) {
		t.Fatalf("restart record choice = %d, remaining lifetime = %s", choice, expires.Sub(now))
	}
	f.destination.preferred.Delete(key)
	if choice, _ := f.destination.preference(key); choice != "" {
		t.Fatalf("an expired memory choice reloaded the old restart record: %q", choice)
	}

	office := destinationTestGroup(t, a, b, true)
	office.destination.disk = newDestinationHistory(office.Name(), "office", office.destination.proxies)
	if choice, _ := office.destination.preference(key); choice != "" {
		t.Fatalf("a different network reused candidate %q", choice)
	}
}
