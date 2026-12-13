package outboundgroup

import (
	"encoding/hex"
	"net"
	"os"
	"strconv"
	"strings"
)

func readDestinationNetwork() (string, bool) {
	routes, err := os.ReadFile("/proc/net/route")
	if err != nil {
		return "", false
	}
	neighbors, err := os.ReadFile("/proc/net/arp")
	if err != nil {
		return "", false
	}
	return destinationLinuxNetwork(string(routes), string(neighbors), net.InterfaceByName)
}

func destinationLinuxNetwork(routes, neighbors string, lookup func(string) (*net.Interface, error)) (string, bool) {
	arp := map[string]string{}
	for _, line := range strings.Split(neighbors, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 6 {
			continue
		}
		flags, err := strconv.ParseUint(fields[2], 0, 32)
		if err == nil && flags&2 != 0 {
			arp[fields[5]+"|"+fields[0]] = fields[3]
		}
	}
	var found []destinationNetworkRoute
	for _, line := range strings.Split(routes, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 8 || fields[1] != "00000000" || fields[7] != "00000000" {
			continue
		}
		flags, err := strconv.ParseUint(fields[3], 16, 32)
		if err != nil || flags&3 != 3 {
			continue
		}
		iface, err := lookup(fields[0])
		if err != nil {
			return "", false
		}
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 || len(iface.HardwareAddr) == 0 {
			continue
		}
		raw, err := hex.DecodeString(fields[2])
		if err != nil || len(raw) != 4 {
			return "", false
		}
		gateway := net.IPv4(raw[3], raw[2], raw[1], raw[0]).String()
		metric, err := strconv.ParseUint(fields[6], 10, 32)
		if err != nil {
			return "", false
		}
		found = append(found, destinationNetworkRoute{fields[0], iface.HardwareAddr.String(), gateway, arp[fields[0]+"|"+gateway], strconv.FormatUint(metric, 10)})
	}
	return destinationNetworkDigest(found)
}
