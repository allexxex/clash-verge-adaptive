package outboundgroup

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/metacubex/mihomo/common/atomic"
	"github.com/metacubex/mihomo/common/callback"
	N "github.com/metacubex/mihomo/common/net"
	"github.com/metacubex/mihomo/common/utils"
	C "github.com/metacubex/mihomo/constant"
	P "github.com/metacubex/mihomo/constant/provider"
)

type FallbackOption struct {
	DestinationAware       bool     `group:"destination-aware,omitempty"`
	DestinationTLSProbe    bool     `group:"destination-tls-probe,omitempty"`
	DestinationNetwork     string   `group:"destination-network,omitempty"`
	DestinationNetworkAuto bool     `group:"destination-network-auto,omitempty"`
	DestinationLocality    bool     `group:"destination-locality,omitempty"`
	DestinationCDNSuffixes []string `group:"destination-cdn-suffixes,omitempty"`
	DestinationCDNASNs     []uint32 `group:"destination-cdn-asns,omitempty"`
}

type Fallback struct {
	*GroupBase
	disableUDP     bool
	testUrl        string
	selected       atomic.TypedValue[string]
	expectedStatus string
	destination    *destinationFallback
}

func (f *Fallback) Now() string {
	proxy := f.findAliveProxy(false)
	return proxy.Name()
}

// DialContext implements C.ProxyAdapter
func (f *Fallback) DialContext(ctx context.Context, metadata *C.Metadata) (C.Conn, error) {
	proxy := f.findAliveProxy(true)
	c, err := proxy.DialContext(ctx, metadata)
	if err == nil && f.destination != nil && f.destination.tlsProbe && supportsDestinationProbe(proxy.Type()) {
		if err = prepareDestinationStream(ctx, c); err != nil {
			_ = c.Close()
			return nil, err
		}
	}
	if err == nil {
		c.AppendToChains(f)
	} else {
		f.onDialFailed(proxy.Type(), err, f.healthCheck)
	}

	if N.NeedHandshake(c) {
		c = callback.NewFirstWriteCallBackConn(c, func(err error) {
			if err == nil {
				f.onDialSuccess()
			} else {
				f.onDialFailed(proxy.Type(), err, f.healthCheck)
			}
		})
	}

	return c, err
}

// ListenPacketContext implements C.ProxyAdapter
func (f *Fallback) ListenPacketContext(ctx context.Context, metadata *C.Metadata) (C.PacketConn, error) {
	proxy := f.findAliveProxy(true)
	pc, err := proxy.ListenPacketContext(ctx, metadata)
	if err == nil {
		pc.AppendToChains(f)
	}

	return pc, err
}

// SupportUDP implements C.ProxyAdapter
func (f *Fallback) SupportUDP() bool {
	if f.disableUDP {
		return false
	}

	proxy := f.findAliveProxy(false)
	return proxy.SupportUDP()
}

// IsL3Protocol implements C.ProxyAdapter
func (f *Fallback) IsL3Protocol(metadata *C.Metadata) bool {
	return f.findAliveProxy(false).IsL3Protocol(metadata)
}

// MarshalJSON implements C.ProxyAdapter
func (f *Fallback) MarshalJSON() ([]byte, error) {
	all := []string{}
	for _, proxy := range f.GetProxies(false) {
		all = append(all, proxy.Name())
	}
	return json.Marshal(map[string]any{
		"type":           f.Type().String(),
		"now":            f.Now(),
		"all":            all,
		"testUrl":        f.testUrl,
		"expectedStatus": f.expectedStatus,
		"fixed":          f.selected.Load(),
		"hidden":         f.Hidden(),
		"icon":           f.Icon(),
		"emptyFallback":  f.EmptyFallback().Name(),
	})
}

// Unwrap implements C.ProxyAdapter
func (f *Fallback) Unwrap(metadata *C.Metadata, touch bool) C.Proxy {
	proxy := f.findAliveProxy(touch)
	return proxy
}

func (f *Fallback) findAliveProxy(touch bool) C.Proxy {
	proxies := f.GetProxies(touch)
	selected := f.selected.Load()
	if f.destination != nil && f.destination.tlsProbe {
		// Health checks do not authorize DIRECT for a failed or ineligible probe.
		if selected == proxies[1].Name() {
			return proxies[1]
		}
		return proxies[0]
	}
	for _, proxy := range proxies {
		if selected == "" {
			if proxy.AliveForTestUrl(f.testUrl) {
				return proxy
			}
		} else {
			if proxy.Name() == selected {
				if proxy.AliveForTestUrl(f.testUrl) {
					return proxy
				} else {
					f.selected.CompareAndSwap(selected, "")
					selected = ""
				}
			}
		}
	}

	return proxies[0]
}

func (f *Fallback) Set(name string) error {
	var p C.Proxy
	for _, proxy := range f.GetProxies(false) {
		if proxy.Name() == name {
			p = proxy
			break
		}
	}

	if p == nil {
		return errors.New("proxy not exist")
	}

	f.selected.Store(name)
	if f.testUrl != "" && !p.AliveForTestUrl(f.testUrl) {
		ctx, cancel := context.WithTimeout(context.Background(), time.Millisecond*time.Duration(5000))
		defer cancel()
		expectedStatus, _ := utils.NewUnsignedRanges[uint16](f.expectedStatus)
		_, _ = p.URLTest(ctx, f.testUrl, expectedStatus)
	}

	return nil
}

func (f *Fallback) ForceSet(name string) {
	f.selected.Store(name)
}

func (f *Fallback) Providers() []P.ProxyProvider {
	return f.providers
}

func (f *Fallback) Proxies() []C.Proxy {
	return f.GetProxies(false)
}

func NewFallback(option GroupCommonOption, fallbackOption FallbackOption, emptyFallback C.Proxy, providers []P.ProxyProvider) (*Fallback, error) {
	if fallbackOption.DestinationTLSProbe {
		if !fallbackOption.DestinationAware || option.Filter != "" || option.ExcludeFilter != "" || option.ExcludeType != "" {
			return nil, errors.New("destination-tls-probe requires destination-aware without filters")
		}
		if len(providers) != 1 || providers[0].VehicleType() != P.Compatible {
			return nil, errors.New("destination-tls-probe requires explicit static outbounds")
		}
	}
	f := &Fallback{
		GroupBase: NewGroupBase(GroupBaseOption{
			Name:           option.Name,
			Type:           C.Fallback,
			Hidden:         option.Hidden,
			Icon:           option.Icon,
			Filter:         option.Filter,
			ExcludeFilter:  option.ExcludeFilter,
			ExcludeType:    option.ExcludeType,
			TestTimeout:    option.TestTimeout,
			MaxFailedTimes: option.MaxFailedTimes,
			EmptyFallback:  emptyFallback,
			Providers:      providers,
		}),
		disableUDP:     option.DisableUDP,
		testUrl:        option.URL,
		expectedStatus: option.ExpectedStatus,
	}
	if fallbackOption.DestinationAware {
		proxies := f.GetProxies(false)
		if destinationCandidates(proxies, fallbackOption.DestinationTLSProbe) {
			f.destination = newDestinationFallback([2]C.Proxy{proxies[0], proxies[1]})
			f.destination.tlsProbe = fallbackOption.DestinationTLSProbe
			if fallbackOption.DestinationNetwork != "" || fallbackOption.DestinationNetworkAuto {
				network := fallbackOption.DestinationNetwork
				if f.destination.tlsProbe {
					network = "tls-probe-v1:" + network
				}
				f.destination.disk = newDestinationHistory(option.Name, network, f.destination.proxies)
				if fallbackOption.DestinationNetworkAuto {
					f.destination.network = destinationNetworkScope
					// Start the initial observation before accepting client traffic.
					destinationNetworks.scope(time.Now(), readDestinationNetwork, 0)
				}
			}
			if fallbackOption.DestinationLocality && (proxies[0].Type() == C.Direct) != (proxies[1].Type() == C.Direct) {
				f.destination.locality = newDestinationLocality(fallbackOption.DestinationCDNSuffixes, fallbackOption.DestinationCDNASNs)
			}
		} else if fallbackOption.DestinationTLSProbe {
			return nil, errors.New("destination-tls-probe requires Hysteria2, VLESS or VMess followed by DIRECT")
		}
	}
	return f, nil
}
