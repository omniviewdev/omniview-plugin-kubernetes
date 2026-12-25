// Package loopback is the rule of the two loopback addresses that a forward listens on: a computer may lack one of the
// families, and only an address that it has can be in use.
package loopback

import (
	"context"
	"errors"
	"net"
	"syscall"
)

// Addresses are the two, one of each family.
var Addresses = [...]struct{ Network, Host string }{{"tcp4", "127.0.0.1"}, {"tcp6", "::1"}}

// Windows answers with Winsock's own numbers, which `syscall` does not equate with its errno names.
const (
	wsaAFNoSupport  = syscall.Errno(10047)
	wsaAddrNotAvail = syscall.Errno(10049)
)

// Absent says that a listen failed because the computer has no such address: it is not one that is taken.
func Absent(err error) bool {
	return errors.Is(err, syscall.EADDRNOTAVAIL) || errors.Is(err, syscall.EAFNOSUPPORT) || errors.Is(err, wsaAddrNotAvail) || errors.Is(err, wsaAFNoSupport)
}

// ListenOnce opens and closes one listener.
func ListenOnce(network, address string) error {
	var config net.ListenConfig
	listener, err := config.Listen(context.Background(), network, address)
	if err != nil {
		return err
	}
	return listener.Close()
}
