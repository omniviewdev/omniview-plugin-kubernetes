package networker

import (
	"context"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/omniviewdev/plugin-sdk/pkg/v1/networker"
	"github.com/stretchr/testify/assert"
)

// A forward is built from the kubeconfig as it is now. Where that leads elsewhere than the connection that is shown reads, none is opened.
func TestNoForwardIsOpenedFromAFileThatLeadsElsewhere(t *testing.T) {
	borrow := func(ctx context.Context, route resourcev2.AccessRoute, use func(context.Context, *clients.ClientSet) error) error {
		assert.Equal(t, "work", route.Connection)
		return use(ctx, &clients.ClientSet{WriteRefusal: func() error {
			return resourcev2.NewError("CONFLICT", "This connection now points at another cluster. Reconnect.")
		}})
	}
	pctx := &types.PluginContext{Context: t.Context(), Connection: &types.Connection{ID: "work"}}

	for resource, forwarder := range forwarders(borrow) {
		result, err := forwarder.ForwardResource(t.Context(), pctx, networker.ResourcePortForwardHandlerOpts{
			Resource: networker.PortForwardResourceConnection{ResourceKey: resource, ConnectionID: "work"},
		})

		assert.ErrorContains(t, err, "This connection now points at another cluster. Reconnect.", resource)
		assert.Equal(t, "CONFLICT", resourcev2.ErrorCode(err), resource)
		assert.Nil(t, result, resource)
	}
}
