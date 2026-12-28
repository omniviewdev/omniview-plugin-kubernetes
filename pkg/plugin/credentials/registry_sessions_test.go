package credentials

import (
	"context"
	"errors"
	"testing"

	logging "github.com/omniviewdev/plugin-sdk/log"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// findsNothingBound is how a start finds a connection that no credential is bound to, and boundTo how it finds one that is.
func findsNothingBound(context.Context, string, logging.Logger) (*Bearer, bool, error) {
	return nil, false, nil
}

func boundTo(bearer *Bearer) acquirer {
	return func(context.Context, string, logging.Logger) (*Bearer, bool, error) { return bearer, true, nil }
}

// startAs opens and commits a generation of the connection that finds what find says.
func startAs(t *testing.T, registry *Registry, id string, find acquirer) *Generation {
	t.Helper()
	generation, err := registry.open(t.Context(), id, find)
	require.NoError(t, err)
	require.NoError(t, generation.Commit())
	return generation
}

func sessionOf(t *testing.T, registry *Registry, id string) (context.Context, context.CancelFunc) {
	t.Helper()
	ctx, cancel, err := registry.FileIdentitySession(t.Context(), id)
	require.NoError(t, err)
	t.Cleanup(cancel)
	return ctx, cancel
}

func TestASessionOfTheFilesIdentityIsOpenedOnlyWhereTheFilesIdentityIsAdmittedAndWithTheBrokerOffItIsTheParent(t *testing.T) {
	parent := t.Context()
	for _, registry := range []*Registry{NewRegistry(false), nil} {
		ctx, cancel, err := registry.FileIdentitySession(parent, "connection")
		require.NoError(t, err)
		assert.True(t, ctx == parent, "the session is as it was before the broker")
		cancel()
		assert.NoError(t, parent.Err(), "and its function does nothing")
	}

	registry := NewRegistry(true)
	ctx, cancel, err := registry.FileIdentitySession(parent, "not started")
	require.Error(t, err)
	assert.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
	assert.Nil(t, ctx)
	assert.Nil(t, cancel)

	bearer, _ := begin(t, serving("token-one"), active(1))
	startAs(t, registry, "bound", boundTo(bearer))
	_, _, err = registry.FileIdentitySession(parent, "bound")
	require.ErrorIs(t, err, errBound)

	opening := generationOf(registry, "between", nil) // Begun, and not committed.
	_ = opening
	_, _, err = registry.FileIdentitySession(parent, "between")
	require.ErrorIs(t, err, errNotStarted)
}

func TestASessionOfTheFilesIdentityEndsBeforeAStartThatFindsACredentialBoundToTheConnectionReturns(t *testing.T) {
	registry := NewRegistry(true)
	older := startAs(t, registry, "c", findsNothingBound)
	first, _ := sessionOf(t, registry, "c")
	second, _ := sessionOf(t, registry, "c")
	_ = startAs(t, registry, "other", findsNothingBound)
	other, _ := sessionOf(t, registry, "other")
	require.NoError(t, older.Close()) // The host stops the connection.
	require.NoError(t, first.Err(), "a restart is no change of identity")

	bearer, _ := begin(t, serving("token-one"), active(1))
	bound, err := registry.open(t.Context(), "c", boundTo(bearer)) // The host starts it again, with a credential bound to it.
	require.NoError(t, err)

	require.ErrorIs(t, first.Err(), context.Canceled, "the session ended before the start went on")
	require.ErrorIs(t, context.Cause(first), errIdentityEnded, "and it says why")
	require.ErrorIs(t, second.Err(), context.Canceled)
	require.NoError(t, other.Err(), "the sessions of another connection are not touched")
	_, _, err = registry.FileIdentitySession(t.Context(), "c")
	require.Error(t, err, "and none can be opened while the connection is bound or is not started")
	require.NoError(t, bound.Commit())
	_, _, err = registry.FileIdentitySession(t.Context(), "c")
	require.ErrorIs(t, err, errBound)
}

func TestASessionOfTheFilesIdentityGoesOnAcrossARestartThatSignsInAsTheFileAgain(t *testing.T) {
	registry := NewRegistry(true)
	older := startAs(t, registry, "c", findsNothingBound)
	session, _ := sessionOf(t, registry, "c")

	require.NoError(t, older.Close())
	newer := startAs(t, registry, "c", findsNothingBound) // The connection restarts, bound to nothing.

	require.NoError(t, session.Err(), "the identity did not change: the session is as it was before the broker")
	again, _ := sessionOf(t, registry, "c")
	require.NoError(t, again.Err(), "and the new generation opens sessions in the same stretch of identity")

	require.NoError(t, newer.Close())
	bearer, _ := begin(t, serving("token-one"), active(1))
	_, err := registry.open(t.Context(), "c", boundTo(bearer))
	require.NoError(t, err)
	require.ErrorIs(t, session.Err(), context.Canceled)
	require.ErrorIs(t, again.Err(), context.Canceled, "and both end when the identity does")
}

func TestASessionOfTheFilesIdentityEndsWhenTheBindingCannotBeFollowedEither(t *testing.T) {
	registry := NewRegistry(true)
	older := startAs(t, registry, "c", findsNothingBound)
	session, _ := sessionOf(t, registry, "c")
	require.NoError(t, older.Close())

	_, err := registry.open(t.Context(), "c", func(context.Context, string, logging.Logger) (*Bearer, bool, error) {
		return nil, true, errors.New("the credential cannot be had") // The credential needs the user, but it is the one that is bound.
	})

	require.Error(t, err)
	require.ErrorIs(t, session.Err(), context.Canceled, "the file's identity does not go on acting for a connection that has a credential bound to it")
}

func TestAStartThatFindsNoSourceBecauseOfALookupFailureEndsNothing(t *testing.T) {
	registry := NewRegistry(true)
	older := startAs(t, registry, "c", findsNothingBound)
	session, _ := sessionOf(t, registry, "c")
	require.NoError(t, older.Close())

	_, err := registry.open(t.Context(), "c", func(context.Context, string, logging.Logger) (*Bearer, bool, error) {
		return nil, false, errors.New("the slot is not declared")
	})

	require.Error(t, err)
	require.NoError(t, session.Err(), "a start that does not know the connection is bound does not end the sessions of the file's identity")
}

func TestAfterABoundStretchTheSessionsOfTheFilesIdentityAreANewStretch(t *testing.T) {
	registry := NewRegistry(true)
	first := startAs(t, registry, "c", findsNothingBound)
	old, _ := sessionOf(t, registry, "c")
	require.NoError(t, first.Close())
	bearer, _ := begin(t, serving("token-one"), active(1))
	bound := startAs(t, registry, "c", boundTo(bearer))
	require.ErrorIs(t, old.Err(), context.Canceled)
	require.NoError(t, bound.Close()) // The binding is cleared.

	startAs(t, registry, "c", findsNothingBound)
	fresh, _ := sessionOf(t, registry, "c")

	require.NoError(t, fresh.Err())
	require.ErrorIs(t, old.Err(), context.Canceled, "what ended with the old identity stays ended")
}

func TestASessionOfTheFilesIdentityEndsWithItsParentAndWithItsOwnCancel(t *testing.T) {
	registry := NewRegistry(true)
	startAs(t, registry, "c", findsNothingBound)
	parent, endParent := context.WithCancel(t.Context())
	child, _, err := registry.FileIdentitySession(parent, "c")
	require.NoError(t, err)
	own, endOwn, err := registry.FileIdentitySession(t.Context(), "c")
	require.NoError(t, err)

	endParent()
	endOwn()

	require.ErrorIs(t, child.Err(), context.Canceled)
	require.ErrorIs(t, own.Err(), context.Canceled)
}

// A start that is slow to find what the connection signs in with is the older start whatever happens while it looks.
func TestAStartThatIsSlowToFindWhatTheConnectionSignsInWithIsStillTheOlderOne(t *testing.T) {
	registry := NewRegistry(true)
	entered, release := make(chan struct{}), make(chan struct{})
	slow := func(context.Context, string, logging.Logger) (*Bearer, bool, error) {
		close(entered)
		<-release
		return nil, false, nil
	}
	type started struct {
		generation *Generation
		err        error
	}
	older := make(chan started, 1)
	go func() {
		generation, err := registry.open(t.Context(), "c", slow)
		older <- started{generation, err}
	}()
	<-entered
	newer := startAs(t, registry, "c", findsNothingBound) // Begins later, and ends first.

	close(release)
	late := <-older

	require.NoError(t, late.err)
	require.ErrorIs(t, late.generation.Commit(), errSuperseded, "the start that began first is the older one, however long it took")
	epoch, err := registry.AdmitFileIdentity("c")
	require.NoError(t, err)
	assert.Equal(t, newer.seq, epoch)
}
