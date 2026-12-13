package outboundgroup

import (
	"net"
	"net/netip"
	"os"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
)

func TestDestinationWindowsTableLayout(t *testing.T) {
	route := destinationWindowsRoute{}
	neighbor := destinationWindowsNeighbor{}
	for _, test := range []struct {
		name string
		got  uintptr
		want uintptr
	}{
		{"route size", unsafe.Sizeof(route), 104},
		{"route prefix", unsafe.Offsetof(route.Destination), 12},
		{"route next hop", unsafe.Offsetof(route.NextHop), 44},
		{"route metric", unsafe.Offsetof(route.Metric), 84},
		{"route table rows", unsafe.Offsetof(destinationWindowsRouteTable{}.Rows), 8},
		{"neighbor size", unsafe.Sizeof(neighbor), 88},
		{"neighbor LUID", unsafe.Offsetof(neighbor.InterfaceLUID), 32},
		{"neighbor MAC", unsafe.Offsetof(neighbor.PhysicalAddress), 40},
		{"neighbor state", unsafe.Offsetof(neighbor.State), 76},
		{"neighbor flags", unsafe.Offsetof(neighbor.Flags), 80},
		{"neighbor table rows", unsafe.Offsetof(destinationWindowsNeighborTable{}.Rows), 8},
	} {
		if test.got != test.want {
			t.Errorf("%s = %d, want native offset/size %d", test.name, test.got, test.want)
		}
	}
}

func destinationWindowsTestAddress(address string) windows.RawSockaddrInet6 {
	var raw windows.RawSockaddrInet6
	ipv4 := (*windows.RawSockaddrInet4)(unsafe.Pointer(&raw))
	ipv4.Family = windows.AF_INET
	ipv4.Addr = netip.MustParseAddr(address).As4()
	return raw
}

func TestDestinationWindowsNetworkTables(t *testing.T) {
	route := destinationWindowsRoute{
		InterfaceLUID: 42,
		Destination:   destinationWindowsPrefix{Address: destinationWindowsTestAddress("0.0.0.0")},
		NextHop:       destinationWindowsTestAddress("192.168.1.1"),
		Metric:        10,
	}
	neighbor := destinationWindowsNeighbor{
		Address:               route.NextHop,
		InterfaceLUID:         42,
		PhysicalAddress:       [32]byte{2, 1, 2, 3, 4, 5},
		PhysicalAddressLength: 6,
		State:                 5,
	}
	adapter := destinationWindowsAdapter{
		identity: "{adapter-guid}",
		mac:      net.HardwareAddr{2, 6, 7, 8, 9, 10},
		metric:   25,
		active:   true,
	}
	read := func(r destinationWindowsRoute, n destinationWindowsNeighbor, a destinationWindowsAdapter) (string, bool) {
		return destinationWindowsNetwork([]destinationWindowsRoute{r}, []destinationWindowsNeighbor{n}, map[uint64]destinationWindowsAdapter{42: a})
	}
	first, ok := read(route, neighbor, adapter)
	if !ok || len(first) != 64 {
		t.Fatal("complete native table snapshot rejected")
	}
	t.Run("route metric separates scopes", func(t *testing.T) {
		changed := route
		changed.Metric++
		if got, ok := read(changed, neighbor, adapter); !ok || got == first {
			t.Fatal("route metric change reused the same scope")
		}
	})
	t.Run("interface metric separates scopes", func(t *testing.T) {
		changed := adapter
		changed.metric++
		if got, ok := read(route, neighbor, changed); !ok || got == first {
			t.Fatal("interface metric change reused the same scope")
		}
	})
	for _, state := range []uint32{0, 1, 7} {
		changed := neighbor
		changed.State = state
		if _, ok := read(route, changed, adapter); ok {
			t.Errorf("neighbor state %d accepted", state)
		}
	}
	for _, state := range []uint32{2, 3, 4, 5, 6} {
		changed := neighbor
		changed.State = state
		if got, ok := read(route, changed, adapter); !ok || got != first {
			t.Errorf("usable neighbor state %d changed identity", state)
		}
	}
	t.Run("neighbor belongs to another interface", func(t *testing.T) {
		changed := neighbor
		changed.InterfaceLUID++
		if _, ok := read(route, changed, adapter); ok {
			t.Fatal("borrowed another adapter's gateway MAC")
		}
	})
	t.Run("unreachable neighbor flag", func(t *testing.T) {
		changed := neighbor
		changed.Flags = 2
		if _, ok := read(route, changed, adapter); ok {
			t.Fatal("unreachable flag ignored")
		}
	})
	t.Run("missing neighbor", func(t *testing.T) {
		if _, ok := destinationWindowsNetwork([]destinationWindowsRoute{route}, nil, map[uint64]destinationWindowsAdapter{42: adapter}); ok {
			t.Fatal("missing gateway MAC accepted")
		}
	})
	t.Run("interface disappeared during snapshot", func(t *testing.T) {
		if _, ok := destinationWindowsNetwork([]destinationWindowsRoute{route}, []destinationWindowsNeighbor{neighbor}, nil); ok {
			t.Fatal("missing adapter accepted")
		}
	})
	t.Run("nondefault and inactive routes", func(t *testing.T) {
		changed := route
		changed.Destination.Length = 24
		if _, ok := read(changed, neighbor, adapter); ok {
			t.Fatal("nondefault route accepted")
		}
		inactive := adapter
		inactive.active = false
		if _, ok := read(route, neighbor, inactive); ok {
			t.Fatal("inactive adapter accepted")
		}
	})
}

func BenchmarkDestinationWindowsNetworkRead(b *testing.B) {
	if os.Getenv("MIHOMO_TEST_DESTINATION_NETWORK") != "1" {
		b.Skip("set MIHOMO_TEST_DESTINATION_NETWORK=1 to read the local network")
	}
	for i := 0; i < b.N; i++ {
		if _, ok := readDestinationNetwork(); !ok {
			b.Fatal("local network identity was unavailable")
		}
	}
}
