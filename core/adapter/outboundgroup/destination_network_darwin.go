package outboundgroup

import (
	"context"
	"net"
	"os/exec"
	"strings"
	"time"
)

func readDestinationNetwork() (string, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	routes, err := exec.CommandContext(ctx, "/usr/sbin/netstat", "-rn", "-f", "inet").Output()
	if err != nil {
		return "", false
	}
	neighbors, err := exec.CommandContext(ctx, "/usr/sbin/arp", "-an").Output()
	if err != nil {
		return "", false
	}
	selected, err := exec.CommandContext(ctx, "/sbin/route", "-n", "get", "default").Output()
	if err != nil {
		return "", false
	}
	var selectedInterface, selectedGateway string
	for _, line := range strings.Split(string(selected), "\n") {
		fields := strings.Fields(line)
		if len(fields) == 2 {
			switch fields[0] {
			case "interface:":
				selectedInterface = fields[1]
			case "gateway:":
				selectedGateway = fields[1]
			}
		}
	}
	if selectedInterface == "" || selectedGateway == "" {
		return "", false
	}
	arp := map[string]string{}
	for _, line := range strings.Split(string(neighbors), "\n") {
		fields := strings.Fields(line)
		// macOS emits "? (gateway) at address on interface [ifscope]".
		if len(fields) < 6 || fields[2] != "at" || fields[4] != "on" {
			continue
		}
		mac := fields[3]
		parts := strings.Split(mac, ":")
		if len(parts) == 6 {
			for i, p := range parts {
				if len(p) == 1 {
					parts[i] = "0" + p
				}
			}
			mac = strings.Join(parts, ":")
		}
		arp[fields[5]+"|"+strings.Trim(fields[1], "()")] = mac
	}
	var found []destinationNetworkRoute
	for _, line := range strings.Split(string(routes), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 4 || fields[0] != "default" || !strings.Contains(fields[2], "G") {
			continue
		}
		// New and older netstat versions place Netif after either Flags or Use.
		var iface *net.Interface
		for _, field := range fields[3:] {
			candidate, err := net.InterfaceByName(field)
			if err == nil {
				iface = candidate
				break
			}
		}
		if iface == nil {
			return "", false
		}
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 || len(iface.HardwareAddr) == 0 {
			continue
		}
		// Include the selected route even when it is a virtual interface that
		// has no neighbor record of its own.
		metric := selectedInterface + "|" + selectedGateway + "|alternate"
		if iface.Name == selectedInterface && fields[1] == selectedGateway {
			metric = selectedInterface + "|" + selectedGateway + "|selected"
		}
		found = append(found, destinationNetworkRoute{iface.Name, iface.HardwareAddr.String(), fields[1], arp[iface.Name+"|"+fields[1]], metric})
	}
	return destinationNetworkDigest(found)
}
