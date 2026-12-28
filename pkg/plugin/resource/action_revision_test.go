package resource

import (
	"context"
	"io"
	"net/http"
	"sync/atomic"
	"testing"
	"time"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
)

// The finite lane holds the same line: a taint is no previewed patch, so a run with a revision writes nothing.
func TestKubernetesFiniteActionWithoutAPreviewTakesNoRevisionThroughGRPC(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	var writes atomic.Int32
	client, route, catalog := startActionTransport(t, ctx, func(w http.ResponseWriter, r *http.Request) bool {
		// A server known to honour a dry run, so that nodes declare previews and their registration pins revisions.
		if r.URL.Path == "/version" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"major":"1","minor":"34","gitVersion":"v1.34.0","platform":"linux/arm64"}`)
			return true
		}
		if r.URL.Path != "/api/v1/nodes/worker" {
			return false
		}
		if r.Method != http.MethodGet {
			writes.Add(1)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"apiVersion":"v1","kind":"Node","metadata":{"name":"worker","uid":"worker-uid","resourceVersion":"1"}}`)
		return true
	})
	ctx = resourcev2.WithCatalogRevisionForRoute(ctx, catalog.Provider, route, catalog.Revision)
	request := discoveredStreamRequest(t, ctx, client, route, resourcev2.ResourceReference{
		Address:     resourcev2.ResourceAddress{Provider: catalog.Provider, Authority: "fixture-authority", Type: "k8s:/nodes", ID: "worker"},
		Incarnation: new("worker-uid"),
	}, "add-taint")
	request.Input = editorTestValue(t, map[string]any{"key": "example.com/held", "effect": "NoSchedule"})
	request.ExpectedRevision = new("1")

	_, err := client.Action(ctx, request)

	require.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err), "%v", err)
	require.Zero(t, writes.Load())
}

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

	// The API server reads a resource version of zero as none, so it would pin nothing.
	api.reset()
	for _, zero := range []string{"0", "00"} {
		scale.ExpectedRevision = new(zero)
		_, err = client.Action(ctx, scale)
		require.Equal(t, "INVALID_REQUEST", resourcev2.ErrorCode(err), "%q: %v", zero, err)
	}
	require.Zero(t, api.writes())

	// The restart that follows the rollout is no single patch: it declares no preview, so nothing could hold it.
	restart := discoveredStreamRequest(t, ctx, client, route, reference, "restart")
	restart.ExpectedRevision = new("3")
	api.reset()
	events := make(chan sdkaction.Event[resourcev2.Value, resourcev2.ResourceOperationError, resourcev2.ActivityPresentation], 16)
	err = client.StreamAction(ctx, restart, events)
	require.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err), "%v", err)
	require.Zero(t, api.writes())
}
