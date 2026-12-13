package outboundgroup

import (
	"net"
	"net/netip"
	"strconv"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	destinationIPHelper     = windows.NewLazySystemDLL("iphlpapi.dll")
	destinationGetRoutes    = destinationIPHelper.NewProc("GetIpForwardTable2")
	destinationGetNeighbors = destinationIPHelper.NewProc("GetIpNetTable2")
	destinationFreeTable    = destinationIPHelper.NewProc("FreeMibTable")
)

// These mirror MIB_IPFORWARD_ROW2 and MIB_IPNET_ROW2. SOCKADDR_INET is a
// 28-byte union; the native table's first row starts at an 8-byte boundary.
type destinationWindowsPrefix struct {
	Address windows.RawSockaddrInet6
	Length  uint8
}

type destinationWindowsRoute struct {
	InterfaceLUID     uint64
	InterfaceIndex    uint32
	Destination       destinationWindowsPrefix
	NextHop           windows.RawSockaddrInet6
	SitePrefixLength  uint8
	ValidLifetime     uint32
	PreferredLifetime uint32
	Metric            uint32
	Protocol          uint32
	Loopback          uint8
	Autoconfigure     uint8
	Publish           uint8
	Immortal          uint8
	Age               uint32
	Origin            uint32
}

type destinationWindowsRouteTable struct {
	Count uint32
	_     [4]byte
	Rows  [1]destinationWindowsRoute
}

type destinationWindowsNeighbor struct {
	Address               windows.RawSockaddrInet6
	InterfaceIndex        uint32
	InterfaceLUID         uint64
	PhysicalAddress       [windows.IF_MAX_PHYS_ADDRESS_LENGTH]byte
	PhysicalAddressLength uint32
	State                 uint32
	Flags                 uint8
	ReachabilityTime      uint32
}

type destinationWindowsNeighborTable struct {
	Count uint32
	_     [4]byte
	Rows  [1]destinationWindowsNeighbor
}

type destinationWindowsAdapter struct {
	identity string
	mac      net.HardwareAddr
	metric   uint32
	active   bool
}

func readDestinationNetwork() (string, bool) {
	for _, proc := range []*windows.LazyProc{destinationGetRoutes, destinationGetNeighbors, destinationFreeTable} {
		if proc.Find() != nil {
			return "", false
		}
	}
	var routes *destinationWindowsRouteTable
	if status, _, _ := destinationGetRoutes.Call(windows.AF_INET, uintptr(unsafe.Pointer(&routes))); status != 0 || routes == nil {
		return "", false
	}
	defer destinationFreeTable.Call(uintptr(unsafe.Pointer(routes)))
	var neighbors *destinationWindowsNeighborTable
	// GetIpNetTable2 only reads existing entries. Resolving a missing neighbor
	// would send traffic, so an absent gateway MAC must remain a cache miss.
	if status, _, _ := destinationGetNeighbors.Call(windows.AF_INET, uintptr(unsafe.Pointer(&neighbors))); status != 0 || neighbors == nil {
		return "", false
	}
	defer destinationFreeTable.Call(uintptr(unsafe.Pointer(neighbors)))
	adapters, ok := destinationWindowsAdapters()
	if !ok {
		return "", false
	}
	return destinationWindowsNetwork(unsafe.Slice(&routes.Rows[0], routes.Count), unsafe.Slice(&neighbors.Rows[0], neighbors.Count), adapters)
}

func destinationWindowsAdapters() (map[uint64]destinationWindowsAdapter, bool) {
	size := uint32(15000)
	for attempts := 0; attempts < 3; attempts++ {
		buffer := make([]byte, size)
		first := (*windows.IpAdapterAddresses)(unsafe.Pointer(&buffer[0]))
		const flags = windows.GAA_FLAG_SKIP_UNICAST | windows.GAA_FLAG_SKIP_ANYCAST |
			windows.GAA_FLAG_SKIP_MULTICAST | windows.GAA_FLAG_SKIP_DNS_SERVER | windows.GAA_FLAG_SKIP_FRIENDLY_NAME
		err := windows.GetAdaptersAddresses(windows.AF_INET, flags, 0, first, &size)
		if err == windows.ERROR_BUFFER_OVERFLOW && size > uint32(len(buffer)) {
			continue
		}
		if err != nil || size == 0 {
			return nil, false
		}
		adapters := make(map[uint64]destinationWindowsAdapter)
		for row := first; row != nil; row = row.Next {
			adapter := destinationWindowsAdapter{
				identity: windows.BytePtrToString(row.AdapterName),
				metric:   row.Ipv4Metric,
				active:   row.OperStatus == windows.IfOperStatusUp && row.IfType != windows.IF_TYPE_SOFTWARE_LOOPBACK,
			}
			if row.PhysicalAddressLength == 6 {
				adapter.mac = append(net.HardwareAddr(nil), row.PhysicalAddress[:6]...)
			}
			adapters[row.Luid] = adapter
		}
		return adapters, true
	}
	return nil, false
}

func destinationWindowsAddress(address windows.RawSockaddrInet6) netip.Addr {
	if address.Family != windows.AF_INET {
		return netip.Addr{}
	}
	return netip.AddrFrom4((*windows.RawSockaddrInet4)(unsafe.Pointer(&address)).Addr)
}

func destinationWindowsNetwork(routes []destinationWindowsRoute, neighbors []destinationWindowsNeighbor, adapters map[uint64]destinationWindowsAdapter) (string, bool) {
	type neighborKey struct {
		luid    uint64
		address netip.Addr
	}
	known := make(map[neighborKey]string)
	for _, row := range neighbors {
		address := destinationWindowsAddress(row.Address)
		// NL_NEIGHBOR_STATE: unreachable=0, incomplete=1, probe..permanent=2..6.
		if !address.IsValid() || row.State < 2 || row.State > 6 || row.Flags&2 != 0 || row.PhysicalAddressLength != 6 {
			continue
		}
		known[neighborKey{row.InterfaceLUID, address}] = net.HardwareAddr(row.PhysicalAddress[:6]).String()
	}
	var found []destinationNetworkRoute
	for _, row := range routes {
		destination := destinationWindowsAddress(row.Destination.Address)
		if !destination.IsValid() || !destination.IsUnspecified() || row.Destination.Length != 0 || row.Loopback != 0 {
			continue
		}
		adapter, ok := adapters[row.InterfaceLUID]
		if !ok {
			return "", false
		}
		if !adapter.active || len(adapter.mac) != 6 {
			continue
		}
		gateway := destinationWindowsAddress(row.NextHop)
		if !gateway.IsValid() || gateway.IsUnspecified() {
			continue
		}
		found = append(found, destinationNetworkRoute{
			Interface: adapter.identity,
			Adapter:   adapter.mac.String(),
			Gateway:   gateway.String(),
			Neighbor:  known[neighborKey{row.InterfaceLUID, gateway}],
			Metric:    strconv.FormatUint(uint64(row.Metric), 10) + ":" + strconv.FormatUint(uint64(adapter.metric), 10),
		})
	}
	return destinationNetworkDigest(found)
}
