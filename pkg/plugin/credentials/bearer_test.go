package credentials

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"sync"
	"testing"
	"testing/synctest"

	logging "github.com/omniviewdev/plugin-sdk/log"
	"github.com/omniviewdev/plugin-sdk/pkg/credential"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	utilnet "k8s.io/apimachinery/pkg/util/net"

	"github.com/omniview/kubernetes/pkg/utils/tie"
)

// secretOf is the token bytes that the holder keeps. The holder keeps the only copy; a test that looks at them takes the
// lock the holder takes.
func secretOf(b *Bearer) []byte {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.held.secret
}

func zeros(n int) []byte { return make([]byte, n) }

func requireUnauthorized(t *testing.T, err error) {
	t.Helper()
	require.Error(t, err)
	assert.Equal(t, "UNAUTHORIZED", resourcev2.ErrorCode(err))
}

func TestTheTokenIsSentWithEveryRequestAndTheHostIsAskedForItOnce(t *testing.T) {
	source := serving("token-one")
	b, _ := begin(t, source, active(1))
	api := &fakeAPI{}

	for range 10 {
		code, err := get(b, api)
		require.NoError(t, err)
		require.Equal(t, http.StatusOK, code)
	}

	assert.Equal(t, slices.Repeat([]string{"Bearer token-one"}, 10), api.authorizations())
	assert.EqualValues(t, 1, source.gets.Load(), "one Get for ten requests")
	assert.EqualValues(t, 1, source.watches.Load())
}

func TestARotationReplacesTheTokenWithoutARestartAndWipesTheOldOne(t *testing.T) {
	source := serving("token-one", "token-two")
	b, stream := begin(t, source, active(1))
	api := &fakeAPI{}

	_, err := get(b, api)
	require.NoError(t, err)
	old := secretOf(b)
	require.Equal(t, "token-one", string(old))

	stream.next(active(2))
	stream.settled()

	_, err = get(b, api)
	require.NoError(t, err)
	assert.Equal(t, []string{"Bearer token-one", "Bearer token-two"}, api.authorizations())
	assert.Equal(t, zeros(len("token-one")), old, "the bytes of the replaced token are wiped")
	assert.EqualValues(t, 2, source.gets.Load())
}

func TestANotificationOfARevisionTheHolderHasAlreadyCostsNoCall(t *testing.T) {
	source := serving("token-one", "token-two")
	b, stream := begin(t, source, active(1))

	stream.next(active(1))
	stream.next(replacement(1, credential.StatusRefreshing))
	stream.settled()

	assert.EqualValues(t, 1, source.gets.Load())
	assert.Equal(t, "token-one", string(secretOf(b)))
}

func TestAStatusThatEndsTheCredentialsUseDropsTheTokenAndNothingMoreIsSentUntilTheHostServesANewOne(t *testing.T) {
	statuses := []credential.ReplacementStatus{
		credential.StatusUnbound, credential.StatusNeedsInteraction, credential.StatusExpired, credential.StatusRevoking,
		credential.StatusRevoked, credential.StatusRevokeUnverified, "NOT_A_STATUS",
	}
	for _, ended := range statuses {
		t.Run(string(ended), func(t *testing.T) {
			source := serving("token-one", "token-two")
			b, stream := begin(t, source, active(1))
			api := &fakeAPI{}
			old := secretOf(b)

			stream.next(replacement(2, ended))
			stream.settled()

			_, err := get(b, api)
			requireUnauthorized(t, err)
			assert.Empty(t, api.authorizations(), "nothing reached the server")
			assert.Equal(t, zeros(len("token-one")), old, "the dropped token is wiped")
			assert.EqualValues(t, 1, source.gets.Load(), "a dropped credential costs no call")

			// The user enters the credential again: a higher active revision serves the connection again, with no restart.
			stream.next(active(3))
			stream.settled()
			code, err := get(b, api)
			require.NoError(t, err)
			assert.Equal(t, http.StatusOK, code)
			assert.Equal(t, []string{"Bearer token-two"}, api.authorizations())
		})
	}
}

func TestAStatusOnTheWayToAnActiveRevisionLeavesTheToken(t *testing.T) {
	for _, transitional := range []credential.ReplacementStatus{credential.StatusIssuing, credential.StatusPendingApproval, credential.StatusRefreshing} {
		t.Run(string(transitional), func(t *testing.T) {
			source := serving("token-one")
			b, stream := begin(t, source, active(1))
			api := &fakeAPI{}

			stream.next(replacement(2, transitional))
			stream.settled()

			code, err := get(b, api)
			require.NoError(t, err)
			assert.Equal(t, http.StatusOK, code)
			assert.Equal(t, []string{"Bearer token-one"}, api.authorizations())
		})
	}
}

func TestTheEndOfTheWatchDropsTheTokenAndTheWatchIsNotOpenedAgain(t *testing.T) {
	ends := map[string]error{
		"source retired":    credential.ErrSourceRetired,
		"permission denied": status.Error(codes.PermissionDenied, ""),
		"unauthenticated":   status.Error(codes.Unauthenticated, ""),
		"data loss":         status.Error(codes.DataLoss, ""),
		"unavailable":       status.Error(codes.Unavailable, ""),
		"clean end":         io.EOF,
	}
	for name, end := range ends {
		t.Run(name, func(t *testing.T) {
			source := serving("token-one")
			b, stream := begin(t, source, active(1))
			api := &fakeAPI{}
			old := secretOf(b)

			stream.fail(end)
			<-b.stopped

			_, err := get(b, api)
			requireUnauthorized(t, err)
			assert.Empty(t, api.authorizations())
			assert.Equal(t, zeros(len("token-one")), old)
			assert.EqualValues(t, 1, source.watches.Load(), "a source that is gone is not watched again")
		})
	}
}

func TestAWatchTheHostEndsForOverflowIsOpenedAgainAndTheCurrentRevisionIsServed(t *testing.T) {
	source := serving("token-one", "token-two")
	b, first := begin(t, source, active(1))
	api := &fakeAPI{}

	first.fail(status.Error(codes.ResourceExhausted, ""))
	second := <-source.opened
	second.next(active(2)) // The revision that was missed while the stream was overflowing.
	second.settled()

	code, err := get(b, api)
	require.NoError(t, err)
	assert.Equal(t, http.StatusOK, code)
	assert.Equal(t, []string{"Bearer token-two"}, api.authorizations())
	assert.EqualValues(t, 2, source.watches.Load())
}

func TestAWatchThatOverflowsAgainAndAgainIsGivenUp(t *testing.T) {
	source := serving("token-one")
	b, stream := begin(t, source, active(1))
	api := &fakeAPI{}

	for range resubscribeLimit {
		stream.fail(status.Error(codes.ResourceExhausted, ""))
		stream = <-source.opened
	}
	stream.fail(status.Error(codes.ResourceExhausted, ""))
	<-b.stopped

	_, err := get(b, api)
	requireUnauthorized(t, err)
	assert.Empty(t, api.authorizations())
	assert.EqualValues(t, 1+resubscribeLimit, source.watches.Load())
}

func TestAWatchThatCannotBeOpenedAgainDropsTheToken(t *testing.T) {
	source := serving("token-one")
	first := true
	source.watch = func(ctx context.Context) (credential.ReplacementStream, error) {
		if !first {
			return nil, status.Error(codes.PermissionDenied, "")
		}
		first = false
		stream := &fakeStream{ctx: ctx, entered: make(chan struct{}), items: make(chan streamItem), closed: make(chan struct{})}
		source.opened <- stream
		return stream, nil
	}
	b, stream := begin(t, source, active(1))

	stream.fail(status.Error(codes.ResourceExhausted, ""))
	<-b.stopped

	_, err := get(b, &fakeAPI{})
	requireUnauthorized(t, err)
}

func TestARevisionThatCannotBeFetchedDropsTheTokenAndTheWatchGoesOn(t *testing.T) {
	failures := map[string]error{
		"interaction required": &credential.FailureError{Kind: credential.ErrInteractionRequired, Slot: SlotAccess},
		"credential required":  &credential.FailureError{Kind: credential.ErrCredentialRequired, Slot: SlotAccess},
		"access required":      &credential.FailureError{Kind: credential.ErrAccessRequired, Slot: SlotAccess},
		"lease expired":        credential.ErrLeaseExpired,
		"unavailable":          status.Error(codes.Unavailable, ""),
	}
	for name, failure := range failures {
		t.Run(name, func(t *testing.T) {
			source := newFakeSource(func(call int) (credential.Lease, error) {
				switch call {
				case 1:
					return leaseOf(1, "token-one"), nil
				case 2:
					return credential.Lease{}, failure
				default:
					return leaseOf(3, "token-three"), nil
				}
			})
			b, stream := begin(t, source, active(1))
			api := &fakeAPI{}
			old := secretOf(b)

			stream.next(active(2))
			stream.settled()

			_, err := get(b, api)
			requireUnauthorized(t, err)
			assert.Equal(t, zeros(len("token-one")), old, "the revision the host replaced is not gone on with")
			assert.Empty(t, api.authorizations())

			stream.next(active(3))
			stream.settled()
			_, err = get(b, api)
			require.NoError(t, err)
			assert.Equal(t, []string{"Bearer token-three"}, api.authorizations(), "the watch went on")
		})
	}
}

func TestTheSecond401OfARevisionReportsItOnceAndTheFirstReportsNothing(t *testing.T) {
	source := serving("token-one")
	b, _ := begin(t, source, active(1))
	api := &fakeAPI{respond: func(int, *http.Request) (int, error) { return http.StatusUnauthorized, nil }}

	code, err := get(b, api)
	require.NoError(t, err)
	require.Equal(t, http.StatusUnauthorized, code, "the response is returned unchanged")
	b.reports.Wait() // A report that the 401 started has finished, so that the assertion cannot be made before it.
	assert.Empty(t, source.reports(), "one 401 may be transient")

	_, err = get(b, api)
	require.NoError(t, err)
	<-source.reported
	for range 5 {
		_, err = get(b, api)
		require.NoError(t, err)
	}
	b.Close() // Awaits a report that is on its way.

	assert.Equal(t, []invalidation{{handle: "handle-1", revision: 1, reason: credential.TargetRejected}}, source.reports(),
		"one report of the current revision, whatever the number of 401 answers")
}

func TestA403AndATransportErrorAreNeverReported(t *testing.T) {
	source := serving("token-one")
	b, _ := begin(t, source, active(1))
	api := &fakeAPI{respond: func(call int, _ *http.Request) (int, error) {
		if call%2 == 0 {
			return 0, errors.New("connection refused")
		}
		return http.StatusForbidden, nil
	}}

	for range 10 {
		_, _ = get(b, api)
	}
	b.Close()

	assert.Empty(t, source.reports())
}

func TestASuccessfulRequestClearsTheFirstStrike(t *testing.T) {
	source := serving("token-one")
	b, _ := begin(t, source, active(1))
	answers := []int{http.StatusUnauthorized, http.StatusOK, http.StatusUnauthorized}
	api := &fakeAPI{respond: func(call int, _ *http.Request) (int, error) {
		if call <= len(answers) {
			return answers[call-1], nil
		}
		return http.StatusUnauthorized, nil
	}}

	for range answers {
		_, err := get(b, api)
		require.NoError(t, err)
	}
	b.reports.Wait() // A report that the second 401 started has finished.
	assert.Empty(t, source.reports(), "401, 200, 401 is not two 401 answers of a token that is rejected")

	_, err := get(b, api)
	require.NoError(t, err)
	<-source.reported
	assert.Len(t, source.reports(), 1)
}

func TestA401ForARevisionThatWasReplacedReportsNothingOnTheNewOne(t *testing.T) {
	source := serving("token-one", "token-two")
	b, stream := begin(t, source, active(1))

	release := make(chan struct{})
	arrived := make(chan struct{}, 2)
	api := &fakeAPI{respond: func(call int, _ *http.Request) (int, error) {
		if call <= 2 {
			arrived <- struct{}{}
			<-release
		}
		return http.StatusUnauthorized, nil
	}}
	var requests sync.WaitGroup
	for range 2 {
		requests.Add(1)
		go func() {
			defer requests.Done()
			_, _ = get(b, api)
		}()
	}
	<-arrived
	<-arrived // Both requests carry the first revision and are with the server.
	stream.next(active(2))
	stream.settled()
	close(release)
	requests.Wait()  // Two 401 answers, for a revision that is not the current one.
	b.reports.Wait() // A report that either of them started has finished.
	assert.Empty(t, source.reports())

	_, err := get(b, api)
	require.NoError(t, err)
	b.reports.Wait()
	assert.Empty(t, source.reports(), "the first 401 of the new revision is its first")
	_, err = get(b, api)
	require.NoError(t, err)
	<-source.reported

	assert.Equal(t, []invalidation{{handle: "handle-2", revision: 2, reason: credential.TargetRejected}}, source.reports(),
		"the report is of the revision that was rejected, and no other")
}

func TestManyRequestsThatAreRejectedAtOnceReportOnce(t *testing.T) {
	source := serving("token-one")
	b, _ := begin(t, source, active(1))
	api := &fakeAPI{respond: func(int, *http.Request) (int, error) { return http.StatusUnauthorized, nil }}

	var requests sync.WaitGroup
	for range 32 {
		requests.Add(1)
		go func() {
			defer requests.Done()
			_, _ = get(b, api)
		}()
	}
	requests.Wait()
	<-source.reported
	b.Close()

	assert.Len(t, source.reports(), 1)
}

func TestACredentialTheHostReportsAsNeedingInteractionAfterTheReportIsDropped(t *testing.T) {
	source := serving("token-one")
	b, stream := begin(t, source, active(1))
	api := &fakeAPI{respond: func(int, *http.Request) (int, error) { return http.StatusUnauthorized, nil }}
	for range rejectionStrikes {
		_, err := get(b, api)
		require.NoError(t, err)
	}
	<-source.reported

	stream.next(replacement(2, credential.StatusNeedsInteraction)) // What the host does with a rejected credential.
	stream.settled()

	before := len(api.authorizations())
	_, err := get(b, api)
	requireUnauthorized(t, err)
	assert.Len(t, api.authorizations(), before, "a rejected credential is not sent again")
}

func TestAnUpgradeRequestIsAuthenticatedAndItsResponseIsReturnedUntouched(t *testing.T) {
	source := serving("token-one")
	b, _ := begin(t, source, active(1))
	switching := &http.Response{StatusCode: http.StatusSwitchingProtocols, Header: http.Header{}, Body: &duplexBody{}}
	base := roundTripperFunc(func(req *http.Request) (*http.Response, error) {
		assert.Equal(t, "Bearer token-one", req.Header.Get("Authorization"))
		assert.Equal(t, "SPDY/3.1", req.Header.Get("Upgrade"))
		return switching, nil
	})
	request, err := http.NewRequest(http.MethodPost, "https://cluster.invalid/api/v1/namespaces/default/pods/p/exec", nil)
	require.NoError(t, err)
	request.Header.Set("Connection", "Upgrade")
	request.Header.Set("Upgrade", "SPDY/3.1")
	request = request.WithContext(tie.Mark(t.Context(), tie.Session{Connection: "connection", Holder: b})) // a stream runs in the scope of the credential (Scope)

	response, err := b.Wrap(base).RoundTrip(request)

	require.NoError(t, err)
	assert.Same(t, switching, response, "the response is the transport's own")
	assert.Same(t, switching.Body, response.Body, "and so is its body, which an upgrade needs to write to")
	assert.Empty(t, request.Header.Get("Authorization"), "the request of the caller is not changed")
}

type duplexBody struct{ io.ReadWriteCloser }

type roundTripperFunc func(*http.Request) (*http.Response, error)

func (f roundTripperFunc) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func TestARequestThatIsNotOverTLSIsRefusedBeforeAnythingIsSent(t *testing.T) {
	source := serving("token-one")
	b, _ := begin(t, source, active(1))
	api := &fakeAPI{}
	body := &closedBody{}
	request, err := http.NewRequest(http.MethodPost, "http://cluster.invalid/api", body)
	require.NoError(t, err)

	response, err := b.Wrap(api).RoundTrip(request)

	require.Nil(t, response)
	assert.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
	assert.Empty(t, api.authorizations(), "the token is never sent in the clear")
	assert.True(t, body.closed, "a round tripper closes the body of a request it does not send")
}

type closedBody struct {
	io.Reader
	closed bool
}

func (b *closedBody) Close() error { b.closed = true; return nil }

func TestARequestTheHolderCannotAuthenticateIsRefusedBeforeAnythingIsSent(t *testing.T) {
	source := serving("token-one")
	b, stream := begin(t, source, active(1))
	stream.next(replacement(2, credential.StatusUnbound))
	stream.settled()
	api := &fakeAPI{}
	body := &closedBody{}
	request, err := http.NewRequest(http.MethodPost, "https://cluster.invalid/api", body)
	require.NoError(t, err)

	response, err := b.Wrap(api).RoundTrip(request)

	require.Nil(t, response)
	requireUnauthorized(t, err)
	assert.True(t, tie.RequestRefused(err), "local credential refusal proves the write was not sent")
	assert.Empty(t, api.authorizations())
	assert.True(t, body.closed)
}

func TestClientGoReachesTheTransportThatOwnsTheConnectionsThroughTheWrapper(t *testing.T) {
	source := serving("token-one")
	b, _ := begin(t, source, active(1))
	api := &fakeAPI{}

	utilnet.CloseIdleConnectionsFor(b.Wrap(api))

	assert.EqualValues(t, 1, api.idle.Load())
}

func TestATokenThatCannotBeSentInAHeaderFailsTheStartAndIsWiped(t *testing.T) {
	for name, secret := range map[string]string{"space": "to ken", "newline": "token\nInjected: yes", "control": "tok\x00en", "non-ASCII": "tøken", "empty": ""} {
		t.Run(name, func(t *testing.T) {
			bytes := []byte(secret)
			source := newFakeSource(func(int) (credential.Lease, error) {
				lease := leaseOf(1, "")
				lease.Material = credential.Bearer(bytes)
				return lease, nil
			})

			b, err := follow(t.Context(), source, SlotAccess, logging.NewNop())

			require.ErrorIs(t, err, credential.ErrInvalidMaterial)
			assert.Nil(t, b)
			assert.Equal(t, zeros(len(bytes)), bytes, "the bytes of a token that is not used are wiped")
			assert.EqualValues(t, 0, source.watches.Load(), "no watch is opened for a credential that cannot be used")
		})
	}
}

func TestAStartWhoseGetFailsFailsWithThatFailureAndOpensNoWatch(t *testing.T) {
	failures := map[string]error{
		"interaction required": &credential.FailureError{Kind: credential.ErrInteractionRequired, Slot: SlotAccess},
		"credential required":  &credential.FailureError{Kind: credential.ErrCredentialRequired, Slot: SlotAccess},
		"access required":      &credential.FailureError{Kind: credential.ErrAccessRequired, Slot: SlotAccess},
		"lease expired":        credential.ErrLeaseExpired,
		"retired":              credential.ErrSourceRetired,
		"unavailable":          status.Error(codes.Unavailable, ""),
		"deadline":             context.DeadlineExceeded,
	}
	for name, failure := range failures {
		t.Run(name, func(t *testing.T) {
			source := newFakeSource(func(int) (credential.Lease, error) { return credential.Lease{}, failure })

			b, err := follow(t.Context(), source, SlotAccess, logging.NewNop())

			require.ErrorIs(t, err, failure)
			assert.Nil(t, b)
			assert.EqualValues(t, 0, source.watches.Load())
		})
	}
}

func TestAStartWhoseWatchCannotBeOpenedFailsAndWipesTheToken(t *testing.T) {
	secret := []byte("token-one")
	source := newFakeSource(func(int) (credential.Lease, error) {
		lease := leaseOf(1, "")
		lease.Material = credential.Bearer(secret)
		return lease, nil
	})
	source.watch = func(context.Context) (credential.ReplacementStream, error) {
		return nil, status.Error(codes.PermissionDenied, "")
	}

	b, err := follow(t.Context(), source, SlotAccess, logging.NewNop())

	require.Error(t, err)
	assert.Equal(t, codes.PermissionDenied, status.Code(err))
	assert.Nil(t, b)
	assert.Equal(t, zeros(len(secret)), secret)
}

func TestAStartWhoseCredentialIsNotActiveWhenTheWatchOpensFailsAsOneThatNeedsInteraction(t *testing.T) {
	secret := []byte("token-one")
	source := newFakeSource(func(int) (credential.Lease, error) {
		lease := leaseOf(1, "")
		lease.Material = credential.Bearer(secret)
		return lease, nil
	})
	var b *Bearer
	var err error
	done := make(chan struct{})
	go func() {
		defer close(done)
		b, err = follow(t.Context(), source, SlotAccess, logging.NewNop())
	}()
	stream := <-source.opened
	stream.next(replacement(2, credential.StatusNeedsInteraction)) // The credential was flagged between the Get and the watch.
	<-done

	require.ErrorIs(t, err, credential.ErrInteractionRequired, "the start fails with the class of a credential that needs the user")
	assert.Nil(t, b)
	assert.Equal(t, zeros(len(secret)), secret)
	select {
	case <-stream.closed:
	default:
		t.Fatal("the stream of the failed start was not closed")
	}
}

func TestAHolderIsNeverPrintedWithItsToken(t *testing.T) {
	secret := []byte("canary-token-value")
	source := newFakeSource(func(int) (credential.Lease, error) {
		lease := leaseOf(1, "")
		lease.Material = credential.Bearer(slices.Clone(secret))
		return lease, nil
	})
	var b *Bearer
	done := make(chan struct{})
	go func() {
		defer close(done)
		b, _ = follow(t.Context(), source, SlotAccess, logging.NewNop())
	}()
	stream := <-source.opened
	stream.next(active(1))
	<-done
	t.Cleanup(b.Close)

	b.mu.RLock()
	held := b.held
	b.mu.RUnlock()
	generation := &Generation{bearer: b}
	for _, value := range []any{b, held, generation} {
		for _, verb := range []string{"%v", "%+v", "%#v", "%s"} {
			assert.NotContains(t, fmt.Sprintf(verb, value), string(secret), "%T printed with %s", value, verb)
		}
	}
}

func TestCloseEndsTheWatchWipesTheTokenAndLeavesNoGoroutine(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		source := serving("token-one")
		b, stream := begin(t, source, active(1))
		api := &fakeAPI{}
		old := secretOf(b)

		b.Close()
		b.Close() // Twice is safe.

		select {
		case <-stream.closed:
		default:
			t.Fatal("Close returned with the stream of the watch open")
		}

		select {
		case <-b.stopped:
		default:
			t.Fatal("Close returned while the watch was running")
		}
		assert.Equal(t, zeros(len("token-one")), old)
		_, err := get(b, api)
		requireUnauthorized(t, err)
		assert.Empty(t, api.authorizations())
		// synctest.Test fails the test if a goroutine of the bubble is left blocked when it returns.
	})
}

func TestCloseAwaitsAReportOnItsWayAndCancelsIt(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		source := serving("token-one")
		inFlight := make(chan struct{})
		source.invalidate = func(ctx context.Context, _ credential.Lease, _ credential.RejectionReason) error {
			close(inFlight)
			<-ctx.Done() // A host that does not answer: the report ends with the holder.
			return ctx.Err()
		}
		b, _ := begin(t, source, active(1))
		api := &fakeAPI{respond: func(int, *http.Request) (int, error) { return http.StatusUnauthorized, nil }}
		for range rejectionStrikes {
			_, err := get(b, api)
			require.NoError(t, err)
		}
		<-inFlight

		b.Close()
		// The report ended with Close, and no goroutine is left: synctest.Test fails the test if one is.
	})
}

func TestRequestsThatRaceWithCloseAreRefusedOnceItHasReturned(t *testing.T) {
	source := serving("token-one")
	b, _ := begin(t, source, active(1))
	closed := make(chan struct{})
	api := &fakeAPI{respond: func(int, *http.Request) (int, error) { return http.StatusUnauthorized, nil }}
	var requests sync.WaitGroup
	for range 16 {
		requests.Add(1)
		go func() {
			defer requests.Done()
			for {
				select {
				case <-closed:
					_, err := get(b, api)
					assert.Equal(t, "UNAUTHORIZED", resourcev2.ErrorCode(err), "a request that starts after Close returned is refused")
					return
				default:
					_, _ = get(b, api)
				}
			}
		}()
	}

	b.Close()
	close(closed)
	requests.Wait()
}
