package clients

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/stretchr/testify/require"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/codes"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/dynamic"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/rest"
	k8stesting "k8s.io/client-go/testing"
	"k8s.io/client-go/tools/cache"
)

var podsGVR = schema.GroupVersionResource{Version: "v1", Resource: "pods"}
var nodesGVR = schema.GroupVersionResource{Version: "v1", Resource: "nodes"}
var servicesGVR = schema.GroupVersionResource{Version: "v1", Resource: "services"}

type ownedNativeWatch struct {
	*watch.RaceFreeFakeWatcher
	key informerKey
	// selector is the field selector the WATCH asked the API server for.
	selector string
	stopped  chan struct{}
	once     sync.Once
}

func (w *ownedNativeWatch) Stop() {
	w.once.Do(func() {
		w.RaceFreeFakeWatcher.Stop()
		close(w.stopped)
	})
}

func nativeLeaseClient(t *testing.T) (*ClientSet, <-chan *ownedNativeWatch) {
	t.Helper()
	dynamicClient := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{
		podsGVR: "PodList", nodesGVR: "NodeList", servicesGVR: "ServiceList",
	})
	started := make(chan *ownedNativeWatch, 128)
	dynamicClient.PrependWatchReactor("*", func(action k8stesting.Action) (bool, watch.Interface, error) {
		w := &ownedNativeWatch{RaceFreeFakeWatcher: watch.NewRaceFreeFake(), key: informerKey{namespace: action.GetNamespace(), resource: action.GetResource()}, selector: action.(k8stesting.WatchAction).GetWatchRestrictions().Fields.String(), stopped: make(chan struct{})}
		started <- w
		return true, w, nil
	})
	client := &ClientSet{DynamicClient: dynamicClient}
	t.Cleanup(client.ShutdownInformers)
	return client, started
}

func receiveNativeWatch(t *testing.T, started <-chan *ownedNativeWatch) *ownedNativeWatch {
	t.Helper()
	select {
	case w := <-started:
		return w
	case <-time.After(5 * time.Second):
		t.Fatal("native watch did not start")
		return nil
	}
}

func waitNativeStop(t *testing.T, w *ownedNativeWatch) {
	t.Helper()
	select {
	case <-w.stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("native watch did not stop")
	}
}

func syncLease(t *testing.T, lease *InformerLease) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	require.True(t, cache.WaitForCacheSync(ctx.Done(), lease.HasSynced))
}

func TestInformerRequestSpansFollowOpenerThroughRetryAndWatchHeaders(t *testing.T) {
	exporter := tracetest.NewInMemoryExporter()
	provider := sdktrace.NewTracerProvider(sdktrace.WithSyncer(exporter))
	previous := otel.GetTracerProvider()
	otel.SetTracerProvider(provider)
	defer otel.SetTracerProvider(previous)
	defer func() { require.NoError(t, provider.Shutdown(context.Background())) }()
	ctx, parent := provider.Tracer("test").Start(t.Context(), "snapshot")
	defer parent.End()

	var attempts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Query().Get("watch") == "true" {
			w.(http.Flusher).Flush()
			<-r.Context().Done()
			return
		}
		if attempts.Add(1) == 1 {
			w.Header().Set("Retry-After", "0")
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","message":"canary-provider","code":429}`))
			return
		}
		_, _ = w.Write([]byte(`{"kind":"PodList","apiVersion":"v1","metadata":{"resourceVersion":"41"},"items":[]}`))
	}))
	defer server.Close()
	dyn, err := dynamic.NewForConfig(&rest.Config{Host: server.URL, WrapTransport: diag.Transport})
	require.NoError(t, err)
	client := &ClientSet{DynamicClient: dyn}
	lease, err := client.AcquireInformer(ctx, "canary-namespace", podsGVR, cache.ResourceEventHandlerFuncs{},
		ObjectName("canary-name"), WithListProbe(func(err error) error { return err }))
	require.NoError(t, err)
	defer func() { require.NoError(t, lease.Close()) }()

	// No body bytes have arrived and the lease is still active.
	require.Eventually(t, func() bool { return len(exporter.GetSpans()) >= 3 }, 5*time.Second, 10*time.Millisecond)
	spans := exporter.GetSpans()
	require.Len(t, spans, 3)
	for i, span := range spans {
		require.Equal(t, "resource.provider.request", span.Name)
		require.Equal(t, parent.SpanContext().TraceID(), span.SpanContext.TraceID())
		require.Equal(t, parent.SpanContext().SpanID(), span.Parent.SpanID())
		attrs := map[string]any{}
		for _, attr := range span.Attributes {
			attrs[string(attr.Key)] = attr.Value.AsInterface()
		}
		require.Equal(t, []string{"list", "list", "watch"}[i], attrs["omniview.op.name"])
		require.Equal(t, []int64{1, 2, 1}[i], attrs["attempt"])
		require.Equal(t, []int64{429, 200, 200}[i], attrs["http.response.status_code"])
		require.Equal(t, "pod", attrs["omniview.resource.kind"])
		require.Equal(t, "GET", attrs["http.request.method"])
		require.Equal(t, "kubernetes", attrs["plugin_id"])
		if i == 0 {
			require.Equal(t, codes.Error, span.Status.Code)
			require.Equal(t, "UNAVAILABLE", attrs["omniview.error.code"])
			require.Equal(t, "unavailable", attrs["error.type"])
			require.Equal(t, "error", attrs["omniview.outcome"])
			require.Len(t, attrs, 9)
		} else {
			require.Equal(t, "success", attrs["omniview.outcome"])
			require.Len(t, attrs, 7)
		}
		require.Empty(t, span.Events)
		require.NotContains(t, span.Status.Description, "canary")
	}
}

func TestNamedProbeStartsWatchAtCompleteListRevision(t *testing.T) {
	for _, tc := range []struct {
		name, revision, continuation, wantRevision string
		wantLists                                  int
	}{
		{"complete", "41", "", "41", 1},
		{"partial", "41", "next", "52", 2},
		{"unversioned", "", "", "52", 2},
		{"unspecified", "0", "", "52", 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client, started := nativeLeaseClient(t)
			native := client.DynamicClient.(*dynamicfake.FakeDynamicClient)
			lists := 0
			native.PrependReactor("list", "pods", func(action k8stesting.Action) (bool, runtime.Object, error) {
				lists++
				list := &unstructured.UnstructuredList{Items: []unstructured.Unstructured{}}
				list.SetAPIVersion("v1")
				list.SetKind("PodList")
				list.SetResourceVersion("52")
				if lists == 1 {
					list.SetResourceVersion(tc.revision)
					list.SetContinue(tc.continuation)
				}
				return true, list, nil
			})
			options := []InformerOption{ObjectName("api"), WithListProbe(func(err error) error { return err })}
			lease, err := client.AcquireInformer(t.Context(), "team-a", podsGVR, cache.ResourceEventHandlerFuncs{}, options...)
			require.NoError(t, err)
			t.Cleanup(func() { require.NoError(t, lease.Close()) })
			w := receiveNativeWatch(t, started)
			require.Equal(t, "metadata.name=api", w.selector)
			actions := native.Actions()
			require.Len(t, actions, tc.wantLists+1)
			for _, action := range actions[:tc.wantLists] {
				require.Equal(t, "metadata.name=api", action.(k8stesting.ListAction).GetListRestrictions().Fields.String())
			}
			require.Equal(t, tc.wantRevision, actions[tc.wantLists].(k8stesting.WatchAction).GetWatchRestrictions().ResourceVersion)

		})
	}
}

// A second reader of a source that shows the clients may list asks the API
// server nothing. Anything the source has not shown is probed.
func TestListProbeIsSkippedOnlyForWhatTheSourceHasShown(t *testing.T) {
	refusal := apierrors.NewForbidden(podsGVR.GroupResource(), "", errors.New("revoked"))
	open := func(t *testing.T) (*ClientSet, *atomic.Bool, *atomic.Int32, *ownedNativeWatch) {
		client, started := nativeLeaseClient(t)
		refuse, lists := new(atomic.Bool), new(atomic.Int32)
		native := client.DynamicClient.(*dynamicfake.FakeDynamicClient)
		native.PrependReactor("list", "*", func(k8stesting.Action) (bool, runtime.Object, error) {
			lists.Add(1)
			return refuse.Load(), nil, refusal
		})
		native.PrependWatchReactor("*", func(k8stesting.Action) (bool, watch.Interface, error) {
			return refuse.Load(), nil, refusal
		})
		first, err := client.AcquireInformer(t.Context(), "team-a", podsGVR, cache.ResourceEventHandlerFuncs{}, WithListProbe(passClassifier))
		require.NoError(t, err)
		t.Cleanup(func() { require.NoError(t, first.Close()) })
		w := receiveNativeWatch(t, started)
		syncLease(t, first)
		require.EqualValues(t, 2, lists.Load(), "the probe and the informer's own list")
		return client, refuse, lists, w
	}
	acquire := func(t *testing.T, client *ClientSet, namespace string, options ...InformerOption) error {
		lease, err := client.AcquireInformer(t.Context(), namespace, podsGVR, cache.ResourceEventHandlerFuncs{}, append(options, WithListProbe(passClassifier))...)
		if err == nil {
			t.Cleanup(func() { require.NoError(t, lease.Close()) })
		}
		return err
	}

	t.Run("the same selection", func(t *testing.T) {
		client, _, lists, _ := open(t)
		require.NoError(t, acquire(t, client, "team-a"))
		require.EqualValues(t, 2, lists.Load(), "a synced source was probed again")
	})
	t.Run("another selection or other clients", func(t *testing.T) {
		client, refuse, _, _ := open(t)
		refuse.Store(true)
		require.ErrorIs(t, acquire(t, client, "team-b"), refusal)
		require.ErrorIs(t, acquire(t, client, ""), refusal)
		require.ErrorIs(t, acquire(t, client, "team-a", ObjectName("api")), refusal)
		require.ErrorIs(t, acquire(t, &ClientSet{DynamicClient: client.DynamicClient}, "team-a"), refusal)
	})
	t.Run("a source that was refused, until it recovers", func(t *testing.T) {
		client, refuse, lists, w := open(t)
		refuse.Store(true)
		w.RaceFreeFakeWatcher.Stop()
		require.Eventually(t, func() bool { return lists.Load() > 2 }, 10*time.Second, time.Millisecond, "the informer did not list again")
		require.ErrorIs(t, acquire(t, client, "team-a"), refusal)

		refuse.Store(false)
		require.Eventually(t, func() bool {
			before := lists.Load()
			require.NoError(t, acquire(t, client, "team-a"))
			return lists.Load() == before
		}, 20*time.Second, 10*time.Millisecond, "a recovered source is probed for ever")
	})
	t.Run("a source that has not listed yet", func(t *testing.T) {
		client, _ := nativeLeaseClient(t)
		var lists atomic.Int32
		client.DynamicClient.(*dynamicfake.FakeDynamicClient).PrependReactor("list", "pods", func(k8stesting.Action) (bool, runtime.Object, error) {
			return lists.Add(1) > 1, nil, refusal // only the first reader's probe is answered
		})
		require.NoError(t, acquire(t, client, "team-a"))
		require.Eventually(t, func() bool { return lists.Load() > 1 }, 5*time.Second, time.Millisecond)
		require.ErrorIs(t, acquire(t, client, "team-a"), refusal)
	})
}

func TestInformerLeaseFinalConsumerStopsNativeSourceAndReacquires(t *testing.T) {
	for _, tc := range []struct {
		name      string
		namespace string
		gvr       schema.GroupVersionResource
		kind      string
	}{
		{name: "namespace", namespace: "team-a", gvr: podsGVR, kind: "Pod"},
		{name: "all-namespaces", gvr: podsGVR, kind: "Pod"},
		{name: "cluster", gvr: nodesGVR, kind: "Node"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client, started := nativeLeaseClient(t)
			ctx := context.Background()
			first, err := client.AcquireInformer(ctx, tc.namespace, tc.gvr, cache.ResourceEventHandlerFuncs{})
			require.NoError(t, err)
			t.Cleanup(func() { require.NoError(t, first.Close()) })
			w := receiveNativeWatch(t, started)
			require.Equal(t, informerKey{namespace: tc.namespace, resource: tc.gvr}, w.key)
			syncLease(t, first)

			adds := make(chan string, 4)
			second, err := client.AcquireInformer(ctx, tc.namespace, tc.gvr, cache.ResourceEventHandlerFuncs{AddFunc: func(obj interface{}) { adds <- obj.(*unstructured.Unstructured).GetName() }})
			require.NoError(t, err)
			t.Cleanup(func() { require.NoError(t, second.Close()) })
			require.Same(t, first.Informer, second.Informer)
			syncLease(t, second)
			require.NoError(t, first.Close())
			select {
			case <-w.stopped:
				t.Fatal("first consumer stopped a source still in use")
			default:
			}
			stale := &unstructured.Unstructured{Object: map[string]interface{}{"apiVersion": "v1", "kind": tc.kind, "metadata": map[string]interface{}{"name": "old", "namespace": tc.namespace}}}
			w.Add(stale)
			select {
			case name := <-adds:
				require.Equal(t, "old", name)
			case <-time.After(5 * time.Second):
				t.Fatal("remaining consumer lost native events")
			}
			require.NoError(t, second.Close())
			waitNativeStop(t, w)
			require.Empty(t, client.informers, "final release must evict the cache owner")
			select {
			case <-started:
				t.Fatal("shared interests opened more than one native watch")
			default:
			}

			fresh := stale.DeepCopy()
			fresh.SetName("fresh")
			_, err = client.DynamicClient.Resource(tc.gvr).Namespace(tc.namespace).Create(ctx, fresh, metav1.CreateOptions{})
			require.NoError(t, err)
			third, err := client.AcquireInformer(ctx, tc.namespace, tc.gvr, cache.ResourceEventHandlerFuncs{})
			require.NoError(t, err)
			t.Cleanup(func() { require.NoError(t, third.Close()) })
			freshWatch := receiveNativeWatch(t, started)
			require.NotSame(t, first.Informer, third.Informer)
			syncLease(t, third)
			objects := third.Informer.GetStore().List()
			require.Len(t, objects, 1)
			require.Equal(t, "fresh", objects[0].(*unstructured.Unstructured).GetName())
			require.NoError(t, third.Close())
			waitNativeStop(t, freshWatch)
			require.Empty(t, client.informers)
		})
	}
}

func TestShutdownInformersStopsEveryNativeSource(t *testing.T) {
	client, started := nativeLeaseClient(t)
	keys := []informerKey{{namespace: "team-a", resource: podsGVR}, {namespace: "team-b", resource: podsGVR}, {namespace: "team-a", resource: servicesGVR}, {resource: nodesGVR}}
	leases := make([]*InformerLease, 0, len(keys)+1)
	watches := make([]*ownedNativeWatch, 0, len(keys))
	for _, key := range keys {
		lease, err := client.AcquireInformer(context.Background(), key.namespace, key.resource, cache.ResourceEventHandlerFuncs{})
		require.NoError(t, err)
		leases = append(leases, lease)
		watches = append(watches, receiveNativeWatch(t, started))
		syncLease(t, lease)
	}
	shared, err := client.AcquireInformer(context.Background(), "team-a", podsGVR, cache.ResourceEventHandlerFuncs{})
	require.NoError(t, err)
	leases = append(leases, shared)
	// Namespace and GVR sources retire independently, even within one namespace.
	for _, index := range []int{1, 2} {
		require.NoError(t, leases[index].Close())
		waitNativeStop(t, watches[index])
	}
	require.False(t, watches[0].IsStopped())
	require.False(t, watches[3].IsStopped())
	shutdown := client.InformerShutdown()
	client.ShutdownInformers()
	select {
	case <-shutdown:
	default:
		t.Fatal("shutdown must notify consumers")
	}
	for _, w := range watches {
		waitNativeStop(t, w)
	}
	require.Empty(t, client.informers)
	_, err = client.AcquireInformer(context.Background(), "team-a", podsGVR, cache.ResourceEventHandlerFuncs{})
	require.Error(t, err)
	for _, lease := range leases {
		require.NoError(t, lease.Close())
		require.NoError(t, lease.Close())
	}
	client.ShutdownInformers()
}

// A source that a new reader can still join always has a handler: client-go breaks its promise about initial adds otherwise.
func TestClosingLeaseKeepsItsHandlerWhileTheSourceCanBeJoined(t *testing.T) {
	client, started := nativeLeaseClient(t)
	heard := make(chan struct{}, 1)
	lease, err := client.AcquireInformer(t.Context(), "team-a", podsGVR, cache.ResourceEventHandlerFuncs{AddFunc: func(any) { heard <- struct{}{} }})
	require.NoError(t, err)
	w := receiveNativeWatch(t, started)
	syncLease(t, lease)

	// The lock keeps the source joinable while the lease closes.
	client.informersMu.Lock()
	closed := make(chan error, 1)
	go func() { closed <- lease.Close() }()
	time.Sleep(50 * time.Millisecond)
	w.Add(&unstructured.Unstructured{Object: map[string]any{"apiVersion": "v1", "kind": "Pod", "metadata": map[string]any{"name": "pod", "namespace": "team-a", "resourceVersion": "2"}}})
	kept := false
	select {
	case <-heard:
		kept = true
	case <-time.After(2 * time.Second):
	}
	client.informersMu.Unlock()
	require.NoError(t, <-closed)
	require.True(t, kept, "the handler was removed while the source could still be joined")
	waitNativeStop(t, w)
}

func TestInformerLeaseConcurrentRetirement(t *testing.T) {
	client, started := nativeLeaseClient(t)
	errors := make(chan error, 32)
	var workers sync.WaitGroup
	for range 4 {
		workers.Add(1)
		go func() {
			defer workers.Done()
			for range 8 {
				lease, err := client.AcquireInformer(context.Background(), "team-a", podsGVR, cache.ResourceEventHandlerFuncs{})
				if err == nil {
					err = lease.Close()
				}
				errors <- err
			}
		}()
	}
	workers.Wait()
	close(errors)
	for err := range errors {
		require.NoError(t, err)
	}
	client.ShutdownInformers()
	for {
		select {
		case w := <-started:
			waitNativeStop(t, w)
		default:
			require.Empty(t, client.informers)
			return
		}
	}
}

func TestInformerLeaseCanceledAcquisitionAndRefresh(t *testing.T) {
	client, started := nativeLeaseClient(t)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err := client.AcquireInformer(ctx, "team-a", podsGVR, cache.ResourceEventHandlerFuncs{})
	require.ErrorIs(t, err, context.Canceled)
	require.Empty(t, client.informers)
	previousShutdown := client.InformerShutdown()
	client.ShutdownInformers()
	client.ResetInformerLifecycle()
	require.NotEqual(t, previousShutdown, client.InformerShutdown())
	lease, err := client.AcquireInformer(context.Background(), "team-a", podsGVR, cache.ResourceEventHandlerFuncs{})
	require.NoError(t, err)
	w := receiveNativeWatch(t, started)
	syncLease(t, lease)
	require.NoError(t, lease.Close())
	waitNativeStop(t, w)
}

func TestInformerLeaseStopsOwnedServerAcquisition(t *testing.T) {
	for _, operation := range []string{"list", "watch"} {
		t.Run(operation, func(t *testing.T) {
			entered := make(chan struct{})
			stopped := make(chan struct{})
			var enterOnce, stopOnce sync.Once
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				isWatch := r.URL.Query().Get("watch") == "true"
				if operation == "watch" && !isWatch {
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"PodList","metadata":{"resourceVersion":"1"},"items":[]}`))
					return
				}
				w.Header().Set("Content-Type", "application/json")
				if isWatch {
					w.WriteHeader(http.StatusOK)
					w.(http.Flusher).Flush()
				}
				enterOnce.Do(func() { close(entered) })
				<-r.Context().Done()
				stopOnce.Do(func() { close(stopped) })
			}))
			defer server.Close()
			dynamicClient, err := dynamic.NewForConfig(&rest.Config{Host: server.URL})
			require.NoError(t, err)
			client := &ClientSet{DynamicClient: dynamicClient}
			defer func() {
				server.CloseClientConnections()
				client.ShutdownInformers()
			}()
			first, err := client.AcquireInformer(context.Background(), "team-a", podsGVR, cache.ResourceEventHandlerFuncs{})
			require.NoError(t, err)
			second, err := client.AcquireInformer(context.Background(), "team-a", podsGVR, cache.ResourceEventHandlerFuncs{})
			require.NoError(t, err)
			select {
			case <-entered:
			case <-time.After(5 * time.Second):
				t.Fatal("owned server did not receive native acquisition")
			}
			require.NoError(t, first.Close())
			select {
			case <-stopped:
				t.Fatal("first lease canceled a shared native request")
			default:
			}
			closed := make(chan error, 1)
			go func() { closed <- second.Close() }()
			select {
			case err := <-closed:
				require.NoError(t, err)
			case <-time.After(5 * time.Second):
				t.Fatal("final lease did not cancel native acquisition")
			}
			select {
			case <-stopped:
			case <-time.After(5 * time.Second):
				t.Fatal("native request survived final lease")
			}
			require.Empty(t, client.informers)
		})
	}
}

func TestShutdownInformersRacesWithConsumerRetirement(t *testing.T) {
	client, started := nativeLeaseClient(t)
	first, err := client.AcquireInformer(context.Background(), "team-a", podsGVR, cache.ResourceEventHandlerFuncs{})
	require.NoError(t, err)
	second, err := client.AcquireInformer(context.Background(), "team-a", podsGVR, cache.ResourceEventHandlerFuncs{})
	require.NoError(t, err)
	w := receiveNativeWatch(t, started)
	syncLease(t, second)
	var workers sync.WaitGroup
	errors := make(chan error, 2)
	for _, lease := range []*InformerLease{first, second} {
		workers.Add(1)
		go func() { defer workers.Done(); errors <- lease.Close() }()
	}
	for range 2 {
		workers.Add(1)
		go func() { defer workers.Done(); client.ShutdownInformers() }()
	}
	workers.Wait()
	close(errors)
	for err := range errors {
		require.NoError(t, err)
	}
	waitNativeStop(t, w)
	require.Empty(t, client.informers)
}

func TestLastLeaseCloseEmitsRetireSpan(t *testing.T) {
	previous := otel.GetTracerProvider()
	exporter := tracetest.NewInMemoryExporter()
	provider := sdktrace.NewTracerProvider(sdktrace.WithSyncer(exporter))
	otel.SetTracerProvider(provider)
	t.Cleanup(func() {
		otel.SetTracerProvider(previous)
		require.NoError(t, provider.Shutdown(context.Background()))
	})
	client, started := nativeLeaseClient(t)
	lease, err := client.AcquireInformer(context.Background(), "team-a", podsGVR, cache.ResourceEventHandlerFuncs{})
	require.NoError(t, err)
	receiveNativeWatch(t, started)
	require.NoError(t, lease.Close())
	var found bool
	for _, span := range exporter.GetSpans() {
		if span.Name != "kubernetes.informer.retire" {
			continue
		}
		found = true
		attributes := map[string]string{}
		for _, attr := range span.Attributes {
			attributes[string(attr.Key)] = attr.Value.String()
		}
		require.Equal(t, "last_lease", attributes["trigger"])
		require.Equal(t, "core", attributes["omniview.resource.kind_class"])
		require.NotContains(t, attributes, "resource.type")
		require.Equal(t, "success", attributes["outcome"])
	}
	require.True(t, found, "last lease close must emit kubernetes.informer.retire")
}
