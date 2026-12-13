package dns

import (
	"net/netip"
	"time"

	D "github.com/miekg/dns"
)

// CachedDestinationAnswers reads fresh address and CNAME data without
// generating DNS traffic. Only records on the queried name's chain count.
func (r *Resolver) CachedDestinationAnswers(host string) (addresses []netip.Addr, aliases []string) {
	if r == nil || r.cache == nil {
		return nil, nil
	}
	name := D.Fqdn(host)
	now := time.Now()
	for _, kind := range []uint16{D.TypeA, D.TypeAAAA} {
		q := D.Question{Name: name, Qtype: kind, Qclass: D.ClassINET}
		msg, expires, ok := r.cache.GetWithExpire(q.String())
		if !ok || msg == nil || !expires.After(now) || msg.Rcode != D.RcodeSuccess {
			continue
		}
		current := D.CanonicalName(name)
		for depth := 0; depth < 8; depth++ {
			next := ""
			for _, rr := range msg.Answer {
				if rr.Header().Class != D.ClassINET || D.CanonicalName(rr.Header().Name) != current {
					continue
				}
				switch record := rr.(type) {
				case *D.CNAME:
					next = D.CanonicalName(record.Target)
				case *D.A:
					if ip, ok := netip.AddrFromSlice(record.A); ok {
						addresses = append(addresses, ip.Unmap())
					}
				case *D.AAAA:
					if ip, ok := netip.AddrFromSlice(record.AAAA); ok {
						addresses = append(addresses, ip.Unmap())
					}
				}
			}
			if next == "" || next == current {
				break
			}
			aliases = append(aliases, next)
			current = next
		}
	}
	return addresses, aliases
}
