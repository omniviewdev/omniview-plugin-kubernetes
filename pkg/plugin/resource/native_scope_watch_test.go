package resource

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	k8serrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	k8sfake "k8s.io/client-go/kubernetes/fake"
	clienttesting "k8s.io/client-go/testing"
	"k8s.io/client-go/tools/cache"
)

// scopeGuard bounds a wait that an event ends; a test that reaches it has failed, none depends on it.
const scopeGuard = 10 * time.Second

var scopeWatchRoute = resourcev2.AccessRoute{Connection: "cluster"}

var namespacesKind = theThirteenKinds[1]

// scopeWatchFixture is a provider with one started connection to a cluster that serves namespaces.
type scopeWatchFixture struct {
	t        *testing.T
	api      *countAPI
	client   *clients.ClientSet
	kube     *k8sfake.Clientset
	provider *kubernetesProvider
}

func newScopeWatchFixture(t *testing.T, names ...string) *scopeWatchFixture {
	t.Helper()
	api := newCountAPI(t, namespacesKind)
	for _, name := range names {
		api.with(namespacesKind, namespacesKind.object("", name))
	}
	kube := k8sfake.NewClientset()
	client := &clients.ClientSet{DynamicClient: api.client(), KubeClient: kube}
	t.Cleanup(client.ShutdownInformers)
	controller, err := resourcev2.NewController(resourcev2.Config[clients.ClientSet]{
		Catalog: func(context.Context, resourcev2.CatalogRequest) (resourcev2.Catalog, error) {
			return resourcev2.Catalog{}, nil
		},
		Lifecycle: &resourcev2.Lifecycle[clients.ClientSet]{
			LoadConnections: func(context.Context) ([]types.Connection, error) {
				return []types.Connection{{ID: scopeWatchRoute.Connection, Name: "Cluster"}}, nil
			},
			CreateClient:  func(context.Context, types.Connection) (*clients.ClientSet, error) { return client, nil },
			DestroyClient: func(context.Context, *clients.ClientSet) error { return nil },
		},
	})
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, controller.Close()) })
	_, err = controller.LoadConnections(context.Background())
	require.NoError(t, err)
	_, err = controller.StartConnection(context.Background(), scopeWatchRoute.Connection)
	require.NoError(t, err)
	return &scopeWatchFixture{t: t, api: api, client: client, kube: kube, provider: &kubernetesProvider{Controller: controller, connections: &kubeConnectionProvider{}}}
}

// scopeWatch is one open watch: the signals it gave and how it ended.
type scopeWatch struct {
	signals chan struct{}
	ended   chan error
	cancel  context.CancelFunc
}

func (f *scopeWatchFixture) watch(dimension string) *scopeWatch {
	f.t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	w := &scopeWatch{signals: make(chan struct{}, 64), ended: make(chan error, 1), cancel: cancel}
	f.t.Cleanup(cancel)
	go func() {
		w.ended <- f.provider.WatchScopeValues(ctx, scopeWatchRoute, dimension, func() {
			select {
			case w.signals <- struct{}{}:
			default:
			}
		})
	}()
	return w
}

// signal waits for the next signal. A watch that ends first has failed the wait.
func (w *scopeWatch) signal(t *testing.T) {
	t.Helper()
	select {
	case <-w.signals:
	case err := <-w.ended:
		t.Fatalf("the watch ended before it signalled: %v", err)
	case <-time.After(scopeGuard):
		t.Fatal("no signal")
	}
}

func (w *scopeWatch) end(t *testing.T) error {
	t.Helper()
	select {
	case err := <-w.ended:
		return err
	case <-time.After(scopeGuard):
		t.Fatal("the watch did not end")
		return nil
	}
}

// seeing opens a source of the namespaces, as a Namespaces list page does, and tells of each namespace it is told of by its watch.
func (f *scopeWatchFixture) seeing() (*clients.InformerLease, <-chan string) {
	f.t.Helper()
	seen := make(chan string, 64)
	lease, err := f.client.AcquireInformer(context.Background(), "", namespacesKind.gvr, cache.ResourceEventHandlerFuncs{
		AddFunc: func(obj any) { seen <- obj.(*unstructured.Unstructured).GetName() },
	})
	require.NoError(f.t, err)
	f.t.Cleanup(func() { _ = lease.Close() })
	ctx, cancel := context.WithTimeout(context.Background(), scopeGuard)
	defer cancel()
	require.True(f.t, cache.WaitForCacheSync(ctx.Done(), lease.HasSynced), "the source did not sync")
	return lease, seen
}

// watches is the number of native watches of the namespaces the cluster was asked for.
func (f *scopeWatchFixture) watches() int {
	n := 0
	for _, request := range f.api.served() {
		if request.Watch && request.Resource == "v1/namespaces" {
			n++
		}
	}
	return n
}

func awaitSeen(t *testing.T, seen <-chan string) string {
	t.Helper()
	select {
	case name := <-seen:
		return name
	case <-time.After(scopeGuard):
		t.Fatal("the source was not told of the namespace")
		return ""
	}
}

func (f *scopeWatchFixture) relabel(name string) {
	f.api.mu.Lock()
	defer f.api.mu.Unlock()
	for _, object := range f.api.collection(namespacesKind).objects {
		if object.GetName() == name {
			object.SetLabels(map[string]string{"team": "a"})
			f.api.broadcast(namespacesKind, "MODIFIED", object)
			return
		}
	}
	f.t.Fatalf("no namespace %s", name)
}

func TestScopeValuesWatchIsAdvertised(t *testing.T) {
	f := newScopeWatchFixture(t)
	features, err := f.provider.Features(context.Background())
	require.NoError(t, err)
	assert.True(t, features.Has(resourcev2.FeatureScopeValuesWatch))
	assert.True(t, features.Has(resourcev2.FeatureScopeValues))
}

func TestScopeValuesWatchOfAnotherDimensionIsUnsupported(t *testing.T) {
	f := newScopeWatchFixture(t, "default")
	called := false
	err := f.provider.WatchScopeValues(context.Background(), scopeWatchRoute, "name", func() { called = true })
	require.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
	assert.False(t, called)
	assert.Empty(t, f.api.served(), "a dimension the plugin does not declare asks the cluster nothing")
}

func TestScopeValuesWatchSignalsOnceItIsLiveAndAgainForEachCreateAndDelete(t *testing.T) {
	f := newScopeWatchFixture(t, "default", "team-a")
	w := f.watch("namespace")
	w.signal(t) // live: the host reads now

	f.api.add(namespacesKind, namespacesKind.object("", "team-b"))
	w.signal(t)

	f.api.remove(namespacesKind, "", "team-a")
	w.signal(t)
}

func TestScopeValuesWatchDoesNotSignalForEachNamespaceItStartsWith(t *testing.T) {
	f := newScopeWatchFixture(t, "a", "b", "c", "d", "e")
	_, seen := f.seeing()
	for range 5 {
		awaitSeen(t, seen)
	}
	w := f.watch("namespace")
	w.signal(t)
	f.api.add(namespacesKind, namespacesKind.object("", "f"))
	w.signal(t)
	// the source has told of "f" too, in the order it tells of everything; the watch has told of it once and of nothing else
	for awaitSeen(t, seen) != "f" {
	}
	select {
	case <-w.signals:
		t.Fatal("a second signal: the namespaces it started with were told of one by one")
	default:
	}
}

// The set of names does not change when a namespace does: its labels are not what the picker lists.
func TestScopeValuesWatchDoesNotSignalForANamespaceThatChanges(t *testing.T) {
	f := newScopeWatchFixture(t, "default", "team-a")
	_, seen := f.seeing()
	for range 2 {
		awaitSeen(t, seen)
	}
	w := f.watch("namespace")
	w.signal(t)

	f.relabel("team-a")
	f.api.add(namespacesKind, namespacesKind.object("", "team-b")) // events reach a handler in order: after this one, the update has been told of if it ever is
	w.signal(t)
	for awaitSeen(t, seen) != "team-b" {
	}
	select {
	case <-w.signals:
		t.Fatal("the update of a namespace was signalled")
	default:
	}
}

func TestScopeValuesWatchCancelReturnsTheContextErrorAndReleasesItsWatch(t *testing.T) {
	f := newScopeWatchFixture(t, "default")
	w := f.watch("namespace")
	w.signal(t)
	require.Equal(t, 1, f.watches(), "the watch opened the one native watch of the namespaces")

	w.cancel()
	require.ErrorIs(t, w.end(t), context.Canceled)

	// nobody holds the source now: the next to ask opens a native list again
	f.seeing()
	assert.Equal(t, 2, f.watches())
}

func TestScopeValuesWatchEndsWhenTheClientsInformersAreShutDown(t *testing.T) {
	f := newScopeWatchFixture(t, "default")
	w := f.watch("namespace")
	w.signal(t)
	f.client.ShutdownInformers() // what a refresh or a stop of the connection does first
	require.NoError(t, w.end(t), "the watch cannot continue and the host may open it again")
}

func TestScopeValuesWatchSharesTheSourceOfAListOfNamespaces(t *testing.T) {
	f := newScopeWatchFixture(t, "default", "team-a")
	f.seeing()
	before := f.api.served()
	require.NotEmpty(t, before)

	w := f.watch("namespace")
	w.signal(t)
	f.api.add(namespacesKind, namespacesKind.object("", "team-b"))
	w.signal(t)
	assert.Len(t, f.api.served(), len(before), "no list and no watch beyond the ones of the source that was open")
	assert.Equal(t, 1, f.watches())
	assert.Empty(t, f.api.lists("namespaces"))
}

func TestScopeValuesWatchOfAClusterThatRefusesTheListEndsWithTheErrorOfScopeValues(t *testing.T) {
	f := newScopeWatchFixture(t, "default")
	f.api.forbidden["v1/namespaces"] = true
	f.kube.PrependReactor("list", "namespaces", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, k8serrors.NewForbidden(schema.GroupResource{Resource: "namespaces"}, "", errors.New("RBAC"))
	})
	_, read := f.provider.ScopeValues(context.Background(), scopeWatchRoute, "namespace")
	require.Error(t, read)

	w := f.watch("namespace")
	err := w.end(t)
	require.Error(t, err)
	assert.True(t, k8serrors.IsForbidden(err), "%v", err)
	assert.Equal(t, resourcev2.ErrorCode(classifyResourceError(read)), resourcev2.ErrorCode(classifyResourceError(err)))
	assert.Equal(t, "FORBIDDEN", resourcev2.ErrorCode(classifyResourceError(err)))
	select {
	case <-w.signals:
		t.Fatal("a watch that could not list signalled")
	default:
	}
}
