package resource

import (
	"context"
	"sync/atomic"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// endSeenBeforeDone is a session whose end is seen by whoever asks before Done is closed. A cancel passes through that state, and an
// executor that is not yet at its wait when the cancel comes sees the same: the stream is over before it notices the context.
type endSeenBeforeDone struct {
	context.Context
	over atomic.Bool
}

func (c *endSeenBeforeDone) Err() error {
	if c.over.Load() {
		return context.Canceled
	}
	return c.Context.Err()
}

// The end of a session stops the input of its terminal, so the cluster can end the stream cleanly before the executor notices the end. Such
// a stream did not end of itself, and is not told as one that did.
func TestATerminalThatItsSessionsEndClosedIsNotToldAsEndedOfItself(t *testing.T) {
	for protocol, refuseWebSocket := range map[string]bool{"WebSocket": false, "SPDY": true} {
		t.Run(protocol, func(t *testing.T) {
			s := newIdentityServer(t)
			s.refuseWebSocket.Store(refuseWebSocket)
			c := newSession(t, s)
			set := c.startBound(t, leasedSecret)
			scope, end := set.StreamContext(t.Context())
			defer end()
			session := &endSeenBeforeDone{Context: scope}
			typed, done, err := execStream(t, s, session, set.RESTConfig)
			require.NoError(t, err)

			session.over.Store(true)
			go func() { _, _ = typed.Write([]byte("after the end\n")) }()

			require.ErrorIs(t, awaitErr(t, done, "the stream did not end"), context.Canceled)
			assert.Empty(t, s.inputs, "nothing typed after the end reached the Pod")
		})
	}
}
