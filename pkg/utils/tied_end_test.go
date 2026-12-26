package utils

import (
	"context"
	"io"
	"net"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"

	"github.com/stretchr/testify/require"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/remotecommand"

	"github.com/omniview/kubernetes/pkg/utils/tie"
)

// endedSession is a session with Ends, and what ends it as the registry does.
func endedSession() (context.Context, func()) {
	ctx, cancel := context.WithCancel(context.Background())
	ends := &tie.Ends{}
	return tie.Mark(ctx, tie.Session{Connection: "c", Era: 1, Ends: ends}), func() {
		cancel()
		ends.Run()
	}
}

// heldExecutor reads the terminal's input once it is let go, as a copier that was waiting on the terminal does.
type heldExecutor struct {
	remotecommand.Executor
	let  chan struct{}
	read chan string
	size *remotecommand.TerminalSize
}

func (h *heldExecutor) StreamWithContext(_ context.Context, options remotecommand.StreamOptions) error {
	<-h.let
	raw, _ := io.ReadAll(options.Stdin)
	h.size = options.TerminalSizeQueue.Next()
	h.read <- string(raw)
	return nil
}

type sizes struct{}

func (sizes) Next() *remotecommand.TerminalSize {
	return &remotecommand.TerminalSize{Width: 80, Height: 24}
}

// Nothing that is read from a terminal once its session is over goes into the stream, and no size of its window.
func TestTheInputOfAnEndedSessionIsNotForwarded(t *testing.T) {
	session, end := endedSession()
	held := &heldExecutor{let: make(chan struct{}), read: make(chan string, 1)}
	executor := &tiedExecutor{Executor: held, session: session}
	done := make(chan error, 1)
	go func() {
		done <- executor.Stream(remotecommand.StreamOptions{Stdin: strings.NewReader("typed after\n"), TerminalSizeQueue: sizes{}})
	}()
	end()
	close(held.let)
	require.Equal(t, "", <-held.read)
	require.ErrorIs(t, <-done, context.Canceled, "the executor that heeded no context still tells that the session ended")
	require.Nil(t, held.size)
}

// endingRead is a terminal whose session ends while it is being read.
type endingRead struct{ end func() }

func (e endingRead) Read(p []byte) (int, error) {
	e.end()
	return copy(p, "typed"), nil
}

type endingSize struct{ end func() }

func (e endingSize) Next() *remotecommand.TerminalSize {
	e.end()
	return &remotecommand.TerminalSize{Width: 80, Height: 24}
}

// What a read that was in flight when the session ended gives is not handed on: input, and a window's size.
func TestWhatIsReadAsTheSessionEndsIsNotHandedOn(t *testing.T) {
	session, end := endedSession()
	n, err := fencedInput{Reader: endingRead{end}, session: session}.Read(make([]byte, 8))
	require.Zero(t, n)
	require.Error(t, err)

	session, end = endedSession()
	require.Nil(t, fencedSizes{TerminalSizeQueue: endingSize{end}, session: session}.Next())
}

// heldConn is a connection with a write that is already with the kernel: closing it does not stop that write, and a
// second close returns at once, as net.Conn's does.
type heldConn struct {
	net.Conn
	writing, let chan struct{}
	closed       atomic.Bool
	written      atomic.Int32
}

func (c *heldConn) Write(p []byte) (int, error) {
	if c.written.Add(1) == 1 {
		close(c.writing)
		<-c.let
	}
	return len(p), nil
}

func (c *heldConn) Close() error {
	if c.closed.Swap(true) {
		return net.ErrClosed
	}
	return nil
}

// The end of a session returns only once no write of its connections is in flight, whoever closed them first, and
// nothing is written after it.
func TestTheEndOfASessionWaitsForAWriteInFlight(t *testing.T) {
	for name, closedByItsStream := range map[string]bool{"closed by the end": false, "closed by its stream first": true} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				session, end := endedSession()
				held := &heldConn{writing: make(chan struct{}), let: make(chan struct{})}
				conn, err := ownedDial(session, func(context.Context, string, string) (net.Conn, error) { return held, nil })(t.Context(), "tcp", "")
				require.NoError(t, err)
				go func() { _, _ = conn.Write([]byte("typed")) }()
				<-held.writing
				if closedByItsStream {
					go func() { _ = conn.Close() }()
					synctest.Wait()
				}

				ended := make(chan struct{})
				go func() {
					defer close(ended)
					end()
				}()
				synctest.Wait()
				select {
				case <-ended:
					t.Error("the end returned with a write in flight")
				default:
				}
				close(held.let)
				<-ended

				n, err := conn.Write([]byte("after"))
				require.Zero(t, n)
				require.ErrorIs(t, err, net.ErrClosed)
				require.EqualValues(t, 1, held.written.Load(), "a write reached the connection after the end")
			})
		})
	}
}

// A connection of an upgrade is closed when the end of its session returns, and none is dialed after it.
func TestTheEndOfASessionClosesItsConnectionsBeforeItReturns(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	t.Cleanup(func() { _ = listener.Close() })
	accepted := make(chan net.Conn, 2)
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			accepted <- conn
		}
	}()
	session, end := endedSession()
	transport, err := ownedConns(session, &rest.Config{Host: "http://" + listener.Addr().String()})
	require.NoError(t, err)
	conn, err := transport.DialContext(context.Background(), "tcp", listener.Addr().String())
	require.NoError(t, err)
	server := <-accepted
	t.Cleanup(func() { _ = server.Close() })

	end()

	_, err = conn.Write([]byte("after"))
	require.ErrorIs(t, err, net.ErrClosed)
	_, err = transport.DialContext(context.Background(), "tcp", listener.Addr().String())
	require.ErrorIs(t, err, errSessionEnded)
}
