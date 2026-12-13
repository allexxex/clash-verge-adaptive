package outboundgroup

import (
	"net/netip"
	"testing"

	C "github.com/metacubex/mihomo/constant"
)

func TestDestinationLocalityEvidence(t *testing.T) {
	mainland := netip.MustParseAddr("192.0.2.1")
	overseas := netip.MustParseAddr("198.51.100.1")
	cdn := netip.MustParseAddr("203.0.113.1")
	lookup := func(ip netip.Addr) ([]string, uint32) {
		switch ip {
		case mainland:
			return []string{"CN"}, 64512
		case overseas:
			return []string{"JP"}, 64513
		case cdn:
			return []string{"CN"}, 64514
		default:
			return nil, 0
		}
	}
	l := &destinationLocality{
		cdnSuffixes: []string{"cdn.example"},
		cdnASNs:     map[uint32]struct{}{64514: {}},
	}
	cases := []struct {
		name      string
		addresses []netip.Addr
		aliases   []string
		want      destinationRegion
	}{
		{name: "mainland", addresses: []netip.Addr{mainland}, want: destinationMainland},
		{name: "overseas", addresses: []netip.Addr{overseas}, want: destinationOverseas},
		{name: "mixed", addresses: []netip.Addr{mainland, overseas}, want: destinationUnknown},
		{name: "CDN ASN", addresses: []netip.Addr{cdn}, want: destinationUnknown},
		{name: "CDN alias", addresses: []netip.Addr{mainland}, aliases: []string{"edge.CDN.example."}, want: destinationUnknown},
		{name: "suffix boundary", addresses: []netip.Addr{mainland}, aliases: []string{"notcdn.example."}, want: destinationMainland},
		{name: "private", addresses: []netip.Addr{netip.MustParseAddr("10.0.0.1")}, want: destinationUnknown},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := l.evaluate("site.example", tc.addresses, tc.aliases, lookup); got != tc.want {
				t.Fatalf("region = %d, want %d", got, tc.want)
			}
		})
	}
}

func TestDestinationLocalityMissingDatabase(t *testing.T) {
	l := &destinationLocality{countryPath: t.TempDir()}
	m := &C.Metadata{Host: "site.example", DstIP: netip.MustParseAddr("192.0.2.1")}
	if got := l.classify(m); got != destinationUnknown {
		t.Fatalf("missing database produced region %d", got)
	}
}
