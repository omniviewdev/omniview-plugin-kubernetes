package credentials

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"sync"
	"testing"
	"time"

	logging "github.com/omniviewdev/plugin-sdk/log"
	"github.com/omniviewdev/plugin-sdk/pkg/credential"
	"github.com/omniviewdev/plugin-sdk/pkg/credential/credentialtest"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/omniview/kubernetes/pkg/pluginid"
)

// These tests run the holder against the SDK's own harness: a real managed client generation, whose source the SDK hands to
// CreateClient, and a scripted host behind it. What they add to the tests of the holder against a source of its own is
// that the SDK's source behaves as the holder takes it to: what the host sees of the plugin is what the harness records.

func bearerLease(secret string, options ...func(*credential.Lease)) credential.Lease {
	lease := credential.Lease{Type: credential.TypeBearer, Expiry: credential.Static(), Material: credential.Bearer([]byte(secret))}
	for _, option := range options {
		option(&lease)
	}
	return lease
}

func mount(t *testing.T, enabled bool) *credentialtest.Harness {
	t.Helper()
	return credentialtest.Mount(t, pluginid.ID, Options(enabled))
}

func bind(t *testing.T, h *credentialtest.Harness, leases ...credential.Lease) {
	t.Helper()
	require.NoError(t, h.Bind(t.Context(), map[string][]credential.Lease{SlotAccess: leases}))
}

// hostCall is a call of the plugin that the host has seen, for the slot, at the revision.
func hostCall(method string, revision uint64) credentialtest.Call {
	return credentialtest.Call{Method: method, Slot: SlotAccess, Revision: revision}
}

// observedSource is the source of a generation, with the points a test waits at: the watch of the holder asks for a
// notification only after it has applied the one before, and a rejection is reported on a goroutine of its own.
type observedSource struct {
	credential.Source

	mu       sync.Mutex
	changed  *sync.Cond
	receives int

	reported chan struct{}
}

func observe(source credential.Source) *observedSource {
	o := &observedSource{Source: source, reported: make(chan struct{}, 16)}
	o.changed = sync.NewCond(&o.mu)
	return o
}

func (o *observedSource) Watch(ctx context.Context) (credential.ReplacementStream, error) {
	stream, err := o.Source.Watch(ctx)
	if err != nil {
		return nil, err
	}
	return &observedStream{ReplacementStream: stream, owner: o}, nil
}

func (o *observedSource) Invalidate(ctx context.Context, lease credential.Lease, reason credential.RejectionReason) error {
	defer func() { o.reported <- struct{}{} }()
	return o.Source.Invalidate(ctx, lease, reason)
}

// waitReceives waits until the watch has asked for a notification n times: the start asks for the current revision, and
// then the loop asks, so that a count of one more than the notifications given means that they are all applied.
func (o *observedSource) waitReceives(n int) {
	o.mu.Lock()
	defer o.mu.Unlock()
	for o.receives < n {
		o.changed.Wait()
	}
}

type observedStream struct {
	credential.ReplacementStream
	owner *observedSource
}

func (s *observedStream) Recv() (credential.Replacement, error) {
	s.owner.mu.Lock()
	s.owner.receives++
	s.owner.changed.Broadcast()
	s.owner.mu.Unlock()
	return s.ReplacementStream.Recv()
}

// startObserved starts a generation of the harness that follows its source as a bound start does, and returns the holder
// and the source it follows. The watch is waiting for its first notification when it returns.
func startObserved(t *testing.T, h *credentialtest.Harness) (*Bearer, *observedSource) {
	t.Helper()
	var b *Bearer
	var source *observedSource
	err := h.Start(t.Context(), func(ctx context.Context) (func(), error) {
		raw, err := credential.SourceFor(ctx, SlotAccess)
		if err != nil {
			return nil, err
		}
		source = observe(raw)
		if b, err = follow(ctx, source, SlotAccess, logging.NewNop()); err != nil {
			return nil, err
		}
		return b.Close, nil
	})
	require.NoError(t, err)
	source.waitReceives(2)
	return b, source
}

func TestTheDeclarationsAreWhatTheSDKAcceptsAndWhatTheHostAttachesSourcesFor(t *testing.T) {
	assert.Equal(t, credential.PluginOpts{Slots: []credential.Slot{{
		Name: "access", Accepts: []string{"core.bearer/v1"}, Title: "Cluster access", Description: SlotAccessDescription,
	}}}, Options(true), "on: the slot, which takes the canonical bearer type, and nothing else")

	off := Options(false)
	assert.Empty(t, off.Slots, "off: no slot, so that the host reads no bindings and attaches no source")
	assert.Empty(t, off.Issuers)
	require.Len(t, off.Types, 1)
	assert.Equal(t, "kubernetes.placeholder/v1", off.Types[0].ID)
	assert.Empty(t, off.Types[0].Fields)
	assert.Empty(t, off.Types[0].Extends)

	for _, enabled := range []bool{true, false} {
		h := mount(t, enabled) // Mount fails the test when the SDK refuses the declarations or the bind.
		assert.Empty(t, h.Calls(), "nothing of the plugin's is called by a bind")
	}
}

func TestWithTheSwitchOffTheHostCanAttachNothing(t *testing.T) {
	h := mount(t, false)

	err := h.Bind(t.Context(), map[string][]credential.Lease{SlotAccess: {bearerLease("token-one")}})

	require.ErrorIs(t, err, credential.ErrNoSourceContext, "a plugin that declares no slot has no source for a host to attach")
	assert.Empty(t, h.Calls())
}

// testServer is the server that the connections of these tests send their requests to, as a kubeconfig states it.
const testServer = "https://api.example.test:6443"

// serverOf is the server of a connection, as the provider says it when the registry asks.
func serverOf(address string) func() (string, error) {
	return func() (string, error) { return address, nil }
}

// neverAsked is the server of a connection that no credential is bound to: the registry does not ask for it, whatever it is.
func neverAsked(t *testing.T) func() (string, error) {
	t.Helper()
	return func() (string, error) {
		t.Error("a connection that no credential is bound to was asked for its server")
		return "", nil
	}
}

func TestAConnectionThatNoCredentialIsBoundToStartsUnbound(t *testing.T) {
	h := mount(t, true)
	var generation *Generation
	var err error

	startErr := h.Start(t.Context(), func(ctx context.Context) (func(), error) {
		generation, err = NewRegistry(true).Open(ctx, "connection", neverAsked(t))
		return func() { _ = generation.Close() }, err
	})

	require.NoError(t, startErr)
	require.NoError(t, err)
	assert.False(t, generation.Bound(), "the slot is declared and no source is attached to it")
	assert.Empty(t, h.Calls(), "an unbound start does not call the host")
}

func TestAContextThatIsNotAStartOfThePluginIsUnbound(t *testing.T) {
	generation, err := NewRegistry(true).Open(t.Context(), "connection", neverAsked(t))

	require.NoError(t, err)
	assert.False(t, generation.Bound())
}

func TestAMistypedSlotNameIsAnErrorAndNeverAnUnboundStart(t *testing.T) {
	h := mount(t, true)
	bind(t, h, bearerLease("token-one"))
	var found *Bearer
	var err error

	startErr := h.Start(t.Context(), func(ctx context.Context) (func(), error) {
		found, _, err = acquire(ctx, "acces", neverAsked(t), logging.NewNop())
		return func() {}, nil
	})

	require.NoError(t, startErr)
	require.ErrorIs(t, err, credential.ErrUnknownSlot)
	assert.Nil(t, found)
	assert.Empty(t, h.Calls(), "no call of the host for a slot that is not declared")
}

func origin(t *testing.T, raw string) credential.Claim {
	t.Helper()
	claim, err := credential.Origin(raw)
	require.NoError(t, err)
	return claim
}

// A bound start tells the host the origin of its server, in the form that the SDK admits, with the Get and the Watch that it opens
// with: the scheme and the host in lower case, and the port written, whatever the kubeconfig spelled.
func TestABoundStartTellsTheHostTheOriginOfItsServerWithEveryCallItMakes(t *testing.T) {
	for server, want := range map[string]string{
		testServer:                         "https://api.example.test:6443",
		"https://API.Example.test:6443":    "https://api.example.test:6443",
		"https://api.example.test":         "https://api.example.test:443",
		"https://[::1]:6443":               "https://[::1]:6443",
		"https://bücher.example.test:6443": "https://xn--bcher-kva.example.test:6443",
	} {
		t.Run(server, func(t *testing.T) {
			h := mount(t, true)
			bind(t, h, bearerLease("token-one"))

			err := h.Start(t.Context(), func(ctx context.Context) (func(), error) {
				generation, err := NewRegistry(true).Open(ctx, "connection", serverOf(server))
				return func() { _ = generation.Close() }, err
			})

			require.NoError(t, err)
			target := []credential.Claim{origin(t, want)}
			assert.Equal(t, [][]credential.Claim{target, target}, h.ReportedTargets(SlotAccess), "the Get of the start, then its Watch")
		})
	}
}

// A bound connection whose server cannot be an origin is never leased its credential, and the reason that it fails with is the same
// for every such server: it names neither the address nor the kubeconfig. A connection that nothing is bound to is not asked.
func TestABoundStartWhoseServerIsNoOriginFailsClosedWithAFixedReasonAndLeasesNothing(t *testing.T) {
	servers := map[string]func() (string, error){
		"an address with a path (a proxy that routes by it)": serverOf("https://rancher.example.test/k8s/clusters/c-canary"),
		"a socket":    serverOf("unix:///var/run/canary.sock"),
		"a user name": serverOf("https://canary:canary@api.example.test:6443"),
		"a query":     serverOf("https://api.example.test:6443?canary=1"),
		"no address":  serverOf(""),
		"a kubeconfig that cannot be read": func() (string, error) {
			return "", errors.New("/home/canary/.kube/config: no such file or directory")
		},
	}
	for name, server := range servers {
		t.Run(name, func(t *testing.T) {
			h := mount(t, true)
			bind(t, h, bearerLease("token-one"))
			var generation *Generation
			var openErr error

			err := h.Start(t.Context(), func(ctx context.Context) (func(), error) {
				generation, openErr = NewRegistry(true).Open(ctx, "connection", server)
				return func() {}, openErr
			})

			require.Error(t, err)
			assert.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
			assert.ErrorIs(t, openErr, errNoTarget, "one reason for all of them")
			assert.NotContains(t, err.Error(), "canary", "and it says nothing of the address, the user or the file")
			assert.Nil(t, generation)
			assert.Empty(t, h.Calls(), "the host was not asked for the credential, and no watch was opened")
		})
	}
}

// A server that refuses to be told, with a reason of its own that it fixed (an error of the SDK's class of resource errors, as the refusal of
// a cluster that a credential is not sent to is), fails the start with that reason as it is, and the credential is not leased. Any other
// failure of the server stays one reason that names nothing of it (errNoTarget).
func TestAServerThatRefusesWithAReasonOfItsOwnFailsTheStartWithThatReasonAndLeasesNothing(t *testing.T) {
	const sentence = "This connection reaches its cluster through a proxy, so it cannot sign in with a stored credential."
	reason := resourcev2.NewError("UNSUPPORTED", sentence)
	for name, tc := range map[string]struct {
		server func() (string, error)
		want   string
	}{
		"the reason":          {server: func() (string, error) { return "", reason }, want: sentence},
		"the reason, wrapped": {server: func() (string, error) { return "", fmt.Errorf("the cluster of the context: %w", reason) }, want: sentence},
		"the reason with an address that is no origin": {
			server: func() (string, error) { return "unix:///canary.sock", reason }, want: sentence,
		},
		"a failure that is none": {
			server: func() (string, error) { return "", errors.New("/home/canary/.kube/config: no such file or directory") }, want: errNoTarget.Error(),
		},
	} {
		t.Run(name, func(t *testing.T) {
			h := mount(t, true)
			bind(t, h, bearerLease("token-one"))
			var generation *Generation
			var openErr error

			err := h.Start(t.Context(), func(ctx context.Context) (func(), error) {
				generation, openErr = NewRegistry(true).Open(ctx, "connection", tc.server)
				return func() {}, openErr
			})

			require.Error(t, err)
			assert.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
			require.Error(t, openErr)
			assert.Contains(t, openErr.Error(), tc.want)
			assert.NotContains(t, openErr.Error(), "canary")
			assert.Nil(t, generation)
			assert.Empty(t, h.Calls(), "the host was not asked for the credential, and no watch was opened")
		})
	}
}

// A host that holds the connection to the server that its credential was approved for serves the start of a connection that still points
// at it.
func TestAHostThatApprovedTheServerOfAConnectionStartsIt(t *testing.T) {
	h := mount(t, true)
	bind(t, h, bearerLease("token-one"))
	require.NoError(t, h.PinTarget(SlotAccess, origin(t, testServer)))
	var generation *Generation

	err := h.Start(t.Context(), func(ctx context.Context) (func(), error) {
		var openErr error
		generation, openErr = NewRegistry(true).Open(ctx, "connection", serverOf(testServer))
		return func() { _ = generation.Close() }, openErr
	})

	require.NoError(t, err)
	require.True(t, generation.Bound())
}

// The same host refuses the start of a connection that was pointed at another server: it does not start, the credential that the host
// leases is not given to it, and what the host was told is the server that the connection points at now.
func TestAHostThatRefusesTheTargetFailsTheStartOfAConnectionThatWasPointedAtAnotherServer(t *testing.T) {
	const elsewhere = "https://elsewhere.example.test:6443"
	h := mount(t, true)
	bind(t, h, bearerLease("token-one"))
	require.NoError(t, h.PinTarget(SlotAccess, origin(t, testServer)))
	var generation *Generation

	err := h.Start(t.Context(), func(ctx context.Context) (func(), error) {
		var openErr error
		generation, openErr = NewRegistry(true).Open(ctx, "connection", serverOf(elsewhere))
		return func() {}, openErr
	})

	require.Error(t, err)
	assert.Equal(t, "FORBIDDEN", resourcev2.ErrorCode(err), "the SDK maps the access that the host requires to the class of a start that is forbidden")
	assert.Nil(t, generation)
	assert.Equal(t, [][]credential.Claim{{origin(t, elsewhere)}}, h.ReportedTargets(SlotAccess), "the Get that was refused told the host the server")
	assert.Zero(t, h.Count(hostCall(credentialtest.MethodWatch, 1)), "no watch for a start that failed")
}

func TestABoundStartGetsTheTokenOnceAndNotForEachRequest(t *testing.T) {
	h := mount(t, true)
	bind(t, h, bearerLease("token-one"))
	b, _ := startObserved(t, h)
	api := &fakeAPI{}

	for range 20 {
		code, err := get(b, api)
		require.NoError(t, err)
		require.Equal(t, http.StatusOK, code)
	}

	assert.Len(t, api.authorizations(), 20)
	for _, header := range api.authorizations() {
		assert.Equal(t, "Bearer token-one", header)
	}
	h.AssertCalls(hostCall(credentialtest.MethodGet, 1), hostCall(credentialtest.MethodWatch, 1))
}

func TestARotationOfTheHostIsServedWithoutARestartAndTheOldBytesAreWiped(t *testing.T) {
	h := mount(t, true)
	bind(t, h, bearerLease("token-one"), bearerLease("token-two"))
	b, source := startObserved(t, h)
	api := &fakeAPI{}
	_, err := get(b, api)
	require.NoError(t, err)
	old := secretOf(b)

	require.NoError(t, h.Rotate(SlotAccess))
	source.waitReceives(3)
	_, err = get(b, api)
	require.NoError(t, err)

	assert.Equal(t, []string{"Bearer token-one", "Bearer token-two"}, api.authorizations())
	assert.Equal(t, zeros(len("token-one")), old)
	h.AssertCalls(hostCall(credentialtest.MethodGet, 1), hostCall(credentialtest.MethodWatch, 1), hostCall(credentialtest.MethodGet, 2))
}

func TestAWithdrawnCredentialIsDroppedAndNothingReachesTheServerAgain(t *testing.T) {
	h := mount(t, true)
	bind(t, h, bearerLease("token-one"))
	b, source := startObserved(t, h)
	api := &fakeAPI{}
	old := secretOf(b)

	require.NoError(t, h.Withdraw(SlotAccess))
	source.waitReceives(3)

	_, err := get(b, api)
	requireUnauthorized(t, err)
	assert.Empty(t, api.authorizations())
	assert.Equal(t, zeros(len("token-one")), old)
	h.AssertCalls(hostCall(credentialtest.MethodGet, 1), hostCall(credentialtest.MethodWatch, 1))
}

func TestACredentialThatExpiresIsDroppedAndNothingReachesTheServerAgain(t *testing.T) {
	h := mount(t, true)
	bind(t, h, bearerLease("token-one", func(l *credential.Lease) { l.Expiry = credential.Until(h.Now().Add(time.Hour)) }))
	b, source := startObserved(t, h)
	api := &fakeAPI{}
	_, err := get(b, api)
	require.NoError(t, err)

	h.Advance(2 * time.Hour)
	source.waitReceives(3)

	_, err = get(b, api)
	requireUnauthorized(t, err)
	assert.Len(t, api.authorizations(), 1, "only the request before the expiry reached the server")
}

func TestARejectedTokenIsReportedOnceAfterTheSecond401AndThenDropped(t *testing.T) {
	h := mount(t, true)
	bind(t, h, bearerLease("token-one")) // One lease: the host has no other to serve, as a host that stores one credential has not.
	b, source := startObserved(t, h)
	statuses := []int{http.StatusForbidden, http.StatusUnauthorized}
	api := &fakeAPI{respond: func(call int, _ *http.Request) (int, error) {
		if call <= len(statuses) {
			return statuses[call-1], nil
		}
		return http.StatusUnauthorized, nil
	}}

	_, err := get(b, api) // 403: no news of the token.
	require.NoError(t, err)
	_, err = get(b, api) // The first 401.
	require.NoError(t, err)
	b.reports.Wait() // A report that the first 401 started has reached the host.
	assert.Zero(t, h.Count(hostCall(credentialtest.MethodInvalidate, 1)), "one 401 reports nothing")

	_, err = get(b, api) // The second.
	require.NoError(t, err)
	<-source.reported
	source.waitReceives(3) // The host marked the credential as needing the user, and told the watch.

	assert.Equal(t, 1, h.Count(hostCall(credentialtest.MethodInvalidate, 1)), "one report, of the revision that was rejected")
	_, err = get(b, api)
	requireUnauthorized(t, err)
	assert.Len(t, api.authorizations(), 3, "a rejected credential is not sent again")
	assert.Equal(t, 1, h.Count(hostCall(credentialtest.MethodInvalidate, 1)))
}

func TestAStartWhoseCredentialTheHostCannotServeFailsAsUnauthorizedAndNeverGoesOnWithAnotherIdentity(t *testing.T) {
	needsInteraction := func(t *testing.T, h *credentialtest.Harness, ctx context.Context) {
		// A rejection of the only lease, reported by the plugin as it does, leaves the credential waiting for the user.
		source, err := credential.SourceFor(ctx, SlotAccess)
		require.NoError(t, err)
		lease, err := source.Get(ctx)
		require.NoError(t, err)
		require.NoError(t, source.Invalidate(ctx, lease, credential.TargetRejected))
	}
	cases := map[string]func(t *testing.T, h *credentialtest.Harness, ctx context.Context){
		"the user has to enter the credential again": needsInteraction,
		"the credential is withdrawn": func(t *testing.T, h *credentialtest.Harness, _ context.Context) {
			require.NoError(t, h.Withdraw(SlotAccess))
		},
		"the credential has expired": func(t *testing.T, h *credentialtest.Harness, _ context.Context) { h.Advance(2 * time.Hour) },
	}
	for name, spoil := range cases {
		t.Run(name, func(t *testing.T) {
			h := mount(t, true)
			bind(t, h, bearerLease("token-one", func(l *credential.Lease) { l.Expiry = credential.Until(h.Now().Add(time.Hour)) }))
			var generation *Generation
			var openErr error

			err := h.Start(t.Context(), func(ctx context.Context) (func(), error) {
				spoil(t, h, ctx)
				generation, openErr = NewRegistry(true).Open(ctx, "connection", serverOf(testServer))
				return func() {}, openErr
			})

			require.Error(t, err)
			assert.Equal(t, "UNAUTHORIZED", resourcev2.ErrorCode(err), "the SDK maps the credential failures of a start to the class of a user who is not signed in")
			assert.Nil(t, generation)
			assert.Zero(t, h.Count(hostCall(credentialtest.MethodWatch, 1)), "no watch for a start that failed")
		})
	}
}

func TestDestroyingTheGenerationEndsTheWatchWipesTheTokenAndClosingAgainIsSafe(t *testing.T) {
	h := mount(t, true)
	bind(t, h, bearerLease("token-one"))
	b, _ := startObserved(t, h)
	api := &fakeAPI{}
	old := secretOf(b)

	b.Close()
	b.Close()

	select {
	case <-b.stopped:
	default:
		t.Fatal("Close returned while the watch was running")
	}
	assert.Equal(t, zeros(len("token-one")), old)
	_, err := get(b, api)
	requireUnauthorized(t, err)
	assert.Empty(t, api.authorizations())
	h.AssertCalls(hostCall(credentialtest.MethodGet, 1), hostCall(credentialtest.MethodWatch, 1))
}

func TestAHostThatRetiresTheGenerationEndsTheHoldersWatch(t *testing.T) {
	h := mount(t, true)
	bind(t, h, bearerLease("token-one"))
	b, _ := startObserved(t, h)
	old := secretOf(b)

	require.NoError(t, h.Remove(t.Context())) // The profile goes: the host revokes the source and stops the generation.
	<-b.stopped

	_, err := get(b, &fakeAPI{})
	requireUnauthorized(t, err)
	assert.Equal(t, zeros(len("token-one")), old)
}
