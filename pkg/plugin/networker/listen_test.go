package networker

import (
	"io"
	"net"
	"net/http"
	"strconv"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/apimachinery/pkg/util/httpstream"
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
		forward, err := portforward.NewOnAddresses(idleConnection{closed: make(chan bool)}, listenAddresses(), []string{strconv.Itoa(port) + ":80"}, stop, ready, io.Discard, io.Discard)
		require.NoError(t, err)
		go func() { ended <- forward.ForwardPorts() }()
		select {
		case err := <-ended:
			assert.Error(t, err, held.host)
		case <-ready:
			t.Errorf("forwarding started while %s was held", held.host)
			close(stop)
			<-ended
		case <-time.After(5 * time.Second):
			t.Fatal("the forwarder did not answer")
		}
	}
}
