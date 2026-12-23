package resource

import (
	"context"
	"testing"
	"time"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
)

// Through the wire: the plugin states that it pins revisions, a preview states the version it read, a write pinned to another
// one is a conflict that writes nothing, and an action that declares no preview takes no revision.
func TestKubernetesActionsAreHeldToTheirRevisionThroughGRPC(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	api := newPreviewAPI("web")
	api.version = "v1.34.0"
	client, route, catalog := startActionTransport(t, ctx, api.hook(t))

	features, err := client.Features(ctx)
	require.NoError(t, err)
	require.True(t, features.Has(resourcev2.FeatureActionRevision))
	ctx = resourcev2.WithCatalogRevisionForRoute(ctx, catalog.Provider, route, catalog.Revision)
	reference := resourcev2.ResourceReference{
		Address: resourcev2.ResourceAddress{Provider: catalog.Provider, Authority: "fixture-authority", Type: "k8s:apps/deployments", ID: "web",
			Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "checkout"}}},
		Incarnation: new("web-uid"),
	}

	scale := discoveredStreamRequest(t, ctx, client, route, reference, "scale")
	scale.Input = editorTestValue(t, map[string]any{"replicas": 5})
	preview, err := client.PreviewAction(ctx, scale)
	require.NoError(t, err)
	require.Equal(t, "3", preview.Revision)

	api.reset()
	scale.ExpectedRevision = new("2")
	_, err = client.Action(ctx, scale)
	require.Equal(t, "CONFLICT", resourcev2.ErrorCode(err), "%v", err)
	require.NotContains(t, err.Error(), "the object has been modified", "none of the cluster's words")
	require.Equal(t, int32(3), *api.object("web").Spec.Replicas)

	// The restart that follows the rollout is no single patch: it declares no preview, so nothing could hold it.
	restart := discoveredStreamRequest(t, ctx, client, route, reference, "restart")
	restart.ExpectedRevision = new("3")
	api.reset()
	events := make(chan sdkaction.Event[resourcev2.Value, resourcev2.ResourceOperationError, resourcev2.ActivityPresentation], 16)
	err = client.StreamAction(ctx, restart, events)
	require.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err), "%v", err)
	require.Zero(t, api.writes())
}
