package clients

import (
	"context"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// scopedHold is a hold on a credential whose scope the test ends by hand.
type scopedHold struct {
	scopes int
	end    context.CancelFunc
}

func (*scopedHold) Close() error { return nil }
func (*scopedHold) Bound() bool  { return true }

func (h *scopedHold) Scope(ctx context.Context) (context.Context, context.CancelFunc) {
	h.scopes++
	scoped, cancel := context.WithCancel(ctx)
	h.end = cancel
	return scoped, cancel
}

func TestAStreamOfAGenerationThatHoldsNoCredentialEndsWithItsParentAndItsOwnCancel(t *testing.T) {
	for _, set := range []*ClientSet{nil, {}} {
		parent, endParent := context.WithCancel(t.Context())
		ctx, end := set.StreamContext(parent)
		require.NoError(t, ctx.Err())
		end()
		require.ErrorIs(t, ctx.Err(), context.Canceled)

		ctx, end = set.StreamContext(parent)
		defer end()
		endParent()
		require.ErrorIs(t, ctx.Err(), context.Canceled)
	}
}

func TestAStreamOfAGenerationThatHoldsACredentialEndsWhenThatCredentialIsDropped(t *testing.T) {
	hold := &scopedHold{}
	set := &ClientSet{Credential: hold}

	ctx, end := set.StreamContext(t.Context())
	defer end()

	require.NoError(t, ctx.Err())
	assert.Equal(t, 1, hold.scopes, "the stream's context is the credential's scope")
	hold.end() // The credential is dropped.
	require.ErrorIs(t, ctx.Err(), context.Canceled)
}
