package resourcers

import (
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/stretchr/testify/require"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/watch"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	k8stesting "k8s.io/client-go/testing"
)

// nativeTraffic is what an emulated API server was asked for and what it answered. It is the evidence that a
// narrowed source asks the server for one object, instead of asking for a namespace and discarding what it does not want.
type nativeTraffic struct {
	// established gets one value each time the fake has registered a WATCH stream: from then on the stream sees every event, as a real
	// API server's watch does from the resourceVersion of the list before it. A fake watch sees no event that came before it was
	// registered, so a test that changes an object right after the source's snapshot waits here first.
	established chan struct{}
	mu          sync.Mutex
	lists       []string
	watches     []string
	// gets are the objects read by name, as namespace/name.
	gets     []string
	listed   int
	streamed int
}

// awaitWatches waits until count more WATCH streams are registered. A source's snapshot is complete when its LISTs have answered, and each
// informer's WATCH follows its LIST: a change made between the two is in neither, which a real server does not do (its watch starts at the
// resourceVersion of the list before it), so a test changes objects only once the streams are there.
func (n *nativeTraffic) awaitWatches(t testing.TB, count int) {
	t.Helper()
	for range count {
		select {
		case <-n.established:
		case <-time.After(10 * time.Second):
			t.Fatal("timed out waiting for the watch to be established")
		}
	}
}

// asked returns the field selector of every LIST and WATCH the server received, in the order it received them.
func (n *nativeTraffic) asked() (lists, watches []string) {
	n.mu.Lock()
	defer n.mu.Unlock()
	return append([]string(nil), n.lists...), append([]string(nil), n.watches...)
}

// got returns every object the server was asked for by name (a GET), as namespace/name, in the order it was asked.
func (n *nativeTraffic) got() []string {
	n.mu.Lock()
	defer n.mu.Unlock()
	return append([]string(nil), n.gets...)
}

// answered counts the objects the server put on the wire: the items of its LIST answers, and the events of its watch streams.
func (n *nativeTraffic) answered() (listed, streamed int) {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.listed, n.streamed
}

// serveFieldSelectors makes the fake dynamic client answer LIST and WATCH of one resource the way kube-apiserver does for the
// field selector of an object: only the objects whose metadata.name (and namespace) match are listed, and only their events
// are streamed. The stock fake ignores field selectors, so without this a test could not tell a narrowed request from a namespace.
func serveFieldSelectors(t testing.TB, client *clients.ClientSet, gvr schema.GroupVersionResource, kind string) *nativeTraffic {
	t.Helper()
	native, ok := client.DynamicClient.(*fakedynamic.FakeDynamicClient)
	require.True(t, ok)
	traffic := &nativeTraffic{established: make(chan struct{}, 64)}
	matches := func(selector fields.Selector, object metav1.Object) bool {
		return selector.Matches(fields.Set{"metadata.name": object.GetName(), "metadata.namespace": object.GetNamespace()})
	}
	native.PrependReactor("get", gvr.Resource, func(action k8stesting.Action) (bool, runtime.Object, error) {
		traffic.mu.Lock()
		traffic.gets = append(traffic.gets, action.GetNamespace()+"/"+action.(k8stesting.GetAction).GetName())
		traffic.mu.Unlock()
		return false, nil, nil
	})
	native.PrependReactor("list", gvr.Resource, func(action k8stesting.Action) (bool, runtime.Object, error) {
		selector := action.(k8stesting.ListAction).GetListRestrictions().Fields
		everything, err := native.Tracker().List(gvr, schema.GroupVersionKind{Group: gvr.Group, Version: gvr.Version, Kind: kind}, action.GetNamespace())
		if err != nil {
			return true, nil, err
		}
		list, ok := everything.(*unstructured.UnstructuredList)
		if !ok {
			return true, nil, fmt.Errorf("the fake answered a list of %T", everything)
		}
		kept := list.Items[:0]
		for i := range list.Items {
			if matches(selector, &list.Items[i]) {
				kept = append(kept, list.Items[i])
			}
		}
		list.Items = kept
		traffic.mu.Lock()
		traffic.lists = append(traffic.lists, selector.String())
		traffic.listed += len(kept)
		traffic.mu.Unlock()
		return true, list, nil
	})
	native.PrependWatchReactor(gvr.Resource, func(action k8stesting.Action) (bool, watch.Interface, error) {
		selector := action.(k8stesting.WatchAction).GetWatchRestrictions().Fields
		upstream, err := native.Tracker().Watch(gvr, action.GetNamespace())
		if err != nil {
			return true, nil, err
		}
		traffic.mu.Lock()
		traffic.watches = append(traffic.watches, selector.String())
		traffic.mu.Unlock()
		select {
		case traffic.established <- struct{}{}:
		default:
		}
		filtered := watch.Filter(upstream, func(event watch.Event) (watch.Event, bool) {
			object, ok := event.Object.(metav1.Object)
			if !ok || !matches(selector, object) {
				return event, false
			}
			traffic.mu.Lock()
			traffic.streamed++
			traffic.mu.Unlock()
			return event, true
		})
		options := action.(k8stesting.WatchActionImpl).ListOptions
		if options.SendInitialEvents == nil || !*options.SendInitialEvents {
			return true, filtered, nil
		}
		// The server's initial events: the objects the watch selects, then the bookmark that ends them.
		everything, err := native.Tracker().List(gvr, schema.GroupVersionKind{Group: gvr.Group, Version: gvr.Version, Kind: kind}, action.GetNamespace())
		if err != nil {
			filtered.Stop()
			return true, nil, err
		}
		initial := []watch.Event{}
		for i := range everything.(*unstructured.UnstructuredList).Items {
			if object := &everything.(*unstructured.UnstructuredList).Items[i]; matches(selector, object) {
				initial = append(initial, watch.Event{Type: watch.Added, Object: object.DeepCopy()})
			}
		}
		end := &unstructured.Unstructured{Object: map[string]any{"apiVersion": gvr.GroupVersion().String(), "kind": kind}}
		end.SetResourceVersion("1")
		end.SetAnnotations(map[string]string{metav1.InitialEventsAnnotationKey: "true"})
		initial = append(initial, watch.Event{Type: watch.Bookmark, Object: end})
		events := make(chan watch.Event)
		proxy := watch.NewProxyWatcher(events)
		go func() {
			defer filtered.Stop()
			send := func(event watch.Event) bool {
				select {
				case events <- event:
					return true
				case <-proxy.StopChan():
					return false
				}
			}
			for _, event := range initial {
				if !send(event) {
					return
				}
			}
			for {
				select {
				case event, ok := <-filtered.ResultChan():
					if !ok || !send(event) {
						return
					}
				case <-proxy.StopChan():
					return
				}
			}
		}()
		return true, proxy, nil
	})
	return traffic
}
