package credentials

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// A session takes the sessions of its connection from the registry, and registers with them after it has let go of the registry's lock; a start
// that finds a credential bound to the connection ends them in between. The session then holds ones that have ended, which refuse to register
// anything, and it must be refused too: one that went on, registered with nothing, would be a session of the file's identity that no change of
// identity can end.
//
// The state that the session is in is that of sessions that ended and are still the ones it took, which is how this test puts it: with no
// interleaving to hope for.
func TestASessionThatFindsTheSessionsOfItsConnectionEndedBeforeItRegistersIsRefusedAndOpensNothing(t *testing.T) {
	registry := NewRegistry(true)
	startAs(t, registry, "c", findsNothingBound)
	_, _ = sessionOf(t, registry, "c")
	registry.mu.RLock()
	era := registry.eras["c"]
	registry.mu.RUnlock()
	require.NotNil(t, era)
	era.end() // the start that found a credential ended them, after the session took them

	ctx, cancel, err := registry.FileIdentitySession(t.Context(), "c")

	require.ErrorIs(t, err, errBound, "the connection is bound by now")
	assert.Nil(t, ctx, "no context is given, so nothing runs as the file's identity")
	assert.Nil(t, cancel)
	assert.Empty(t, era.live, "and nothing was registered with the sessions that ended")
}
