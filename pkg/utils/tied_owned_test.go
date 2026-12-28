package utils

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/stretchr/testify/require"
	apihttpstream "k8s.io/apimachinery/pkg/util/httpstream" //nolint:staticcheck // client-go's portforward takes this package's Dialer
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/portforward"
	"k8s.io/client-go/tools/remotecommand"
	"k8s.io/streaming/pkg/httpstream"
	"k8s.io/streaming/pkg/httpstream/spdy"
	"k8s.io/streaming/pkg/httpstream/wsstream"

	"github.com/omniview/kubernetes/pkg/utils/tie"
)

// watchedConn counts what is written to it once the end of its session has returned.
type watchedConn struct {
	net.Conn
	closed  atomic.Bool
	gone    chan struct{} // closed with it
	wrote   atomic.Bool
	writing atomic.Int32
	late    *atomic.Int64
	over    *atomic.Bool
}

func (c *watchedConn) Close() error {
	err := c.Conn.Close()
	if !c.closed.Swap(true) {
		close(c.gone)
	}
	return err
}

// Write counts by order and not by the clock: what is late began after the end had returned, and what is still in
// flight as the end returns is seen by writing.
func (c *watchedConn) Write(p []byte) (int, error) {
	began := c.over.Load()
	c.wrote.Store(true)
	c.writing.Add(1)
	defer c.writing.Add(-1)
	n, err := c.Conn.Write(p)
	if n > 0 && began {
		c.late.Add(int64(n))
	}
	return n, err
}

// typing types until it is stopped.
type typing struct{ stop chan struct{} }

func (z typing) Read(p []byte) (int, error) {
	select {
	case <-z.stop:
		return 0, io.EOF
	default:
	}
	return copy(p, "typing"), nil
}

func upgrades(t *testing.T, websocketRefused bool) *httptest.Server {
	t.Helper()
	return httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.Header.Get("Upgrade"), "SPDY/") {
			_, _ = httpstream.Handshake(r, w, []string{"v4.channel.k8s.io", "portforward.k8s.io"})
			conn := spdy.NewResponseUpgrader().UpgradeResponse(w, r, func(s httpstream.Stream, _ <-chan struct{}) error {
				go func() { _, _ = io.Copy(io.Discard, s) }()
				return nil
			})
			if conn != nil {
				<-conn.CloseChan()
			}
			return
		}
		if websocketRefused {
			http.Error(w, "no", http.StatusBadRequest)
			return
		}
		conn := wsstream.NewConn(map[string]wsstream.ChannelProtocolConfig{"v5.channel.k8s.io": {Binary: true, Channels: []wsstream.ChannelType{
			wsstream.ReadChannel, wsstream.WriteChannel, wsstream.WriteChannel, wsstream.WriteChannel, wsstream.ReadChannel,
		}}})
		if _, streams, err := conn.Open(w, r); err == nil {
			_, _ = io.Copy(io.Discard, streams[0])
			_ = conn.Close()
		}
	}))
}

// The end of a session, at whatever moment of its stream it comes, closes every connection that the stream has written to
// before it returns, and nothing is written to the cluster after it: a terminal over either upgrade, and a port forward.
// A connection that was still being dialed is closed as its dial returns, with nothing sent over it. It also shows that the
// configuration's own dialer makes those connections.
func TestEveryConnectionOfAStreamIsClosedWhenItsEndReturns(t *testing.T) {
	for _, kind := range []string{"websocket", "spdy", "forward"} {
		t.Run(kind, func(t *testing.T) {
			open, dialed := 0, 0
			var late atomic.Int64
			for i := range 20 {
				api := upgrades(t, kind == "spdy")
				var mu sync.Mutex
				var conns []*watchedConn
				var over atomic.Bool
				config := &rest.Config{Host: api.URL, TLSClientConfig: rest.TLSClientConfig{Insecure: true}, Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
					conn, err := (&net.Dialer{}).DialContext(ctx, network, address)
					if err != nil {
						return nil, err
					}
					watched := &watchedConn{Conn: conn, gone: make(chan struct{}), late: &late, over: &over}
					mu.Lock()
					defer mu.Unlock()
					conns = append(conns, watched)
					return watched, nil
				}}
				session, end := endedSession()
				target, err := url.Parse(api.URL + "/x")
				require.NoError(t, err)
				stop, done := make(chan struct{}), make(chan struct{})
				go func() {
					defer close(done)
					if kind == "forward" {
						forwarder, err := NewPortForwarder(session, config, target, []string{"127.0.0.1"}, []string{"0:80"}, stop, make(chan struct{}), io.Discard, io.Discard)
						if err != nil {
							t.Error(err)
							return
						}
						_ = forwarder.ForwardPorts()
						return
					}
					executor, err := NewTerminalExecutor(session, config, target)
					if err != nil {
						t.Error(err)
						return
					}
					_ = executor.StreamWithContext(session, remotecommand.StreamOptions{Stdin: typing{stop}, Stdout: io.Discard, Tty: true})
				}()
				time.Sleep(time.Duration(i) * 500 * time.Microsecond) // where in the stream's life the end comes is the case
				end()
				mu.Lock()
				for _, conn := range conns {
					require.Zero(t, conn.writing.Load(), "a write was in flight as the end returned")
				}
				over.Store(true)
				dialed += len(conns)
				for _, conn := range conns {
					if conn.wrote.Load() && !conn.closed.Load() {
						open++
					}
				}
				mu.Unlock()
				time.Sleep(3 * time.Millisecond)
				close(stop)
				<-done
				mu.Lock()
				made := slices.Clone(conns)
				mu.Unlock()
				for _, conn := range made {
					// Only the WebSocket dials within its stream. The others go by net/http, which leaves a dial that is under way to
					// itself, and the connection that comes of it is closed right after it.
					if kind != "websocket" {
						closes(t, conn)
					}
					require.True(t, conn.closed.Load(), "the stream is over with a connection open")
				}
				api.CloseClientConnections()
				api.Close()
			}
			require.Positive(t, dialed, "the configuration's dialer made no connection")
			require.Zero(t, open, "connections still open as the end returned")
			require.Zero(t, late.Load(), "bytes written after the end")
		})
	}
}

// closes waits for the close of conn.
func closes(t *testing.T, conn *watchedConn) {
	t.Helper()
	select {
	case <-conn.gone:
	case <-time.After(30 * time.Second):
		t.Fatal("the stream is over with a connection open")
	}
}

// A forward does not wait for a dial that its end overtook. The connection that comes of it is closed, with nothing sent over it.
func TestAConnectionThatIsDialedAfterTheEndIsClosed(t *testing.T) {
	api := upgrades(t, false)
	t.Cleanup(api.Close)
	dialing, let, dialed := make(chan struct{}), make(chan struct{}), make(chan *watchedConn, 1)
	var late atomic.Int64
	var over atomic.Bool
	config := &rest.Config{Host: api.URL, TLSClientConfig: rest.TLSClientConfig{Insecure: true}, Dial: func(_ context.Context, network, address string) (net.Conn, error) {
		close(dialing)
		<-let
		conn, err := net.Dial(network, address)
		if err != nil {
			return nil, err
		}
		watched := &watchedConn{Conn: conn, gone: make(chan struct{}), late: &late, over: &over}
		dialed <- watched
		return watched, nil
	}}
	session, end := endedSession()
	target, err := url.Parse(api.URL + "/x")
	require.NoError(t, err)
	forwarder, err := NewPortForwarder(session, config, target, []string{"127.0.0.1"}, []string{"0:80"}, nil, make(chan struct{}), io.Discard, io.Discard)
	require.NoError(t, err)
	forwarded := make(chan error, 1)
	go func() { forwarded <- forwarder.ForwardPorts() }()
	<-dialing
	end()
	require.Error(t, <-forwarded)

	close(let)
	conn := <-dialed
	closes(t, conn)
	require.False(t, conn.wrote.Load())
}

func TestAProxyOfTheConfigurationIsTaken(t *testing.T) {
	asked := make(chan string, 4)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked <- r.Method
		w.WriteHeader(http.StatusBadGateway)
	}))
	t.Cleanup(proxy.Close)
	proxied, err := url.Parse(proxy.URL)
	require.NoError(t, err)
	config := &rest.Config{Host: "https://cluster.invalid", Proxy: http.ProxyURL(proxied)}
	session, end := endedSession()
	t.Cleanup(end)
	target, err := url.Parse("https://cluster.invalid/x")
	require.NoError(t, err)
	executor, err := NewTerminalExecutor(session, config, target)
	require.NoError(t, err)
	require.Error(t, executor.StreamWithContext(session, remotecommand.StreamOptions{Stdout: io.Discard}))
	require.Len(t, asked, 1, "the WebSocket upgrade goes through the proxy")
	forwarder, err := NewPortForwarder(session, config, target, []string{"127.0.0.1"}, []string{"0:80"}, nil, make(chan struct{}), io.Discard, io.Discard)
	require.NoError(t, err)
	require.Error(t, forwarder.ForwardPorts())
	require.Len(t, asked, 2, "and so does the SPDY one")
}

// What a server refuses an upgrade with is what the caller is told, on both protocols.
func TestARefusedUpgradeTellsTheServersReason(t *testing.T) {
	const reason = `pods "app" is forbidden: User "u" cannot create resource "pods/exec"`
	var upgradesAsked atomic.Int32
	api := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgradesAsked.Add(1)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusForbidden)
		_, _ = fmt.Fprintf(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Forbidden","code":403,"message":%q}`, reason)
	}))
	t.Cleanup(api.Close)
	config := &rest.Config{Host: api.URL, TLSClientConfig: rest.TLSClientConfig{Insecure: true}}
	session, end := endedSession()
	t.Cleanup(end)
	target, err := url.Parse(api.URL + "/x")
	require.NoError(t, err)

	executor, err := NewTerminalExecutor(session, config, target)
	require.NoError(t, err)
	err = executor.StreamWithContext(session, remotecommand.StreamOptions{Stdout: io.Discard})
	require.ErrorContains(t, err, reason)
	require.EqualValues(t, 2, upgradesAsked.Load())

	forwarder, err := NewPortForwarder(session, config, target, []string{"127.0.0.1"}, []string{"0:80"}, nil, make(chan struct{}), io.Discard, io.Discard)
	require.NoError(t, err)
	require.ErrorContains(t, forwarder.ForwardPorts(), reason)
}

// stuck answers only when it is let go, whatever its request's context says, as a credential command does.
type stuck struct{ asked, let chan struct{} }

func (s stuck) RoundTrip(*http.Request) (*http.Response, error) {
	close(s.asked)
	<-s.let
	return nil, context.Canceled
}

// A forward whose request waits on a credential command ends with its session all the same.
func TestAHungCredentialCommandDoesNotHoldUpTheEnd(t *testing.T) {
	command := stuck{asked: make(chan struct{}), let: make(chan struct{})}
	t.Cleanup(func() { close(command.let) })
	config := &rest.Config{Host: "https://cluster.invalid", WrapTransport: func(http.RoundTripper) http.RoundTripper { return command }}
	session, end := endedSession()
	target, err := url.Parse("https://cluster.invalid/x")
	require.NoError(t, err)
	forwarder, err := NewPortForwarder(session, config, target, []string{"127.0.0.1"}, []string{"0:80"}, nil, make(chan struct{}), io.Discard, io.Discard)
	require.NoError(t, err)
	go func() { _ = forwarder.ForwardPorts() }()
	<-command.asked

	ended := make(chan struct{})
	go func() {
		defer close(ended)
		end()
	}()
	select {
	case <-ended:
	case <-time.After(30 * time.Second):
		t.Fatal("the end waits for the command")
	}
}

// heldDialer is a tunnel that is being dialed until it is let go.
type heldDialer struct{ let chan struct{} }

func (d heldDialer) Dial(...string) (apihttpstream.Connection, string, error) {
	<-d.let
	return nil, "", errSessionEnded
}

// The end of a forward returns only once ForwardPorts has.
func TestTheEndOfAForwardWaitsForItsForwarding(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ends := &tie.Ends{}
		dialer := heldDialer{let: make(chan struct{})}
		ready := make(chan struct{})
		forwarder := &PortForwarder{ends: ends, halt: make(chan struct{}), ready: ready}
		var err error
		forwarder.PortForwarder, err = portforward.NewOnAddresses(dialer, []string{"127.0.0.1"}, []string{"0:80"}, forwarder.halt, ready, io.Discard, io.Discard)
		require.NoError(t, err)
		forwarded := make(chan error, 1)
		go func() { forwarded <- forwarder.ForwardPorts() }()
		synctest.Wait()

		ended := make(chan struct{})
		go func() {
			defer close(ended)
			ends.Run()
		}()
		synctest.Wait()
		select {
		case <-ended:
			t.Error("the end returned while ForwardPorts still ran")
		default:
		}
		close(dialer.let)
		<-ended
		require.Error(t, <-forwarded)
	})
}
