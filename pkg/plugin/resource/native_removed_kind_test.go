package resource

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	sdktypes "github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/rest"
)

// A definition that is deleted takes its kind out of the catalog at once, however shortly before the catalog was read: until then a page of it would read what the
// cluster no longer serves.
func TestNativeCatalogDropsARemovedDefinitionWithoutWaitingForTheThrottle(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	fixture, client := newRefreshHTTPFixture(t)
	var err error
	client.DynamicClient, err = dynamic.NewForConfig(&rest.Config{Host: fixture.url})
	require.NoError(t, err)
	frame := func(kind string, object map[string]any) []byte {
		data, err := json.Marshal(map[string]any{"type": kind, "object": object})
		require.NoError(t, err)
		return append(data, '\n')
	}
	definition := definitionObject(t, refreshDefinition("widgets", map[string]string{"v1": "One"})).Object
	added, end, deleted := frame("ADDED", definition), frame("BOOKMARK", definitionBookmark("7", true).Object), frame("DELETED", definition)
	remove := make(chan struct{})
	fixture.mu.Lock()
	fixture.hook = func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path != "/apis/apiextensions.k8s.io/v1/customresourcedefinitions" || r.URL.Query().Get("watch") != "true" {
			return false
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(append(slices.Clone(added), end...))
		w.(http.Flusher).Flush()
		select {
		case <-remove:
			_, _ = w.Write(deleted)
			w.(http.Flusher).Flush()
		case <-r.Context().Done():
		}
		<-r.Context().Done()
		return true
	}
	fixture.mu.Unlock()

	connection := sdktypes.Connection{ID: "removed-definition", Data: map[string]any{"watchScopeMode": "auto"}}
	provider := refreshTestProvider()
	controller, err := resourcev2.NewController(resourcev2.Config[clients.ClientSet]{
		DynamicSources:      true,
		Catalog:             provider.catalog,
		ResolveRegistration: provider.registration,
		Lifecycle: &resourcev2.Lifecycle[clients.ClientSet]{
			LoadConnections: func(context.Context) ([]sdktypes.Connection, error) { return []sdktypes.Connection{connection}, nil },
			CreateClient:    func(context.Context, sdktypes.Connection) (*clients.ClientSet, error) { return client, nil },
			DestroyClient:   provider.connections.DestroyClient,
			OnStart:         provider.startNativeConnectionCatalogWatch,
			OnStop: func(_ context.Context, connection sdktypes.Connection, client *clients.ClientSet) error {
				provider.retireNativeCatalog(connection.ID, client)
				return nil
			},
		},
	})
	require.NoError(t, err)
	provider.Controller = controller
	t.Cleanup(func() { require.NoError(t, controller.Close()) })
	_, err = controller.LoadConnections(ctx)
	require.NoError(t, err)
	_, err = controller.StartConnection(ctx, connection.ID)
	require.NoError(t, err)
	// served is whether the catalog that is installed has the kind, read from the snapshot: a catalog call would ask discovery again.
	served := func() (columns, listed bool) {
		provider.mu.RLock()
		defer provider.mu.RUnlock()
		binding, ok := provider.catalogs[connection.ID].bindings["k8s:refresh.example/widgets"]
		return ok && binding.Descriptor.Presentation != nil && len(binding.Descriptor.Presentation.Columns) != 0, ok
	}
	// The first definitions are published: the next read is held back by the throttle from here.
	require.Eventually(t, func() bool { columns, _ := served(); return columns }, 5*time.Second, 10*time.Millisecond)

	fixture.setVersions(t)
	close(remove)

	require.Eventually(t, func() bool { _, listed := served(); return !listed }, 5*time.Second, 20*time.Millisecond)
}
