package utils

import (
	"context"
	"errors"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// sessionGateStub is a gate that opens the sessions itself.
type sessionGateStub struct {
	gateStub
	opened []string
	ctx    context.Context
}

func (g *sessionGateStub) FileIdentitySession(_ context.Context, connectionID string) (context.Context, context.CancelFunc, error) {
	g.opened = append(g.opened, connectionID)
	if g.err != nil {
		return nil, nil, g.err
	}
	return g.ctx, func() {}, nil
}

func TestWithNoGateASessionIsTheParentAndItsFunctionDoesNothing(t *testing.T) {
	parent := t.Context()

	ctx, cancel, err := FileIdentitySession(parent, "connection")

	require.NoError(t, err)
	assert.True(t, ctx == parent, "the session is as it was before the broker")
	cancel()
	assert.NoError(t, parent.Err())
}

func TestAGateThatOpensNoSessionsAdmitsAndGivesAChildThatEndsWithItsFunction(t *testing.T) {
	gate := &gateStub{}
	installGate(t, gate)
	parent, endParent := context.WithCancel(t.Context())

	ctx, cancel, err := FileIdentitySession(parent, "connection")
	require.NoError(t, err)
	require.NoError(t, ctx.Err())
	cancel()
	require.ErrorIs(t, ctx.Err(), context.Canceled)
	other, endOther, err := FileIdentitySession(parent, "connection")
	require.NoError(t, err)
	defer endOther()
	endParent()

	require.ErrorIs(t, other.Err(), context.Canceled, "and it ends with its parent")
	assert.Equal(t, []string{"connection", "connection"}, gate.asked)
}

func TestAGateThatRefusesGivesNoSession(t *testing.T) {
	refusal := errors.New("refused")
	installGate(t, &gateStub{err: refusal})

	ctx, cancel, err := FileIdentitySession(t.Context(), "connection")

	require.ErrorIs(t, err, refusal)
	assert.Nil(t, ctx)
	assert.Nil(t, cancel)
}

func TestAGateThatOpensSessionsIsAskedToOpenThem(t *testing.T) {
	gate := &sessionGateStub{ctx: t.Context()}
	installGate(t, gate)

	ctx, _, err := FileIdentitySession(context.Background(), "connection")

	require.NoError(t, err)
	assert.True(t, ctx == gate.ctx, "the context is the one the gate made")
	assert.Equal(t, []string{"connection"}, gate.opened)
	assert.Empty(t, gate.asked, "and it is not asked to admit twice")
}
