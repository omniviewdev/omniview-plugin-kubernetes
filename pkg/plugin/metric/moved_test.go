package metric

import (
	"context"
	"testing"

	"github.com/omniview/kubernetes/pkg/connid/connidtest"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	sdkmetric "github.com/omniviewdev/plugin-sdk/pkg/v1/metric"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// Metrics are read with clients that are built from the kubeconfig. Where that leads elsewhere than the connection that is shown reads, its page shows no
// numbers of the other cluster, and nothing built meanwhile is kept.
func TestNoMetricsAreReadFromAFileThatLeadsElsewhere(t *testing.T) {
	moved := true
	var gaveUp error
	RefuseMovedWith(func(ctx context.Context, route resourcev2.AccessRoute, use func(context.Context, *clients.ClientSet) error) error {
		assert.NotEmpty(t, route.Connection)
		if gaveUp != nil {
			return gaveUp
		}
		return use(ctx, &clients.ClientSet{WriteRefusal: func() error {
			if moved {
				return resourcev2.NewError("CONFLICT", "This connection now points at another cluster. Reconnect.")
			}
			return nil
		}})
	})
	t.Cleanup(func() { RefuseMovedWith(nil) })
	built := 0
	cache := NewClientCache(ClientCacheOpts{Factory: func(context.Context, *types.Connection) (*kubeauth.KubeClientBundle, error) {
		built++
		return &kubeauth.KubeClientBundle{}, nil
	}})
	t.Cleanup(cache.Stop)
	var tunnelsClosed []string
	cache.moved = func(connectionID string) { tunnelsClosed = append(tunnelsClosed, connectionID) }
	connection := connidtest.Connection(t, connidtest.Kubeconfig(t, "work"), "work")

	bundle, err := cache.Get(t.Context(), connection.ID, connection)
	assert.Equal(t, "CONFLICT", resourcev2.ErrorCode(err), "%v", err)
	assert.Nil(t, bundle)

	moved = false
	_, err = cache.Get(t.Context(), connection.ID, connection)
	require.NoError(t, err)
	assert.Equal(t, 2, built, "what was built while it led elsewhere is gone")
	assert.Equal(t, []string{connection.ID}, tunnelsClosed, "and so is its tunnel")

	// A caller that gives up while the connection is asked says nothing of where the file leads.
	gaveUp = context.Canceled
	_, err = cache.Get(t.Context(), connection.ID, connection)
	require.ErrorIs(t, err, context.Canceled)
	gaveUp = nil
	_, err = cache.Get(t.Context(), connection.ID, connection)
	require.NoError(t, err)
	assert.Equal(t, 2, built, "what is cached stays")
	assert.Len(t, tunnelsClosed, 1)

	moved = true
	_, err = getMetricsClient(&sdkmetric.QueryContext{Context: t.Context(), Connection: connection})
	assert.Equal(t, "CONFLICT", resourcev2.ErrorCode(err), "%v", err)
}
