package resource

import (
	"context"
	"errors"
	"net/http"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	sdktypes "github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/require"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/dynamic"
	k8sfake "k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/metadata"
	"k8s.io/client-go/rest"
	k8stesting "k8s.io/client-go/testing"
)

func TestNativeCatalogWatchCoalescesAndTrailsDiscovery(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, stop := context.WithCancel(t.Context())
		defer stop()
		changes := make(chan struct{}, 1)
		signal := func() {
			select {
			case changes <- struct{}{}:
			default:
			}
		}
		active, acquiring := make(chan struct{}), make(chan struct{})
		done := make(chan struct{})
		calls := make(chan time.Time, 8)
		go func() {
			defer close(done)
			n := 0
			runNativeCatalogWatch(ctx, changes, nil, nil, func() nativeRefreshWait {
				n++
				calls <- time.Now()
				switch n {
				case 1:
					return nativeRefreshWait{active: active}
				case 2:
					return nativeRefreshWait{delay: nativeCatalogRefreshInterval}
				case 3:
					select {
					case <-acquiring:
					case <-ctx.Done():
					}
				}
				return nativeRefreshWait{}
			})
		}()
		before := time.Now()
		signal()
		synctest.Wait()
		time.Sleep(nativeDiscoveryDebounce / 2)
		signal()
		first := <-calls
		require.Equal(t, nativeDiscoveryDebounce, first.Sub(before), "a burst must not postpone discovery")

		signal()
		close(active)
		afterActive := <-calls
		require.Equal(t, first, afterActive, "a joined acquisition must not consume the registration change")
		signal()
		synctest.Wait()
		third := <-calls
		require.Equal(t, nativeCatalogRefreshInterval, third.Sub(afterActive), "changes share the pending throttled read")

		signal() // Arrived after the third acquisition began; it needs one trailing read.
		signal()
		close(acquiring)
		trailing := <-calls
		require.Equal(t, nativeDiscoveryDebounce, trailing.Sub(third))
		require.Equal(t, nativeDiscoveryFallback, (<-calls).Sub(trailing), "an API may change without any registration event")
		stop()
		<-done
	})
}

type registrationWatcher struct {
	metadata.ResourceInterface
	open func(context.Context, metav1.ListOptions) (watch.Interface, error)
}

func (w registrationWatcher) Watch(ctx context.Context, options metav1.ListOptions) (watch.Interface, error) {
	return w.open(ctx, options)
}

func TestNativeCatalogWatchRetriesDeniedRegistrationWithoutReconnectStorm(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, stop := context.WithCancel(t.Context())
		defer stop()
		opened := make(chan metav1.ListOptions)
		stream, reconnected := watch.NewRaceFreeFake(), watch.NewRaceFreeFake()
		startedAt := time.Now()
		w := registrationWatcher{open: func(ctx context.Context, options metav1.ListOptions) (watch.Interface, error) {
			select {
			case opened <- options:
			case <-ctx.Done():
				return nil, ctx.Err()
			}
			if time.Now().Before(startedAt.Add(nativeDiscoveryFallback)) {
				return nil, apierrors.NewForbidden(schema.GroupResource{Group: "apiextensions.k8s.io", Resource: "customresourcedefinitions"}, "", errors.New("not permitted"))
			}
			if options.ResourceVersion == "" {
				return stream, nil
			}
			return reconnected, nil
		}}
		changes, done := make(chan struct{}, 1), make(chan struct{})
		go func() {
			defer close(done)
			watchNativeRegistration(ctx, w, func(bool) {
				select {
				case changes <- struct{}{}:
				case <-ctx.Done():
				}
			}, nil)
		}()
		first := <-opened
		require.Empty(t, first.ResourceVersion)
		require.True(t, first.AllowWatchBookmarks)
		synctest.Wait()
		time.Sleep(nativeCatalogRefreshInterval)
		synctest.Wait()
		require.Zero(t, len(changes), "a refusal does not masquerade as a registration change")
		require.Empty(t, (<-opened).ResourceVersion)
		require.Equal(t, nativeDiscoveryFallback, time.Since(startedAt))
		<-changes // Catch up after the period in which no watch was authorized.
		stream.Action(watch.Bookmark, &metav1.PartialObjectMetadata{ObjectMeta: metav1.ObjectMeta{ResourceVersion: "7"}})
		synctest.Wait()
		require.Zero(t, len(changes))
		stream.Modify(&metav1.PartialObjectMetadata{ObjectMeta: metav1.ObjectMeta{ResourceVersion: "8"}})
		<-changes
		stream.Stop()
		require.Equal(t, "8", (<-opened).ResourceVersion, "reconnection continues the observed stream")
		synctest.Wait()
		require.Zero(t, len(changes), "ordinary reconnect is not an event")
		stop()
		<-done
		require.True(t, reconnected.IsStopped(), "retirement must stop the stream")
	})
}

func receiveNativeCatalogWatch[T any](t *testing.T, ctx context.Context, result <-chan T) T {
	t.Helper()
	select {
	case value := <-result:
		return value
	case <-ctx.Done():
		t.Fatal("discovery observation did not complete before its test deadline")
		var zero T
		return zero
	}
}

func TestNativeCatalogWatchPublishesInventoryWithoutEnumerationAndStops(t *testing.T) {
	ctx, stop := context.WithTimeout(t.Context(), 5*time.Second)
	defer stop()
	fixture, client := newRefreshHTTPFixture(t)
	client.RESTConfig = &rest.Config{Host: fixture.url}
	registrations, err := metadata.NewForConfig(client.RESTConfig)
	require.NoError(t, err)
	client.MetadataClient = registrations
	client.DynamicClient, err = dynamic.NewForConfig(client.RESTConfig)
	require.NoError(t, err)
	connection := sdktypes.Connection{ID: "watch", Data: map[string]any{"watchScopeMode": "auto"}}
	provider := refreshTestProvider()
	admit := make(chan struct{})
	type request struct{ path, watch, accept string }
	opened, closed := make(chan request, 2), make(chan string, 2)
	const crds = "/apis/apiextensions.k8s.io/v1/customresourcedefinitions"
	const services = "/apis/apiregistration.k8s.io/v1/apiservices"
	fixture.mu.Lock()
	fixture.hook = func(w http.ResponseWriter, r *http.Request) bool {
		path := r.URL.Path
		// The catalog reads who serves each group version with a list; the watch is what this test gates.
		if (path != crds && path != services) || r.URL.Query().Get("watch") != "true" {
			return false
		}
		opened <- request{path, r.URL.Query().Get("watch"), r.Header.Get("Accept")}
		select {
		case <-admit:
		case <-r.Context().Done():
			return true
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		closed <- path
		return true
	}
	fixture.mu.Unlock()
	controller, err := resourcev2.NewController(resourcev2.Config[clients.ClientSet]{
		DynamicSources:      true,
		Catalog:             provider.catalog,
		ResolveRegistration: provider.registration,
		ConnectionMetadata:  provider.connectionMetadataFacts,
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
	_, err = provider.LoadConnections(ctx)
	require.NoError(t, err)
	_, err = provider.StartConnection(ctx, connection.ID)
	require.NoError(t, err)
	before, err := provider.RefreshConnectionMetadata(ctx, connection.ID)
	require.NoError(t, err)
	old := before.Entries[FactDiscoveryInventoryRevision]
	require.Equal(t, "current", old.State)
	require.Regexp(t, `^[0-9a-f]{64}$`, old.Value)
	a, b := receiveNativeCatalogWatch(t, ctx, opened), receiveNativeCatalogWatch(t, ctx, opened)
	require.ElementsMatch(t, []string{crds, services}, []string{a.path, b.path})
	for _, got := range []request{a, b} {
		require.Equal(t, "true", got.watch)
		// Definitions are read whole, for the presentation of their types; an APIService only as metadata.
		if got.path == crds {
			require.NotContains(t, got.accept, "PartialObjectMetadata")
		} else {
			require.Contains(t, got.accept, "as=PartialObjectMetadata")
		}
	}

	watchCtx, cancelWatch := context.WithCancel(ctx)
	defer cancelWatch()
	updates := make(chan resourcev2.ConnectionMetadataSnapshot, 1)
	watchDone := make(chan error, 1)
	go func() {
		watchDone <- provider.WatchConnectionMetadata(watchCtx, func(event resourcev2.ConnectionMetadataEvent) error {
			entry := event.Snapshot.Entries[FactDiscoveryInventoryRevision]
			if entry.State != "current" || entry.Value == old.Value {
				return nil
			}
			select {
			case updates <- event.Snapshot:
			case <-watchCtx.Done():
			}
			return nil
		})
	}()
	kube := client.KubeClient.(*k8sfake.Clientset)
	kube.ClearActions()
	fixture.mu.Lock()
	fixture.documents["/apis/refresh.example/v2"] = `{"groupVersion":"refresh.example/v2","resources":[{"name":"widgets","kind":"Widget","namespaced":true,"verbs":["get","list"]},{"name":"gadgets","kind":"Gadget","verbs":["get","list"]}]}`
	fixture.mu.Unlock()
	expireRefresh(provider, connection.ID)
	close(admit)
	updated := receiveNativeCatalogWatch(t, ctx, updates)
	provider.mu.RLock()
	installed := provider.catalogs[connection.ID].rbacTargets.revision
	provider.mu.RUnlock()
	require.Equal(t, installed, updated.Entries[FactDiscoveryInventoryRevision].Value)
	require.Equal(t, before.Entries[FactServer], updated.Entries[FactServer], "catalog invalidation must not re-probe server facts")
	actions := kube.Actions()
	require.Len(t, actions, 1, "reconciliation must not enumerate namespaces, nodes, or other objects")
	require.True(t, actions[0].Matches("get", "namespaces"))
	require.Equal(t, "kube-system", actions[0].(k8stesting.GetAction).GetName())

	_, err = provider.StopConnection(ctx, connection.ID)
	require.NoError(t, err)
	require.ElementsMatch(t, []string{crds, services}, []string{receiveNativeCatalogWatch(t, ctx, closed), receiveNativeCatalogWatch(t, ctx, closed)})
	retired, err := provider.GetConnectionMetadata(ctx, connection.ID)
	require.NoError(t, err)
	require.False(t, retired.Active)
	require.Equal(t, "stale", retired.Entries[FactDiscoveryInventoryRevision].State)
	cancelWatch()
	require.ErrorIs(t, receiveNativeCatalogWatch(t, ctx, watchDone), context.Canceled)
}

func TestNativeCatalogWatchCannotPublishFromRetiredClient(t *testing.T) {
	ctx, stop := context.WithTimeout(t.Context(), 5*time.Second)
	defer stop()
	fixture, client := newRefreshHTTPFixture(t)
	_, replacement := newRefreshHTTPFixture(t)
	provider := refreshTestProvider()
	connection := sdktypes.Connection{ID: "race"}
	ctx = resourcev2.WithSession(ctx, resourcev2.Session{Connection: &connection})
	require.NoError(t, provider.startNativeConnection(ctx, connection, client))
	t.Cleanup(func() { provider.retireNativeCatalog(connection.ID, client) })
	generation := provider.catalogs[connection.ID].generation
	expireRefresh(provider, connection.ID)
	entered, release := make(chan struct{}), make(chan struct{})
	var unblock sync.Once
	defer unblock.Do(func() { close(release) })
	fixture.mu.Lock()
	fixture.hook = func(_ http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/api" {
			close(entered)
			select {
			case <-release:
			case <-r.Context().Done():
			}
		}
		return false
	}
	fixture.mu.Unlock()
	finished := make(chan error, 1)
	go func() {
		_, err := provider.updateNativeCatalog(ctx, connection.ID, client, generation)
		finished <- err
	}()
	receiveNativeCatalogWatch(t, ctx, entered)
	require.NoError(t, provider.startNativeConnection(ctx, connection, replacement))
	t.Cleanup(func() { provider.retireNativeCatalog(connection.ID, replacement) })
	current := provider.catalogs[connection.ID]
	require.False(t, provider.retireNativeCatalog(connection.ID, client), "an old teardown must not retire a replacement")
	unblock.Do(func() { close(release) })
	require.Equal(t, "RESET_REQUIRED", resourcev2.ErrorCode(receiveNativeCatalogWatch(t, ctx, finished)))
	require.Same(t, current, provider.catalogs[connection.ID])
}
