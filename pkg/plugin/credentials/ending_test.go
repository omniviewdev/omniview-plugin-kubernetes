package credentials

import (
	"context"
	"crypto/tls"
	"net"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/stretchr/testify/require"

	logging "github.com/omniviewdev/plugin-sdk/log"

	"github.com/omniview/kubernetes/pkg/utils/tie"
)

// heldTeardown registers with the session of ctx a teardown that is over once let is closed.
func heldTeardown(t *testing.T, ctx context.Context) (let chan struct{}, remove func()) {
	t.Helper()
	session, _ := tie.From(ctx)
	require.NotNil(t, session.Ends)
	let = make(chan struct{})
	remove, ok := session.Ends.Add(func() { <-let })
	require.True(t, ok)
	return let, remove
}

// running runs f, and returns what is closed once it has returned.
func running(f func()) chan struct{} {
	done := make(chan struct{})
	go func() {
		defer close(done)
		f()
	}()
	return done
}

// returned reports whether done is closed once every goroutine of the bubble waits.
func returned(done chan struct{}) bool {
	synctest.Wait()
	select {
	case <-done:
		return true
	default:
		return false
	}
}

func startUnbound(t *testing.T, r *Registry) {
	t.Helper()
	g, err := r.open(t.Context(), "c", func(context.Context, string, logging.Logger) (*Bearer, bool, error) { return nil, false, nil })
	require.NoError(t, err)
	require.NoError(t, g.Commit())
}

func startedRegistry(t *testing.T) *Registry {
	t.Helper()
	r := NewRegistry(true)
	startUnbound(t, r)
	return r
}

func fileSession(t *testing.T, r *Registry, parent context.Context) context.Context {
	t.Helper()
	ctx, _, err := r.FileIdentitySession(parent, "c")
	require.NoError(t, err)
	return ctx
}

// What ends an identity goes on only once every teardown of its streams is over, however a stream came to end.
func TestAnEndingIdentityWaitsForEveryTeardown(t *testing.T) {
	for name, check := range map[string]func(*testing.T){
		"a start waits for the teardown": func(t *testing.T) {
			r := startedRegistry(t)
			let, _ := heldTeardown(t, fileSession(t, r, t.Context()))
			ending := running(func() { r.endEra("c") })
			require.False(t, returned(ending))
			close(let)
			require.True(t, returned(ending))
		},
		"a start joins the teardown of a cancelled session": func(t *testing.T) {
			r := startedRegistry(t)
			parent, cancel := context.WithCancel(t.Context())
			let, _ := heldTeardown(t, fileSession(t, r, parent))
			cancel()
			synctest.Wait()
			ending := running(func() { r.endEra("c") })
			require.False(t, returned(ending))
			close(let)
			require.True(t, returned(ending))
		},
		"a second start joins the first": func(t *testing.T) {
			r := startedRegistry(t)
			let, _ := heldTeardown(t, fileSession(t, r, t.Context()))
			first := running(func() { r.endEra("c") })
			synctest.Wait()
			second := running(func() { r.endEra("c") })
			require.False(t, returned(first) || returned(second))
			close(let)
			require.True(t, returned(first) && returned(second))
			require.Empty(t, r.ending)
		},
		"a start waits for an older era too": func(t *testing.T) {
			r := startedRegistry(t)
			one, _ := heldTeardown(t, fileSession(t, r, t.Context()))
			first := running(func() { r.endEra("c") })
			synctest.Wait()
			startUnbound(t, r)
			two, _ := heldTeardown(t, fileSession(t, r, t.Context()))
			second := running(func() { r.endEra("c") })
			synctest.Wait()
			close(two)
			require.False(t, returned(second))
			close(one)
			require.True(t, returned(first) && returned(second))
			require.Empty(t, r.ending)
		},
		"a drained session holds nothing up and takes nothing": func(t *testing.T) {
			r := startedRegistry(t)
			parent, cancel := context.WithCancel(t.Context())
			ctx := fileSession(t, r, parent)
			_, remove := heldTeardown(t, ctx)
			cancel()
			synctest.Wait()
			remove()
			require.True(t, returned(running(func() { r.endEra("c") })))
			session, _ := tie.From(ctx)
			_, ok := session.Ends.Add(func() {})
			require.False(t, ok, "taken after the end")
		},
		"a drop waits, and the next one joins": func(t *testing.T) {
			b := newBearer(t.Context(), nil, logging.NewNop())
			require.NoError(t, b.install(leaseOf(1, "s1")))
			parent, cancel := context.WithCancel(t.Context())
			scope := func(parent context.Context) context.Context {
				ctx, ends, _ := b.scope(parent)
				return tie.Mark(ctx, tie.Session{Connection: "c", Holder: b, Ends: ends})
			}
			one, _ := heldTeardown(t, scope(t.Context()))
			two, _ := heldTeardown(t, scope(parent))
			cancel()
			synctest.Wait()
			first := running(func() { b.drop("a") })
			synctest.Wait()
			second := running(func() { b.drop("b") })
			close(one)
			require.False(t, returned(first) || returned(second))
			close(two)
			require.True(t, returned(first) && returned(second))
			require.Empty(t, b.ending)
		},
		"two runs of one session": func(t *testing.T) {
			ends := &tie.Ends{}
			let := make(chan struct{})
			ends.Add(func() { <-let })
			first := running(ends.Run)
			synctest.Wait()
			second := running(ends.Run)
			require.False(t, returned(first) || returned(second))
			close(let)
			require.True(t, returned(first) && returned(second))
		},
	} {
		t.Run(name, func(t *testing.T) { synctest.Test(t, check) })
	}
}

// A request that waits on a slow dial when the credential is dropped does not go out with it afterwards.
func TestARequestThatWaitsOnADialIsNotSentAfterTheDrop(t *testing.T) {
	var sent atomic.Int32
	server := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { sent.Add(1) }))
	t.Cleanup(server.Close)
	b := newBearer(t.Context(), nil, logging.NewNop())
	require.NoError(t, b.install(leaseOf(1, "s1")))
	dialing, let := make(chan struct{}), make(chan struct{})
	transport := &http.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true}, //nolint:gosec // the test's own server
		DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
			close(dialing)
			<-let // the dial heeds nothing
			return (&net.Dialer{}).DialContext(context.WithoutCancel(ctx), network, address)
		},
	}
	t.Cleanup(transport.CloseIdleConnections)
	request, err := http.NewRequestWithContext(t.Context(), http.MethodGet, server.URL, nil)
	require.NoError(t, err)
	answered := make(chan error, 1)
	go func() {
		response, err := b.Wrap(transport).RoundTrip(request)
		if err == nil {
			_ = response.Body.Close()
		}
		answered <- err
	}()
	<-dialing

	b.drop("dropped")
	close(let)

	select {
	case err := <-answered:
		require.Error(t, err)
	case <-time.After(30 * time.Second):
		t.Fatal("the request did not end")
	}
	require.Zero(t, sent.Load(), "it was sent after the drop")
}
