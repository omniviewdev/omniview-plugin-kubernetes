package exec

import (
	"context"
	"errors"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// The host makes the channel of a session with room for one end, and a session whose context has ended must still be able to say that it is over:
// with the host's channel empty the end is always delivered, however the session came to its end.
//
// The delivery is a choice between two ready cases when the context has ended and the channel has room, which a single try shows half of the
// time, so the session ends many times: a shape that chooses between them at random does not deliver every one.
func TestTheEndOfASessionWhoseContextEndedIsDeliveredToAChannelThatHasRoomForIt(t *testing.T) {
	ended := errors.New("the stream ended")
	for range 256 {
		ctx, end := context.WithCancel(t.Context())
		end() // the host closed the session, or the plugin ended it
		stop := make(chan error, 1)

		notifyEnd(ctx, stop, ended)

		select {
		case err := <-stop:
			require.ErrorIs(t, err, ended)
		default:
			t.Fatal("the end of a session whose context had ended was not delivered to a channel that had room for it")
		}
	}
}

// With no room, a session whose context is live waits for the host to take what the channel holds, and one whose context has ended does not wait.
func TestTheEndOfASessionWaitsForRoomOnlyWhileItsContextIsLive(t *testing.T) {
	stop := make(chan error, 1)
	stop <- errors.New("an end that the host has not taken")

	ctx, end := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() {
		notifyEnd(ctx, stop, errors.New("the end that waits"))
		close(done)
	}()
	first := <-stop // the host takes the one that it holds
	require.Error(t, first)
	<-done
	select {
	case waited := <-stop:
		assert.EqualError(t, waited, "the end that waits", "it was delivered when there was room")
	default:
		t.Fatal("the end gave up while its session was live")
	}

	stop <- errors.New("an end that the host has not taken")
	end()
	notifyEnd(ctx, stop, errors.New("an end that nobody is waiting for")) // returns: the session is over, and nobody is told twice
	assert.EqualError(t, <-stop, "an end that the host has not taken")
	assert.Empty(t, stop)
}

// A session that ended for any other reason keeps the failure of its stream: the plugin reports a final end only for the change of identity.
func TestASessionThatDidNotEndWithTheIdentityOfItsConnectionKeepsItsFailure(t *testing.T) {
	failure := errors.New("the stream failed")
	for name, cause := range map[string]error{
		"no cause":      nil,
		"canceled":      context.Canceled,
		"deadline":      context.DeadlineExceeded,
		"another cause": errors.New("another reason"),
	} {
		t.Run(name, func(t *testing.T) {
			ctx, end := context.WithCancelCause(t.Context())
			end(cause)

			assert.Equal(t, failure, endReason(ctx, failure))
			assert.NoError(t, endReason(ctx, nil))
		})
	}
}
