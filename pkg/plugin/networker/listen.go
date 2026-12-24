package networker

import (
	"context"
	"net"
)

// listenAddresses are the loopback addresses a forward asks client-go to listen on: each one by its number, which client-go
// holds to "all of them or none". By the name `localhost` it starts with whichever one is free, and another program on the
// other would be what `localhost` reaches. A computer with no IPv6 loopback has one.
func listenAddresses() []string {
	var config net.ListenConfig
	probe, err := config.Listen(context.Background(), "tcp6", "[::1]:0")
	if err != nil {
		return []string{"127.0.0.1"}
	}
	_ = probe.Close()
	return []string{"127.0.0.1", "::1"}
}
