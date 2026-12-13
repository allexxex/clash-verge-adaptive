package socks5

import (
	"bytes"
	"errors"
	"io"
	"testing"
)

func TestClientHandshakeRejectsFailedReply(t *testing.T) {
	for _, reply := range []byte{0, 1, 2, 3, 4, 5, 6, 7, 8, 255} {
		rd := bytes.NewReader([]byte{5, 0, 5, reply, 0, 1, 127, 0, 0, 1, 0, 80})
		rw := struct {
			io.Reader
			io.Writer
		}{rd, io.Discard}
		addr, err := ClientHandshake(rw, Addr{1, 127, 0, 0, 1, 0, 80}, CmdConnect, nil)
		if reply == 0 && (err != nil || addr == nil) || reply != 0 && (!errors.Is(err, Error(reply)) || addr != nil) {
			t.Fatalf("reply %d returned %v, %v", reply, addr, err)
		}
	}
}
