package resource

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
	"testing/synctest"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	sdktypes "github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"go.uber.org/zap/zapcore"
	"go.uber.org/zap/zaptest/observer"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/rest"
)

// A connection starts with a catalog that no definition has spoken to, and its start holds discovery back for a while. What the definition watch reads first is published at
// once all the same: without it every custom resource is without its columns and status until the throttle has passed.
func TestNativeFirstDefinitionsArePublishedAtOnce(t *testing.T) {
	ctx, stop := context.WithTimeout(t.Context(), 5*time.Second)
	defer stop()
	fixture, client := newRefreshHTTPFixture(t)
	var err error
	client.DynamicClient, err = dynamic.NewForConfig(&rest.Config{Host: fixture.url})
	require.NoError(t, err)
	added, err := json.Marshal(map[string]any{"type": "ADDED", "object": definitionObject(t, refreshDefinition("widgets", map[string]string{"v1": "One"})).Object})
	require.NoError(t, err)
	end, err := json.Marshal(map[string]any{"type": "BOOKMARK", "object": definitionBookmark("7", true).Object})
	require.NoError(t, err)
	fixture.mu.Lock()
	fixture.hook = func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path != "/apis/apiextensions.k8s.io/v1/customresourcedefinitions" || r.URL.Query().Get("watch") != "true" {
			return false
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(append(append(append(added, '\n'), end...), '\n'))
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		return true
	}
	fixture.mu.Unlock()

	connection := sdktypes.Connection{ID: "first-definitions", Data: map[string]any{"watchScopeMode": "auto"}}
	provider := refreshTestProvider()
	refreshed := make(chan struct{}, 1)
	core, _ := observer.New(zap.DebugLevel)
	provider.logger = zap.New(core, zap.Hooks(func(entry zapcore.Entry) error {
		if entry.Message == "native catalog refresh finished" {
			select {
			case refreshed <- struct{}{}:
			default:
			}
		}
		return nil
	})).Sugar()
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

	receiveNativeCatalogWatch(t, ctx, refreshed)
	catalog, err := controller.Catalog(ctx, resourcev2.CatalogRequest{Route: resourcev2.AccessRoute{Connection: connection.ID}})
	require.NoError(t, err)
	require.Equal(t, []string{"One"}, columnTitles(presentationOf(t, catalog, "k8s:refresh.example/widgets").Columns))
}

// The first definitions do not wait for a refresh the throttle already holds back.
func TestNativeCatalogWatchPublishesTheFirstDefinitionsBeforeAThrottledRefresh(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, stop := context.WithCancel(t.Context())
		defer stop()
		changes, first := make(chan struct{}, 1), make(chan struct{}, 1)
		calls, done := make(chan time.Time, 8), make(chan struct{})
		go func() {
			defer close(done)
			runNativeCatalogWatch(ctx, changes, first, func() nativeRefreshWait {
				calls <- time.Now()
				return nativeRefreshWait{delay: nativeCatalogRefreshInterval}
			})
		}()
		changes <- struct{}{}
		throttled := <-calls
		first <- struct{}{}
		require.Equal(t, throttled, <-calls)
		stop()
		<-done
	})
}
