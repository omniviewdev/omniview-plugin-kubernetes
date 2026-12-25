package networker

import (
	"context"
	"testing"

	"github.com/omniview/kubernetes/pkg/connid/connidtest"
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

func TestNoForwardUsesClientsBuiltAsTheFileWasRepointed(t *testing.T) {
	connection := connidtest.Connection(t, connidtest.Kubeconfig(t, "prod"), "prod")
	pctx := &types.PluginContext{Context: t.Context(), Connection: connection}

	for resource := range forwarders(nil) {
		asked := 0
		borrow := func(ctx context.Context, _ resourcev2.AccessRoute, use func(context.Context, *clients.ClientSet) error) error {
			return use(ctx, &clients.ClientSet{WriteRefusal: func() error {
				// The first question is asked before the file is read again, the next one after.
				if asked++; asked > 1 {
					return resourcev2.NewError("CONFLICT", "This connection now points at another cluster. Reconnect.")
				}
				return nil
			}})
		}

		result, err := forwarders(borrow)[resource].ForwardResource(t.Context(), pctx, networker.ResourcePortForwardHandlerOpts{
			Resource: networker.PortForwardResourceConnection{PluginID: "another-provider", ResourceKey: resource, ConnectionID: connection.ID},
		})

		assert.ErrorContains(t, err, "This connection now points at another cluster. Reconnect.", resource)
		assert.Equal(t, "CONFLICT", resourcev2.ErrorCode(err), "%s: %v", resource, err)
		assert.Nil(t, result, resource)
	}
}
