//go:build !windows && !linux && !darwin

package outboundgroup

func readDestinationNetwork() (string, bool) { return "", false }
