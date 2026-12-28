package credentials

import (
	"context"
	"io"
	"net/http"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"

	logging "github.com/omniviewdev/plugin-sdk/log"
	"github.com/omniviewdev/plugin-sdk/pkg/credential"
	"github.com/stretchr/testify/require"
)

// The tests of the holder run against a source they script, so that every step of a conversation with the host is a
// rendezvous of channels and none is a wait for a time: the watch of the holder asks its stream for the next
// notification only after it has applied the previous one, and the stream says so (fakeStream.entered).

// leaseOf is the lease of the bearer type that a scripted host serves for revision, with the token secret.
func leaseOf(revision uint64, secret string) credential.Lease {
	return credential.Lease{
		Type: credential.TypeBearer, Revision: revision, Handle: []byte("handle-" + strconv.FormatUint(revision, 10)),
		Expiry: credential.Static(), Material: credential.Bearer([]byte(secret)),
	}
}

func active(revision uint64) credential.Replacement {
	return credential.Replacement{Revision: revision, Status: credential.StatusActive}
}

func replacement(revision uint64, status credential.ReplacementStatus) credential.Replacement {
	return credential.Replacement{Revision: revision, Status: status}
}

type streamItem struct {
	replacement credential.Replacement
	err         error
}

// fakeStream is a watch that the test feeds.
type fakeStream struct {
	ctx context.Context
	// entered receives one value for each Recv, before the Recv waits for an item: the holder is then about to wait for the
	// next notification, so that it has applied every one it was given before.
	entered chan struct{}
	items   chan streamItem
	closed  chan struct{}
	once    sync.Once
	// parked is whether the test has seen the holder wait for the next notification, and has not given it one since.
	parked bool
}

func (s *fakeStream) Recv() (credential.Replacement, error) {
	select {
	case s.entered <- struct{}{}:
	case <-s.ctx.Done():
		return credential.Replacement{}, s.ctx.Err()
	case <-s.closed:
		return credential.Replacement{}, io.EOF
	}
	select {
	case item := <-s.items:
		return item.replacement, item.err
	case <-s.ctx.Done():
		return credential.Replacement{}, s.ctx.Err()
	case <-s.closed:
		return credential.Replacement{}, io.EOF
	}
}

func (s *fakeStream) Close() error {
	s.once.Do(func() { close(s.closed) })
	return nil
}

// park waits until the holder asks for a notification, unless the test already knows it does. Only the goroutine of
// the test calls it.
func (s *fakeStream) park() {
	if !s.parked {
		<-s.entered
		s.parked = true
	}
}

// next waits until the holder asks for a notification, and gives it this one.
func (s *fakeStream) next(r credential.Replacement) {
	s.park()
	s.parked = false
	s.items <- streamItem{replacement: r}
}

// fail waits until the holder asks for a notification, and ends the stream with err.
func (s *fakeStream) fail(err error) {
	s.park()
	s.parked = false
	s.items <- streamItem{err: err}
}

// settled waits until the holder asks for a notification again: it has applied everything it was given.
func (s *fakeStream) settled() { s.park() }

type invalidation struct {
	handle   string
	revision uint64
	reason   credential.RejectionReason
}

// fakeSource is a source of credentials that a test scripts.
type fakeSource struct {
	// get answers the call-th Get (from 1). It returns a fresh lease every time: the caller wipes what it is given.
	get func(call int) (credential.Lease, error)
	// watch, when set, answers a Watch; the default opens a fakeStream.
	watch func(ctx context.Context) (credential.ReplacementStream, error)
	// invalidate, when set, answers an Invalidate instead of the default, which records it.
	invalidate func(ctx context.Context, lease credential.Lease, reason credential.RejectionReason) error

	gets, watches atomic.Int32

	opened chan *fakeStream
	// reported receives one value after every Invalidate has been recorded.
	reported chan struct{}

	mu            sync.Mutex
	invalidations []invalidation
}

func newFakeSource(get func(call int) (credential.Lease, error)) *fakeSource {
	return &fakeSource{get: get, opened: make(chan *fakeStream, 8), reported: make(chan struct{}, 64)}
}

// serving is a source that serves the secrets in order, one revision for each Get: revision n holds secrets[n-1].
// The last secret is served again for any later Get.
func serving(secrets ...string) *fakeSource {
	return newFakeSource(func(call int) (credential.Lease, error) {
		n := min(call, len(secrets))
		return leaseOf(uint64(n), secrets[n-1]), nil
	})
}

func (f *fakeSource) Get(context.Context) (credential.Lease, error) {
	return f.get(int(f.gets.Add(1)))
}

func (f *fakeSource) Watch(ctx context.Context) (credential.ReplacementStream, error) {
	f.watches.Add(1)
	if f.watch != nil {
		return f.watch(ctx)
	}
	stream := &fakeStream{ctx: ctx, entered: make(chan struct{}), items: make(chan streamItem), closed: make(chan struct{})}
	f.opened <- stream
	return stream, nil
}

func (f *fakeSource) Invalidate(ctx context.Context, lease credential.Lease, reason credential.RejectionReason) error {
	if f.invalidate != nil {
		return f.invalidate(ctx, lease, reason)
	}
	f.mu.Lock()
	f.invalidations = append(f.invalidations, invalidation{handle: string(lease.Handle), revision: lease.Revision, reason: reason})
	f.mu.Unlock()
	f.reported <- struct{}{}
	return nil
}

func (f *fakeSource) reports() []invalidation {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]invalidation(nil), f.invalidations...)
}

// begin starts a holder on source as a start does, and answers its first notification with first. It returns the
// holder and the stream of its watch, which is parked in its first Recv of the loop when begin returns.
func begin(t *testing.T, source *fakeSource, first credential.Replacement) (*Bearer, *fakeStream) {
	t.Helper()
	var b *Bearer
	var err error
	done := make(chan struct{})
	go func() {
		defer close(done)
		b, err = follow(t.Context(), source, SlotAccess, logging.NewNop())
	}()
	stream := <-source.opened
	stream.next(first)
	<-done
	require.NoError(t, err)
	require.NotNil(t, b)
	t.Cleanup(b.Close)
	return b, stream
}

// fakeAPI is the API server of a test: the base transport of the round trippers. It records the Authorization header of
// every request that reaches it.
type fakeAPI struct {
	// respond, when set, answers the call-th request that reaches the server (from 1). It returns a status, or an error, which
	// is a failure of the transport.
	respond func(call int, req *http.Request) (int, error)

	idle atomic.Int32

	mu   sync.Mutex
	seen []string
}

func (a *fakeAPI) RoundTrip(req *http.Request) (*http.Response, error) {
	a.mu.Lock()
	a.seen = append(a.seen, req.Header.Get("Authorization"))
	call := len(a.seen)
	a.mu.Unlock()
	status := http.StatusOK
	if a.respond != nil {
		var err error
		if status, err = a.respond(call, req); err != nil {
			return nil, err
		}
	}
	return &http.Response{StatusCode: status, Body: http.NoBody, Header: http.Header{}, Request: req}, nil
}

func (a *fakeAPI) CloseIdleConnections() { a.idle.Add(1) }

// authorizations are the Authorization headers of the requests that have reached the server, in order.
func (a *fakeAPI) authorizations() []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return append([]string(nil), a.seen...)
}

// get makes one request through the holder to the server, and returns its status, or the error of the transport.
func get(b *Bearer, api http.RoundTripper) (int, error) {
	client := &http.Client{Transport: b.Wrap(api)}
	response, err := client.Get("https://cluster.invalid/version")
	if err != nil {
		return 0, err
	}
	_ = response.Body.Close()
	return response.StatusCode, nil
}
