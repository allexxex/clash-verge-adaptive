package outboundgroup

import (
	"net/netip"
	"strconv"
	"strings"

	"github.com/metacubex/mihomo/component/mmdb"
	"github.com/metacubex/mihomo/component/resolver"
	C "github.com/metacubex/mihomo/constant"

	"github.com/oschwald/maxminddb-golang"
)

type destinationRegion int

const (
	destinationUnknown destinationRegion = iota
	destinationMainland
	destinationOverseas
)

type destinationLocality struct {
	countryPath string
	asnPath     string
	cdnSuffixes []string
	cdnASNs     map[uint32]struct{}
}

func newDestinationLocality(suffixes []string, asns []uint32) *destinationLocality {
	l := &destinationLocality{
		countryPath: C.Path.MMDB(),
		asnPath:     C.Path.ASN(),
		cdnASNs:     make(map[uint32]struct{}, len(asns)),
	}
	for _, suffix := range suffixes {
		suffix = strings.Trim(strings.ToLower(strings.TrimSpace(suffix)), ".")
		if suffix != "" {
			l.cdnSuffixes = append(l.cdnSuffixes, suffix)
		}
	}
	for _, asn := range asns {
		l.cdnASNs[asn] = struct{}{}
	}
	return l
}

func (l *destinationLocality) classify(metadata *C.Metadata) destinationRegion {
	var addresses []netip.Addr
	var aliases []string
	if cache, ok := resolver.DefaultResolver.(interface {
		CachedDestinationAnswers(string) ([]netip.Addr, []string)
	}); ok {
		addresses, aliases = cache.CachedDestinationAnswers(metadata.Host)
	}
	if ip := metadata.DstIP; ip.IsValid() && !resolver.IsFakeIP(ip) {
		addresses = append(addresses, ip.Unmap())
	}
	if len(addresses) == 0 || len(addresses) > 32 {
		return destinationUnknown
	}
	country, err := mmdb.OpenIPFile(l.countryPath)
	if err != nil {
		return destinationUnknown
	}
	defer country.Close()

	var asn mmdb.ASNReader
	if reader, err := maxminddb.Open(l.asnPath); err == nil {
		asn.Reader = reader
		defer asn.Close()
	}
	return l.evaluate(metadata.Host, addresses, aliases, func(ip netip.Addr) ([]string, uint32) {
		var number uint64
		if asn.Reader != nil {
			switch asn.Metadata.DatabaseType {
			case "GeoLite2-ASN", "DBIP-ASN-Lite (compat=GeoLite2-ASN)", "ipinfo generic_asn_free.mmdb":
				value, _ := asn.LookupASN(ip.AsSlice())
				number, _ = strconv.ParseUint(value, 10, 32)
			}
		}
		return country.LookupCode(ip.AsSlice()), uint32(number)
	})
}

func (l *destinationLocality) evaluate(host string, addresses []netip.Addr, aliases []string, lookup func(netip.Addr) ([]string, uint32)) destinationRegion {
	if l.isCDN(host) {
		return destinationUnknown
	}
	for _, alias := range aliases {
		if l.isCDN(alias) {
			return destinationUnknown
		}
	}
	result := destinationUnknown
	var network uint32
	for _, ip := range addresses {
		if !ip.IsGlobalUnicast() || ip.IsPrivate() || resolver.IsFakeIP(ip) {
			return destinationUnknown
		}
		codes, asn := lookup(ip)
		if _, cdn := l.cdnASNs[asn]; cdn || (len(l.cdnASNs) != 0 && asn == 0) {
			return destinationUnknown
		}
		if asn != 0 {
			if network != 0 && network != asn {
				return destinationUnknown
			}
			network = asn
		}
		known := false
		for _, code := range codes {
			if len(code) != 2 || strings.EqualFold(code, "ZZ") {
				continue
			}
			region := destinationOverseas
			if strings.EqualFold(code, "CN") {
				region = destinationMainland
			}
			if result != destinationUnknown && result != region {
				return destinationUnknown
			}
			result, known = region, true
		}
		if !known {
			return destinationUnknown
		}
	}
	return result
}

func (l *destinationLocality) isCDN(host string) bool {
	host = strings.TrimSuffix(strings.ToLower(host), ".")
	for _, suffix := range l.cdnSuffixes {
		if host == suffix || strings.HasSuffix(host, "."+suffix) {
			return true
		}
	}
	return false
}
