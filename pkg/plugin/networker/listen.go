package networker

import (
	"net"

	"github.com/omniview/kubernetes/pkg/utils/loopback"
)

// listenAddresses are the loopback addresses a forward asks client-go to listen on: each one by its number, which client-go
// holds to "all of them or none". By the name `localhost` it starts with whichever one is free, and another program on the
// other would be what `localhost` reaches. An address the computer does not have is left out.
func listenAddresses(listen func(network, address string) error) []string {
	var found []string
	for _, address := range loopback.Addresses {
		if !loopback.Absent(listen(address.Network, net.JoinHostPort(address.Host, "0"))) {
			found = append(found, address.Host)
		}
	}
	return found
}
