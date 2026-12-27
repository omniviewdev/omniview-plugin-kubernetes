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
	"k8s.io/apimachinery/pkg/watch"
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

// A publication that failed is still owed: the watch resumes without repeating its snapshot, so nothing else would ask for it. It waits for the throttle as any refresh
// does.
func TestNativeFirstDefinitionsStayOwedAfterAFailedRefresh(t *testing.T) {
	fixture, client := newRefreshHTTPFixture(t)
	provider := refreshTestProvider()
	ctx, connection := refreshTestContext("first-definitions-fail")
	require.NoError(t, provider.startNativeConnection(ctx, connection, client))
	t.Cleanup(func() { provider.retireNativeCatalog(connection.ID, client) })
	generation := provider.catalogs[connection.ID].generation
	snapshot := &nativeCRDHints{}
	snapshot.observe(watch.Added, definitionObject(t, refreshDefinition("widgets", map[string]string{"v1": "One"})))
	generation.hints.replace(snapshot)
	fail := func(path string) {
		fixture.mu.Lock()
		defer fixture.mu.Unlock()
		fixture.fail = path
	}

	fail("/apis")
	waiting, err := provider.updateNativeCatalog(ctx, connection.ID, client, generation)
	require.Error(t, err)
	require.Positive(t, waiting.delay, "the refresh stays pending")
	require.True(t, generation.hints.awaitsPublication())

	read := fixture.count("")
	waiting, err = provider.updateNativeCatalog(ctx, connection.ID, client, generation)
	require.NoError(t, err)
	require.Positive(t, waiting.delay, "a failed publication is not tried again before the throttle has passed")
	require.Equal(t, read, fixture.count(""))

	fail("")
	expireRefresh(provider, connection.ID)
	_, err = provider.updateNativeCatalog(ctx, connection.ID, client, generation)
	require.NoError(t, err)
	require.False(t, generation.hints.awaitsPublication())
	require.Equal(t, []string{"One"}, columnTitles(presentationOf(t, provider.catalogs[connection.ID].catalog, "k8s:refresh.example/widgets").Columns))
}

// Discovery that keeps failing is tried again soon three times and then left to the slow cadence, and definitions the watch
// takes back are owed to nobody.
func TestNativeFirstDefinitionsStopBeingRetried(t *testing.T) {
	fixture, client := newRefreshHTTPFixture(t)
	provider := refreshTestProvider()
	ctx, connection := refreshTestContext("first-definitions-stop")
	require.NoError(t, provider.startNativeConnection(ctx, connection, client))
	t.Cleanup(func() { provider.retireNativeCatalog(connection.ID, client) })
	fixture.mu.Lock()
	fixture.fail = "/apis"
	fixture.mu.Unlock()
	owe := func() *nativeCatalogGeneration {
		provider.mu.RLock()
		generation := provider.catalogs[connection.ID].generation
		provider.mu.RUnlock()
		snapshot := &nativeCRDHints{}
		snapshot.observe(watch.Added, definitionObject(t, refreshDefinition("widgets", map[string]string{"v1": "One"})))
		generation.hints = nativeCRDHints{}
		generation.hints.replace(snapshot)
		return generation
	}
	attempt := func(generation *nativeCatalogGeneration) time.Duration {
		expireRefresh(provider, connection.ID)
		waiting, err := provider.updateNativeCatalog(ctx, connection.ID, client, generation)
		require.Error(t, err)
		return waiting.delay
	}

	generation := owe()
	for retry := range 3 {
		require.Positive(t, attempt(generation), "quick retry %d", retry+1)
	}
	require.Zero(t, attempt(generation), "after three quick retries the fallback takes over")
	require.Zero(t, attempt(generation))

	generation = owe()
	require.True(t, generation.hints.clear())
	require.False(t, generation.hints.awaitsPublication())
	require.Zero(t, attempt(generation), "definitions that were withdrawn are not retried")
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
			runNativeCatalogWatch(ctx, changes, first, nil, func() nativeRefreshWait {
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
