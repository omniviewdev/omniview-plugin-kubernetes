package credentials

import (
	"context"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/omniview/kubernetes/pkg/utils/tie"
)

// What opens a stream from the clients of a connection's kubeconfig has to say that it does so in a session of that connection, and a context
// says that only if it came from the registry for that connection.
func TestOnlyTheContextOfASessionOfAConnectionIsInASessionOfThatConnection(t *testing.T) {
	registry := NewRegistry(true)
	startAs(t, registry, "c", findsNothingBound)
	startAs(t, registry, "other", findsNothingBound)
	session, _ := sessionOf(t, registry, "c")
	type key struct{}
	derived := context.WithValue(session, key{}, "value")

	assert.True(t, tie.In(session, "c"))
	assert.True(t, tie.In(derived, "c"), "a context that derives from the session is in it")
	assert.False(t, tie.In(session, "other"), "a session of one connection is not one of another")
	assert.False(t, tie.In(t.Context(), "c"), "a context of no session is in none")
}

// The scope of a generation, which is where the context of a stream comes from for the clients of a generation, is marked as tied only when
// something ends it with the identity: the credential's drop for a generation that is bound, and the era of the file's identity for one that
// is not, whatever the parent of the context is. A context that nothing ends is not marked.
func TestTheScopeOfAnUnboundGenerationIsASessionOfTheFilesIdentityAndEndsWithItWhateverItsParentIs(t *testing.T) {
	registry := NewRegistry(true)
	unbound := startAs(t, registry, "c", findsNothingBound)
	scope, end := unbound.Scope(context.Background()) // a parent that never ends
	defer end()
	session, ok := tie.From(scope)
	require.True(t, ok)
	assert.Equal(t, "c", session.Connection)
	assert.NotZero(t, session.Era, "it is of an era of the file's identity")
	assert.Nil(t, session.Holder)
	require.NoError(t, scope.Err())

	bearer, _ := begin(t, serving("token-one"), active(1))
	_, err := registry.open(t.Context(), "c", boundTo(bearer)) // the connection is bound to a credential
	require.NoError(t, err)

	require.ErrorIs(t, scope.Err(), context.Canceled, "the stream ended with the era, and its parent did not")
	assert.True(t, IdentityEnded(context.Cause(scope)))
	late, endLate := unbound.Scope(context.Background())
	defer endLate()
	assert.ErrorIs(t, late.Err(), context.Canceled, "and one that is asked for while the connection is bound is refused at once")
}

func TestTheScopeOfABoundGenerationIsMarkedWithItsHolderAndEndsWithTheDropOfTheCredential(t *testing.T) {
	registry := NewRegistry(true)
	bearer, _ := begin(t, serving("token-one"), active(1))
	bound := startAs(t, registry, "d", boundTo(bearer))
	scope, end := bound.Scope(context.Background())
	defer end()

	session, ok := tie.From(scope)
	require.True(t, ok)
	assert.Equal(t, "d", session.Connection)
	assert.True(t, session.Holder == any(bearer), "it is this holder's")
	assert.True(t, bearer.scoped(scope))
	other, _ := begin(t, serving("token-two"), active(1))
	assert.False(t, other.scoped(scope), "and no other holder's")
}

func TestASessionThatTheIdentityChangeEndedSaysSoAndNoOtherEndDoes(t *testing.T) {
	registry := NewRegistry(true)
	older := startAs(t, registry, "c", findsNothingBound)
	session, cancel := sessionOf(t, registry, "c")
	cancel()
	assert.False(t, IdentityEnded(context.Cause(session)), "ended by the session's own function")

	again, _ := sessionOf(t, registry, "c")
	bearer, _ := begin(t, serving("token-one"), active(1))
	require.NoError(t, older.Close())
	_, err := registry.open(t.Context(), "c", boundTo(bearer))
	require.NoError(t, err)

	assert.True(t, IdentityEnded(context.Cause(again)))
	assert.False(t, IdentityEnded(context.Canceled))
	assert.False(t, IdentityEnded(nil))
}

// The era of the identity is what a request asks, and it changes when the identity does and only then: a restart that signs in as the file
// again is the same era, a bind ends it, and what was built before the bind is not of the era that follows it, whether the connection is
// bound or signs in as the file again.
func TestTheEraOfTheFilesIdentityChangesWhenAStartFindsACredentialBoundAndOnlyThen(t *testing.T) {
	registry := NewRegistry(true)
	first := startAs(t, registry, "c", findsNothingBound)
	era, err := registry.FileIdentityEra("c")
	require.NoError(t, err)
	require.False(t, era.None())
	assert.True(t, era.Current())

	require.NoError(t, first.Close()) // the host stops the connection
	assert.False(t, era.Current(), "while it is stopped nothing runs as the file's identity")
	opening := generationOf(registry, "c", nil) // the next start begins and is not committed
	_ = opening
	assert.False(t, era.Current(), "nor while the next start is running")
	require.NoError(t, opening.Commit())
	assert.True(t, era.Current(), "a restart that signs in as the file again is the same era")
	again, err := registry.FileIdentityEra("c")
	require.NoError(t, err)
	assert.True(t, again.Current())

	bearer, _ := begin(t, serving("token-one"), active(1))
	require.NoError(t, opening.Close())
	bound := startAs(t, registry, "c", boundTo(bearer))
	assert.False(t, era.Current(), "bound: no era holds")
	_, err = registry.FileIdentityEra("c")
	require.ErrorIs(t, err, errBound)

	require.NoError(t, bound.Close())
	startAs(t, registry, "c", findsNothingBound) // and signs in as the file again
	assert.False(t, era.Current(), "what was built before the bind is not of the era after it")
	assert.False(t, again.Current())
	next, err := registry.FileIdentityEra("c")
	require.NoError(t, err)
	assert.True(t, next.Current(), "what is built after it is")
}

func TestTheEraOfAConnectionThatIsNotStartedOrWithTheBrokerOffIsNone(t *testing.T) {
	_, err := NewRegistry(true).FileIdentityEra("never started")
	require.ErrorIs(t, err, errNotStarted)
	for _, registry := range []*Registry{NewRegistry(false), nil} {
		era, err := registry.FileIdentityEra("c")
		require.NoError(t, err)
		assert.True(t, era.None(), "with the broker off nothing is tied")
	}
}
