package credentials

import (
	"context"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"

	"github.com/omniview/kubernetes/pkg/utils/tie"
	"github.com/omniviewdev/plugin-sdk/pkg/credential"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// recordedBody is the body of an answer that says when it was closed.
type recordedBody struct {
	*io.PipeReader
	closed chan struct{}
	once   sync.Once
}

func (b *recordedBody) Close() error {
	b.once.Do(func() { close(b.closed) })
	return b.PipeReader.Close()
}

// requireClosed asserts, without waiting for anything, that the body was closed. Every drop is applied before the barrier that the test
// waits on returns, so that a stream that the drop did not end shows here, at once, and not as a test that never finishes.
func requireClosed(t *testing.T, closed <-chan struct{}, why string) {
	t.Helper()
	select {
	case <-closed:
	default:
		t.Fatal(why)
	}
}

func requireOpen(t *testing.T, closed <-chan struct{}, why string) {
	t.Helper()
	select {
	case <-closed:
		t.Fatal(why)
	default:
	}
}

// streamingAPI is an API server whose every answer is a stream: it answers at once, with a body that the test feeds, and that ends
// when the client closes it.
type streamingAPI struct {
	mu     sync.Mutex
	seen   []string
	bodies []*recordedBody
	writes []*io.PipeWriter
}

func (a *streamingAPI) RoundTrip(req *http.Request) (*http.Response, error) {
	reader, writer := io.Pipe()
	body := &recordedBody{PipeReader: reader, closed: make(chan struct{})}
	a.mu.Lock()
	a.seen = append(a.seen, req.Header.Get("Authorization"))
	a.bodies = append(a.bodies, body)
	a.writes = append(a.writes, writer)
	a.mu.Unlock()
	return &http.Response{StatusCode: http.StatusOK, Body: body, Header: http.Header{}, Request: req}, nil
}

func (a *streamingAPI) authorizations() []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return append([]string(nil), a.seen...)
}

// openStreamOf is a stream that was opened through the holder, and has delivered its first byte.
type openStreamOf struct {
	body   io.ReadCloser
	writer *io.PipeWriter
	closed <-chan struct{}
}

func openStream(t *testing.T, b *Bearer, api *streamingAPI) *openStreamOf {
	t.Helper()
	response, err := (&http.Client{Transport: b.Wrap(api)}).Get("https://cluster.invalid/watch")
	require.NoError(t, err)
	api.mu.Lock()
	s := &openStreamOf{body: response.Body, writer: api.writes[len(api.writes)-1], closed: api.bodies[len(api.bodies)-1].closed}
	api.mu.Unlock()
	delivered := make(chan struct{})
	go func() {
		_, _ = s.writer.Write([]byte("a"))
		close(delivered)
	}()
	_, err = io.ReadFull(s.body, make([]byte, 1))
	require.NoError(t, err, "a stream delivers while its credential is held")
	<-delivered
	return s
}

// wait starts a read of the next byte of the stream, and returns what it ends with.
func (s *openStreamOf) wait() <-chan error {
	ended := make(chan error, 1)
	go func() {
		_, err := s.body.Read(make([]byte, 1))
		ended <- err
	}()
	return ended
}

// deliver gives the stream a byte and reads it.
func (s *openStreamOf) deliver(t *testing.T) {
	t.Helper()
	go func() { _, _ = s.writer.Write([]byte("b")) }()
	_, err := io.ReadFull(s.body, make([]byte, 1))
	require.NoError(t, err, "the stream is still open")
}

func TestADropEndsTheStreamsOpenedUnderTheCredentialAndNothingMoreIsSentWithIt(t *testing.T) {
	source := serving("token-one")
	b, stream := begin(t, source, active(1))
	api := &streamingAPI{}
	first, second := openStream(t, b, api), openStream(t, b, api)
	ended := []<-chan error{first.wait(), second.wait()}

	stream.next(replacement(2, credential.StatusRevoked)) // The host withdraws the credential.
	stream.settled()                                      // The holder has applied it: its drop has returned.

	requireClosed(t, first.closed, "the first stream was not closed before the drop returned")
	requireClosed(t, second.closed, "the second stream was not closed before the drop returned")
	for _, end := range ended {
		require.Error(t, <-end, "a read that waited on a stream ended with the credential")
	}
	_, err := (&http.Client{Transport: b.Wrap(api)}).Get("https://cluster.invalid/watch")
	requireUnauthorized(t, err)
	assert.Equal(t, []string{"Bearer token-one", "Bearer token-one"}, api.authorizations(), "nothing was sent with the token after the drop")
}

func TestEveryStatusThatEndsTheCredentialsUseEndsItsStreams(t *testing.T) {
	for _, status := range []credential.ReplacementStatus{
		credential.StatusUnbound, credential.StatusNeedsInteraction, credential.StatusExpired, credential.StatusRevoking,
		credential.StatusRevoked, credential.StatusRevokeUnverified, credential.ReplacementStatus("a status of a later host"),
	} {
		t.Run(string(status), func(t *testing.T) {
			b, stream := begin(t, serving("token-one"), active(1))
			api := &streamingAPI{}
			opened := openStream(t, b, api)
			ended := opened.wait()

			stream.next(replacement(2, status))
			stream.settled()

			requireClosed(t, opened.closed, "the stream was not closed before the drop returned")
			require.Error(t, <-ended)
		})
	}
}

func TestEveryStatusThatLeavesTheCredentialInUseLeavesItsStreamsOpen(t *testing.T) {
	for _, status := range []credential.ReplacementStatus{credential.StatusIssuing, credential.StatusPendingApproval, credential.StatusRefreshing} {
		t.Run(string(status), func(t *testing.T) {
			b, stream := begin(t, serving("token-one"), active(1))
			opened := openStream(t, b, &streamingAPI{})

			stream.next(replacement(2, status))
			stream.settled()

			requireOpen(t, opened.closed, "a status on the way to a credential ended a stream")
		})
	}
}

func TestARotationDoesNotEndTheStreamsOpenedUnderTheCredentialBeforeIt(t *testing.T) {
	source := serving("token-one", "token-two")
	b, stream := begin(t, source, active(1))
	api := &streamingAPI{}
	opened := openStream(t, b, api)
	scope, endScope := b.Scope(t.Context())
	defer endScope()

	stream.next(active(2)) // The host rotates the credential.
	stream.settled()

	requireOpen(t, opened.closed, "a rotation ended a stream")
	require.NoError(t, scope.Err(), "and a scope")
	opened.deliver(t) // The stream goes on with the token it was opened with, until it ends of itself: that is its bound.
	status, err := get(b, &fakeAPI{})
	require.NoError(t, err)
	assert.Equal(t, http.StatusOK, status)

	ended := opened.wait()
	stream.next(replacement(3, credential.StatusRevoked)) // A later drop ends it all the same.
	stream.settled()
	requireClosed(t, opened.closed, "a drop after a rotation did not end the stream that was opened before it")
	require.ErrorIs(t, scope.Err(), context.Canceled)
	require.Error(t, <-ended)
}

func TestAStreamThatEndedOfItselfLeavesNothingToEnd(t *testing.T) {
	b, stream := begin(t, serving("token-one"), active(1))
	api := &streamingAPI{}
	opened := openStream(t, b, api)
	require.NoError(t, opened.body.Close())
	b.mu.RLock()
	life := b.life
	b.mu.RUnlock()
	life.mu.Lock()
	registered := len(life.live)
	life.mu.Unlock()
	assert.Zero(t, registered, "a closed body leaves the credential's lifetime")

	stream.next(replacement(2, credential.StatusRevoked))
	stream.settled()
}

// heldAPI is an API server that answers a request when the test lets it.
type heldAPI struct {
	arrived chan struct{}
	release chan struct{}
}

func (a *heldAPI) RoundTrip(req *http.Request) (*http.Response, error) {
	a.arrived <- struct{}{}
	<-a.release
	return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader("answer")), Header: http.Header{}, Request: req}, nil
}

func TestAnAnswerThatArrivesAfterTheDropIsNotServed(t *testing.T) {
	b, stream := begin(t, serving("token-one"), active(1))
	api := &heldAPI{arrived: make(chan struct{}), release: make(chan struct{})}
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPatch, "https://cluster.invalid/apis/apps/v1/namespaces/ns/deployments/work", nil)
	require.NoError(t, err)
	result := make(chan error, 1)
	go func() {
		_, err := (&http.Client{Transport: b.Wrap(api)}).Do(req)
		result <- err
	}()
	<-api.arrived // The request was sent with the token, and is with the server.

	stream.next(replacement(2, credential.StatusExpired))
	stream.settled()
	close(api.release)

	err = <-result
	requireUnauthorized(t, err)
	assert.False(t, tie.RequestRefused(err), "a discarded response does not prove the write was never sent")
}

func TestAScopeEndsWithTheCredentialAndNotWithARotation(t *testing.T) {
	source := serving("token-one", "token-two")
	b, stream := begin(t, source, active(1))
	ctx, end := b.Scope(t.Context())
	defer end()

	stream.next(active(2))
	stream.settled()
	require.NoError(t, ctx.Err(), "a rotation does not end it")

	stream.next(replacement(3, credential.StatusNeedsInteraction))
	stream.settled()
	require.ErrorIs(t, ctx.Err(), context.Canceled, "the drop ended it before the drop returned")
}

func TestAScopeEndsWithItsParentAndWithTheHolder(t *testing.T) {
	b, _ := begin(t, serving("token-one"), active(1))
	parent, endParent := context.WithCancel(t.Context())
	ctx, end := b.Scope(parent)
	defer end()
	endParent()
	require.ErrorIs(t, ctx.Err(), context.Canceled)

	opened, endOpened := b.Scope(t.Context())
	defer endOpened()
	b.Close()
	require.ErrorIs(t, opened.Err(), context.Canceled, "closing the holder ends what was opened under its credential")
}

// A stream that is opened while no credential is held is refused at once, and a credential that the host serves later is not one that it was
// opened under: the next drop would not end it.
func TestAScopeTakenWhileNoCredentialIsHeldIsRefusedAtOnceAndStaysEndedWhenANewOneIsServed(t *testing.T) {
	source := serving("token-one", "token-two")
	b, stream := begin(t, source, active(1))
	stream.next(replacement(2, credential.StatusNeedsInteraction))
	stream.settled()

	ctx, end := b.Scope(t.Context())
	defer end()

	require.ErrorIs(t, ctx.Err(), context.Canceled, "nothing is opened under a credential that is not held")
	api := &fakeAPI{}
	_, err := get(b, api)
	requireUnauthorized(t, err)
	assert.Empty(t, api.authorizations(), "and nothing was sent")

	stream.next(active(3)) // The user enters the credential again, and the host serves it.
	stream.settled()
	require.ErrorIs(t, ctx.Err(), context.Canceled, "the scope that was refused is not revived by the credential that came after it")
	fresh, endFresh := b.Scope(t.Context())
	defer endFresh()
	require.NoError(t, fresh.Err(), "a stream opened under the new credential has its own lifetime")
}

func TestWhatWasOpenedUnderADroppedCredentialStaysEndedWhenANewOneIsServed(t *testing.T) {
	source := serving("token-one", "token-two")
	b, stream := begin(t, source, active(1))
	old, endOld := b.Scope(t.Context())
	defer endOld()
	stream.next(replacement(2, credential.StatusRevoked))
	stream.settled()
	require.Error(t, old.Err())

	stream.next(active(3)) // The host serves a credential again.
	stream.settled()
	fresh, endFresh := b.Scope(t.Context())
	defer endFresh()

	require.NoError(t, fresh.Err(), "a stream opened under the new credential has its own lifetime")
	assert.Error(t, old.Err(), "and the old one stays ended")
	api := &fakeAPI{}
	status, err := get(b, api)
	require.NoError(t, err)
	assert.Equal(t, http.StatusOK, status)
	assert.Equal(t, []string{"Bearer token-two"}, api.authorizations())
}
