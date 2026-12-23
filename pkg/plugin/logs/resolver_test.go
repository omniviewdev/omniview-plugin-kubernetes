package logs

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"

	"github.com/omniview/kubernetes/pkg/connid/connidtest"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	siglogs "github.com/omniviewdev/plugin-sdk/pkg/signals/logs"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/omniviewdev/plugin-sdk/pkg/utils/timeutil"
	logsv2 "github.com/omniviewdev/plugin-sdk/pkg/v2/logs"
)

// testLender is a lender over a client that a test made. It counts what it lends: how many leases are
// held and were taken, by which routes, and it says when each lease ended.
type testLender struct {
	client   kubernetes.Interface
	held     atomic.Int32
	taken    atomic.Int32
	released chan struct{}

	mu     sync.Mutex
	routes []resourcev2.AccessRoute
}

func newTestLender(client kubernetes.Interface) *testLender {
	return &testLender{client: client, released: make(chan struct{}, 64)}
}

func (l *testLender) lend(ctx context.Context, route resourcev2.AccessRoute, use func(context.Context, kubernetes.Interface) error) error {
	l.held.Add(1)
	l.taken.Add(1)
	l.mu.Lock()
	l.routes = append(l.routes, route)
	l.mu.Unlock()
	defer func() {
		l.held.Add(-1)
		select { // nobody may be waiting for the signal: it never blocks the lease
		case l.released <- struct{}{}:
		default:
		}
	}()
	return use(ctx, l.client)
}

func (l *testLender) awaitReleased(t *testing.T) {
	t.Helper()
	select {
	case <-l.released:
	case <-time.After(mustHappen):
		t.Fatal("the lease was not given back")
	}
}

func (l *testLender) borrowedBy() []resourcev2.AccessRoute {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]resourcev2.AccessRoute(nil), l.routes...)
}

// asJSON is an object the way an API server writes it.
func asJSON(t *testing.T, kind, apiVersion string, object any) []byte {
	t.Helper()
	raw, err := json.Marshal(object)
	require.NoError(t, err)
	var fields map[string]any
	require.NoError(t, json.Unmarshal(raw, &fields))
	fields["kind"], fields["apiVersion"] = kind, apiVersion
	raw, err = json.Marshal(fields)
	require.NoError(t, err)
	return raw
}

func clientOf(t *testing.T, server *httptest.Server) *kubernetes.Clientset {
	t.Helper()
	client, err := kubernetes.NewForConfig(&rest.Config{Host: server.URL, QPS: -1})
	require.NoError(t, err)
	return client
}

// origin is the origin of a session on a resource called name of the namespace "ns".
func origin(resource, name string) logsv2.SourceOrigin {
	return logsv2.SourceOrigin{
		ResourceKey: resource, ResourceID: name,
		ResourceData: taggedFixture(map[string]any{"metadata": map[string]any{"name": name, "namespace": "ns"}}),
	}
}

func contextOf(ctx context.Context) *types.PluginContext {
	return &types.PluginContext{Context: ctx, Connection: &types.Connection{ID: "selected"}}
}

func newSourceResolvers(l *testLender) sourceResolvers {
	return sourceResolvers{lend: l.lend, clock: timeutil.RealClock{}}
}

// core is the sources of a logs v2 result as the cluster code has them.
func core(sources []logsv2.LogSource) []siglogs.LogSource {
	out := make([]siglogs.LogSource, len(sources))
	for i, source := range sources {
		out[i] = siglogs.LogSource(source)
	}
	return out
}

func TestTheClientIsHeldForAsLongAsTheWatch(t *testing.T) {
	web := map[string]string{"app": "web"}
	watching := make(chan string, 4)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Query().Get("watch") == "true" {
			watching <- r.URL.Path
			w.WriteHeader(http.StatusOK)
			w.(http.Flusher).Flush()
			<-r.Context().Done()
			return
		}
		switch r.URL.Path {
		case "/apis/apps/v1/namespaces/ns/deployments/web":
			_, _ = w.Write(asJSON(t, "Deployment", "apps/v1", testDeployment("web", web)))
		case "/apis/apps/v1/namespaces/ns/replicasets":
			_, _ = w.Write(asJSON(t, "ReplicaSetList", "apps/v1", appsv1.ReplicaSetList{
				ListMeta: metav1.ListMeta{ResourceVersion: "1"},
				Items:    []appsv1.ReplicaSet{*testReplicaSet("web-a", controlledBy("Deployment", "web"), labeledSet(web))},
			}))
		case "/api/v1/namespaces/ns/pods":
			_, _ = w.Write(asJSON(t, "PodList", "v1", corev1.PodList{
				ListMeta: metav1.ListMeta{ResourceVersion: "1"},
				Items:    []corev1.Pod{*testPod("web-a-1", ownedBy("ReplicaSet", "web-a"), labeled(web))},
			}))
		default:
			http.Error(w, "unexpected request "+r.URL.Path, http.StatusForbidden)
		}
	}))
	defer server.Close()
	lease := newTestLender(clientOf(t, server))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	result, err := newSourceResolvers(lease).resolver(resourceDeployments)(contextOf(ctx), logsv2.ResolveRequest{Origin: origin(resourceDeployments, "web"), Watch: true})

	require.NoError(t, err)
	assert.Equal(t, []string{"ns/web-a-1/app"}, idsOf(core(result.Sources)))
	require.NotNil(t, result.Events)
	for range 2 { // the pods and the ReplicaSets
		select {
		case <-watching:
		case <-time.After(mustHappen):
			t.Fatal("a watch was not started")
		}
	}
	select {
	case <-lease.released:
		t.Fatal("the client was given back while a watch runs on it")
	default:
	}
	assert.EqualValues(t, 1, lease.held.Load())

	cancel()
	lease.awaitReleased(t)
	for range result.Events {
	}
	assert.Zero(t, lease.held.Load())
}

func TestTheClientIsGivenBackAtOnceWhenNothingIsFollowed(t *testing.T) {
	api := newFakeAPI(t, testStatefulSet("db", dbLabels))
	api.setPods(dbPod("db-0", ownedBy("StatefulSet", "db")))
	lease := newTestLender(api.kube)

	result, err := newSourceResolvers(lease).resolver(resourceStatefulSets)(contextOf(t.Context()), logsv2.ResolveRequest{Origin: origin(resourceStatefulSets, "db")})

	require.NoError(t, err)
	assert.Equal(t, []string{"ns/db-0/app"}, idsOf(core(result.Sources)))
	assert.Nil(t, result.Events, "a session that does not follow asked for no events")
	lease.awaitReleased(t)
	assert.Empty(t, api.watched("pods"), "no watch")
}

func TestTheEventsOfAResolverAreTheEnginesAndEndWithItsContext(t *testing.T) {
	api := newFakeAPI(t)
	api.setPods(testPod("web-1"))
	lease := newTestLender(api.kube)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	result, err := newSourceResolvers(lease).resolver(resourcePods)(contextOf(ctx), logsv2.ResolveRequest{Origin: origin(resourcePods, "web-1"), Watch: true})

	require.NoError(t, err)
	assert.Equal(t, []string{"ns/web-1/app"}, idsOf(core(result.Sources)))
	w := api.watcher("pods")
	w.Modify(testPod("web-1", notReady))
	select {
	case event := <-result.Events:
		assert.Equal(t, "updated ns/web-1/app", said([]siglogs.SourceEvent{{Type: siglogs.SourceEventType(event.Type), Source: siglogs.LogSource(event.Source), Reason: event.Reason}})[0])
	case <-time.After(mustHappen):
		t.Fatal("no event came")
	}
	cancel()
	for range result.Events {
	}
	lease.awaitReleased(t)
}

func TestAResolverBorrowsTheClientOfTheRouteByTheConnectionID(t *testing.T) {
	// The logs lane builds no client of its own: it borrows the connection's by its ID, which is
	// derived, and never by the name of its kube context.
	connection := connidtest.Connection(t, connidtest.Kubeconfig(t, "prod"), "prod")
	require.NotEqual(t, "prod", connection.ID)
	for _, tc := range []struct {
		name  string
		route *resourcev2.AccessRoute
	}{
		{"no route: the connection of the call", nil},
		{"the route the host gave", &resourcev2.AccessRoute{Connection: connection.ID}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			api := newFakeAPI(t, testStatefulSet("db", dbLabels))
			lease := newTestLender(api.kube)
			from := origin(resourceStatefulSets, "db")
			from.Route = tc.route

			_, err := newSourceResolvers(lease).resolver(resourceStatefulSets)(&types.PluginContext{Context: t.Context(), Connection: connection}, logsv2.ResolveRequest{Origin: from})

			require.NoError(t, err)
			lease.awaitReleased(t)
			assert.Equal(t, []resourcev2.AccessRoute{{Connection: connection.ID}}, lease.borrowedBy())
		})
	}
}

func TestAResolverRefusesAnOriginThatIsNotWhatItSaysBeforeItBorrowsAnything(t *testing.T) {
	ref := func(resource, name, namespace string) *resourcev2.ResourceReference {
		return &resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{
			Provider: "kubernetes", Authority: "host-owned", Type: resource, ID: name,
			Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: namespace}},
		}}
	}
	for _, tc := range []struct {
		name   string
		mutate func(*logsv2.SourceOrigin)
	}{
		{"a route that is not the connection of the call", func(o *logsv2.SourceOrigin) { o.Route = &resourcev2.AccessRoute{Connection: "other"} }},
		{"a route with no connection", func(o *logsv2.SourceOrigin) { o.Route = &resourcev2.AccessRoute{} }},
		{"a reference with no route", func(o *logsv2.SourceOrigin) { o.Reference = ref(resourceStatefulSets, "db", "ns") }},
		{"a reference of another kind of resource", func(o *logsv2.SourceOrigin) {
			o.Reference, o.Route = ref(resourceDeployments, "db", "ns"), &resourcev2.AccessRoute{Connection: "selected"}
		}},
		{"a reference of another resource than the data", func(o *logsv2.SourceOrigin) {
			o.Reference, o.Route = ref(resourceStatefulSets, "other", "ns"), &resourcev2.AccessRoute{Connection: "selected"}
		}},
		{"a reference of another namespace than the data", func(o *logsv2.SourceOrigin) {
			o.Reference, o.Route = ref(resourceStatefulSets, "db", "elsewhere"), &resourcev2.AccessRoute{Connection: "selected"}
		}},
		{"data that is not of the kind", func(o *logsv2.SourceOrigin) {
			o.ResourceData = taggedFixture(map[string]any{"kind": "Deployment", "metadata": map[string]any{"name": "db", "namespace": "ns"}})
		}},
		{"data with no name", func(o *logsv2.SourceOrigin) {
			o.ResourceData = taggedFixture(map[string]any{"metadata": map[string]any{"namespace": "ns"}})
		}},
		{"data with no namespace", func(o *logsv2.SourceOrigin) {
			o.ResourceData = taggedFixture(map[string]any{"metadata": map[string]any{"name": "db"}})
		}},
		{"no data and no reference", func(o *logsv2.SourceOrigin) { o.ResourceData = nil }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			api := newFakeAPI(t, testStatefulSet("db", dbLabels))
			lease := newTestLender(api.kube)
			from := origin(resourceStatefulSets, "db")
			tc.mutate(&from)

			result, err := newSourceResolvers(lease).resolver(resourceStatefulSets)(contextOf(t.Context()), logsv2.ResolveRequest{Origin: from})

			require.Error(t, err)
			assert.Nil(t, result)
			assert.Equal(t, "INVALID_REQUEST", resourcev2.ErrorCode(err))
			assert.Zero(t, lease.taken.Load(), "no client was borrowed")
			assert.Empty(t, api.calls(), "and the cluster was not read")
		})
	}
}

func TestAResolverTakesTheNameAndTheNamespaceOfAReference(t *testing.T) {
	api := newFakeAPI(t, testStatefulSet("db", dbLabels))
	api.setPods(dbPod("db-0", ownedBy("StatefulSet", "db")))
	lease := newTestLender(api.kube)
	from := logsv2.SourceOrigin{
		ResourceKey: resourceStatefulSets, ResourceID: "db",
		Route: &resourcev2.AccessRoute{Connection: "selected"},
		Reference: &resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{
			Provider: "kubernetes", Authority: "host-owned", Type: resourceStatefulSets, ID: "db",
			Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "ns"}},
		}},
	}

	result, err := newSourceResolvers(lease).resolver(resourceStatefulSets)(contextOf(t.Context()), logsv2.ResolveRequest{Origin: from})

	require.NoError(t, err)
	assert.Equal(t, []string{"ns/db-0/app"}, idsOf(core(result.Sources)), "a canonical reference needs no resource data")
	assert.Equal(t, "get statefulsets", api.calls()[0])
}

func TestResolverErrorsKeepTheirClassAndNeverCarryTheClusterText(t *testing.T) {
	for _, tc := range []struct {
		status int
		code   string
	}{
		{http.StatusForbidden, "FORBIDDEN"},
		{http.StatusNotFound, "NOT_FOUND"},
		{http.StatusUnauthorized, "UNAUTHORIZED"},
		{http.StatusServiceUnavailable, "UNAVAILABLE"},
	} {
		t.Run(http.StatusText(tc.status), func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				http.Error(w, "secret kube credential diagnostic", tc.status)
			}))
			defer server.Close()
			lease := newTestLender(clientOf(t, server))

			result, err := newSourceResolvers(lease).resolver(resourceDeployments)(contextOf(t.Context()), logsv2.ResolveRequest{Origin: origin(resourceDeployments, "web"), Watch: true})

			require.Error(t, err)
			assert.Nil(t, result)
			assert.Equal(t, tc.code, resourcev2.ErrorCode(err))
			assert.NotContains(t, err.Error(), "secret")
			lease.awaitReleased(t)
		})
	}
}

func TestAResolverThatCannotListFailsWithTheClassOfTheList(t *testing.T) {
	api := newFakeAPI(t, testStatefulSet("db", dbLabels))
	api.failList("pods", &apierrors.StatusError{ErrStatus: metav1.Status{
		Status: metav1.StatusFailure, Code: 403, Reason: metav1.StatusReasonForbidden, Message: "secret-list-denied",
	}})
	lease := newTestLender(api.kube)

	_, err := newSourceResolvers(lease).resolver(resourceStatefulSets)(contextOf(t.Context()), logsv2.ResolveRequest{Origin: origin(resourceStatefulSets, "db"), Watch: true})

	require.Error(t, err)
	assert.Equal(t, "FORBIDDEN", resourcev2.ErrorCode(err))
	assert.NotContains(t, err.Error(), "secret")
	lease.awaitReleased(t)
}
