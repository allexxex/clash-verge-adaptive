//go:build !windows

package process

import "net/netip"

func FindProcessOwner(network string, ip netip.Addr, srcPort int) (uid, pid uint32, path string, err error) {
	uid, path, err = FindProcessName(network, ip, srcPort)
	return uid, 0, path, err
}
