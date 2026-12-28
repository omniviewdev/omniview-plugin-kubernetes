package kubetest

import (
	"context"
	"net"
	"net/http"
	"sync"
	"testing"

	utilruntime "k8s.io/apimachinery/pkg/util/runtime"
	"k8s.io/client-go/rest"
)

// The second handler sleeps until a moment after the last error of this process. In a bubble, where it is the year 2000,
// that is a sleep of decades, and every ticker counts them.
func init() { utilruntime.ErrorHandlers = utilruntime.ErrorHandlers[:1] }

// Local serves a handler in memory and answers how to reach it. Nothing waits for a network, so it works in a
// bubble of testing/synctest, whose clock moves on when everybody waits: a test of long pauses takes no time.
func Local(t testing.TB, handler http.Handler) *rest.Config {
	pipes := &pipes{next: make(chan net.Conn), closed: make(chan struct{})}
	// Connections are counted, not requests: the server tells a new one before Serve can return, but a request
	// can still be on its way to the handler then.
	var open sync.WaitGroup
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("watch") != "" {
			// A client that leaves a watch would drain it for the next request, and wait for a lock of its reader. The
			// clock of a bubble stands still as long as somebody waits for a lock.
			w.Header().Set("Connection", "close")
		}
		handler.ServeHTTP(w, r)
	}), ConnState: func(_ net.Conn, state http.ConnState) {
		switch state {
		case http.StateNew:
			open.Add(1)
		case http.StateClosed, http.StateHijacked:
			open.Done()
		}
	}}
	served := make(chan struct{})
	go func() {
		defer close(served)
		_ = server.Serve(pipes) // It ends with the test.
	}()
	transport := &http.Transport{DialContext: pipes.dial}
	t.Cleanup(func() {
		transport.CloseIdleConnections()
		_ = server.Close()
		<-served
		open.Wait()
	})
	return &rest.Config{Host: "http://cluster.test", Transport: transport, QPS: -1, WarningHandler: rest.NoWarnings{}}
}

type pipes struct {
	next   chan net.Conn
	closed chan struct{}
	once   sync.Once
}

type memory struct{}

func (memory) Network() string { return "memory" }
func (memory) String() string  { return "cluster.test" }

func (p *pipes) Addr() net.Addr { return memory{} }

func (p *pipes) Close() error {
	p.once.Do(func() { close(p.closed) })
	return nil
}

func (p *pipes) Accept() (net.Conn, error) {
	select {
	case conn := <-p.next:
		return conn, nil
	case <-p.closed:
		return nil, net.ErrClosed
	}
}

func (p *pipes) dial(ctx context.Context, _, _ string) (net.Conn, error) {
	client, server := net.Pipe()
	select {
	case p.next <- server:
		return client, nil
	case <-p.closed:
		return nil, net.ErrClosed
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}
