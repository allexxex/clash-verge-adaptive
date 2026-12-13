package dns

import (
	"net/netip"
	"testing"
	"time"

	D "github.com/miekg/dns"
)

func TestDestinationAnswersUseOnlyFreshRelevantRecords(t *testing.T) {
	resolver := &Resolver{cache: Config{}.newCache()}
	message := new(D.Msg).SetQuestion("site.example.", D.TypeA)
	for _, line := range []string{
		"unrelated.example. 60 IN A 192.0.2.20",
		"edge.cdn.example. 60 IN A 192.0.2.10",
		"site.example. 60 IN CNAME edge.cdn.example.",
	} {
		rr, err := D.NewRR(line)
		if err != nil {
			t.Fatal(err)
		}
		message.Answer = append(message.Answer, rr)
	}
	key := message.Question[0].String()
	resolver.cache.SetWithExpire(key, message, time.Now().Add(time.Minute))
	ips, aliases := resolver.CachedDestinationAnswers("site.example")
	if len(ips) != 1 || ips[0] != netip.MustParseAddr("192.0.2.10") || len(aliases) != 1 || aliases[0] != "edge.cdn.example." {
		t.Fatalf("cached addresses = %v, aliases = %v", ips, aliases)
	}
	resolver.cache.SetWithExpire(key, message, time.Now().Add(-time.Minute))
	ips, aliases = resolver.CachedDestinationAnswers("site.example")
	if len(ips) != 0 || len(aliases) != 0 {
		t.Fatalf("expired addresses = %v, aliases = %v", ips, aliases)
	}
}
