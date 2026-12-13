package outboundgroup

import (
	"errors"
	"net"
	"strings"
	"testing"
)

func TestDestinationNetworkLinuxGatewayNeighbors(t *testing.T) {
	route := "Iface Destination Gateway Flags RefCnt Use Metric Mask\neth0 00000000 0101A8C0 0003 0 0 100 00000000\n"
	neighbors := "IP address HW type Flags HW address Mask Device\n192.168.1.1 0x1 0x2 02:10:20:30:40:50 * eth0\n"
	lookup := func(name string) (*net.Interface, error) {
		if name != "eth0" {
			return nil, errors.New("unexpected interface")
		}
		return &net.Interface{Name: name, Flags: net.FlagUp, HardwareAddr: net.HardwareAddr{2, 18, 52, 86, 120, 144}}, nil
	}
	first, ok := destinationLinuxNetwork(route, neighbors, lookup)
	if !ok {
		t.Fatal("valid route not found")
	}
	changed := strings.Replace(route, " 100 ", " 200 ", 1)
	if next, ok := destinationLinuxNetwork(changed, neighbors, lookup); !ok || next == first {
		t.Fatal("changed route metric did not invalidate the scope")
	}
	if _, ok := destinationLinuxNetwork(route, "", lookup); ok {
		t.Fatal("accepted gateway without neighbor")
	}
	if _, ok := destinationLinuxNetwork("", neighbors, lookup); ok {
		t.Fatal("accepted missing default route")
	}
}
