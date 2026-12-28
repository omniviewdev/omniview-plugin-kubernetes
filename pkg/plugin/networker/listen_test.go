package networker

import (
	"io"
	"net"
	"net/http"
	"os"
	"strconv"
	"syscall"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/utils/loopback"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/apimachinery/pkg/util/httpstream" //nolint:staticcheck // the type that portforward.NewOnAddresses takes
	"k8s.io/client-go/tools/portforward"
)

type idleConnection struct{ closed chan bool }

func (idleConnection) CreateStream(http.Header) (httpstream.Stream, error) { return nil, io.EOF }
func (idleConnection) Close() error                                        { return nil }
func (c idleConnection) CloseChan() <-chan bool                            { return c.closed }
func (idleConnection) SetIdleTimeout(time.Duration)                        {}
func (idleConnection) RemoveStreams(...httpstream.Stream)                  {}
func (c idleConnection) Dial(...string) (httpstream.Connection, string, error) {
	return c, "portforward.k8s.io", nil
}

// A forward listens on every loopback address of the computer or on none: with one of them held by another program, a browser
// that asks `localhost` could reach that program in the forward's place.
func TestAForwardIsRefusedWhenEitherLoopbackAddressIsTaken(t *testing.T) {
	for _, held := range []struct{ network, host string }{{"tcp4", "127.0.0.1"}, {"tcp6", "::1"}} {
		var config net.ListenConfig
		other, err := config.Listen(t.Context(), held.network, net.JoinHostPort(held.host, "0"))
		require.NoError(t, err)
		t.Cleanup(func() { _ = other.Close() })
		port := other.Addr().(*net.TCPAddr).Port

		stop, ready, ended := make(chan struct{}), make(chan struct{}), make(chan error, 1)
		forward, err := portforward.NewOnAddresses(idleConnection{closed: make(chan bool)}, listenAddresses(loopback.ListenOnce), []string{strconv.Itoa(port) + ":80"}, stop, ready, io.Discard, io.Discard)
		require.NoError(t, err)
		go func() { ended <- forward.ForwardPorts() }()
		select {
		case err := <-ended:
			assert.Error(t, err, held.host)
		case <-ready:
			t.Errorf("forwarding started while %s was held", held.host)
			close(stop)
			assert.NoError(t, <-ended)
		case <-time.After(5 * time.Second):
			t.Fatal("the forwarder did not answer")
		}
	}
}

// A computer may have one family only (no IPv6 in a container, no IPv4 on a few): the forward listens on the loopback it has.
// Only an address that is there can be taken, and then both are asked for, which client-go holds to all of them.
func TestAForwardListensOnTheLoopbackAddressesTheComputerHas(t *testing.T) {
	both := []string{"127.0.0.1", "::1"}
	for _, test := range []struct {
		name  string
		fails map[string]syscall.Errno
		want  []string
	}{
		{"both", nil, both},
		{"no IPv6 address", map[string]syscall.Errno{"tcp6": syscall.EADDRNOTAVAIL}, []string{"127.0.0.1"}},
		{"no IPv6 at all", map[string]syscall.Errno{"tcp6": syscall.EAFNOSUPPORT}, []string{"127.0.0.1"}},
		{"no IPv6 on Windows", map[string]syscall.Errno{"tcp6": syscall.Errno(10049)}, []string{"127.0.0.1"}},
		{"no IPv4", map[string]syscall.Errno{"tcp4": syscall.EADDRNOTAVAIL}, []string{"::1"}},
		{"no IPv4 at all", map[string]syscall.Errno{"tcp4": syscall.Errno(10047)}, []string{"::1"}},
		{"taken", map[string]syscall.Errno{"tcp6": syscall.EADDRINUSE}, both},
		{"a probe that failed for another reason", map[string]syscall.Errno{"tcp6": syscall.EMFILE}, both},
	} {
		listen := func(network, address string) error {
			if errno, ok := test.fails[network]; ok {
				return &net.OpError{Op: "listen", Net: network, Err: os.NewSyscallError("bind", errno)}
			}
			return nil
		}
		assert.Equal(t, test.want, listenAddresses(listen), test.name)
	}
}
