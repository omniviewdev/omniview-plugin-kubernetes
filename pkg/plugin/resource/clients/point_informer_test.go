package clients

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"go.opentelemetry.io/otel/trace"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	k8stypes "k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/watch"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	k8stesting "k8s.io/client-go/testing"
	"k8s.io/client-go/tools/cache"
)

func pointPod(name string) *unstructured.Unstructured {
	pod := &unstructured.Unstructured{Object: map[string]any{"apiVersion": "v1", "kind": "Pod"}}
	pod.SetName(name)
	pod.SetNamespace("checkout")
	pod.SetUID(k8stypes.UID("uid-" + name))
	pod.SetResourceVersion("1")
	return pod
}

// signalledWatch is a watcher that says when it was stopped.
type signalledWatch struct {
	*watch.FakeWatcher
	once    sync.Once
	stopped chan struct{}
}

func (w *signalledWatch) Stop() {
	w.FakeWatcher.Stop()
	w.once.Do(func() { close(w.stopped) })
}

func passClassifier(err error) error { return err }

// Two follows of one object that start together open one WATCH: the first reserves the key and starts the informer, the second waits for it and
// joins with a GET of its own.
func TestPointAcquisitionsThatStartTogetherOpenOneWatch(t *testing.T) {
	native := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{podsGVR: "PodList"}, pointPod("cart-api"))
	var watches, gets atomic.Int32
	native.PrependWatchReactor("pods", func(k8stesting.Action) (bool, watch.Interface, error) {
		watches.Add(1)
		return true, watch.NewFake(), nil
	})
	firstGet, answer := make(chan struct{}), make(chan struct{})
	native.PrependReactor("get", "pods", func(k8stesting.Action) (bool, runtime.Object, error) {
		if gets.Add(1) == 1 {
			close(firstGet)
			<-answer
		}
		return false, nil, nil
	})
	waiting := make(chan struct{})
	previous := awaitingPointStart
	awaitingPointStart = func(informerKey) { close(waiting) }
	t.Cleanup(func() { awaitingPointStart = previous })
	cs := &ClientSet{DynamicClient: native}
	t.Cleanup(cs.ShutdownInformers)

	type acquired struct {
		lease *InformerLease
		err   error
	}
	acquire := func() <-chan acquired {
		out := make(chan acquired, 1)
		go func() {
			lease, err := cs.AcquireInformer(context.Background(), "checkout", podsGVR, cache.ResourceEventHandlerFuncs{}, WithListProbe(passClassifier), Point(), ObjectName("cart-api"))
			out <- acquired{lease, err}
		}()
		return out
	}
	first := acquire()
	<-firstGet
	second := acquire()
	<-waiting
	close(answer)
	results := []acquired{<-first, <-second}
	for _, got := range results {
		require.NoError(t, got.err)
	}
	for _, got := range results {
		require.NoError(t, got.lease.Close())
	}
	require.Equal(t, int32(1), watches.Load(), "the second acquisition waited for the first and joined its watch")
	require.Equal(t, int32(2), gets.Load(), "each acquisition read the object itself")
}

// A read that ends after its informer stopped hands its watch to nothing: the watch is stopped.
func TestPointListAfterReleaseStopsItsWatch(t *testing.T) {
	native := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{podsGVR: "PodList"}, pointPod("cart-api"))
	// The read of a recovery is the server's initial events; the informer is released while the server answers it.
	end := pointPod("cart-api")
	end.SetAnnotations(map[string]string{metav1.InitialEventsAnnotationKey: "true"})
	watcher := &signalledWatch{FakeWatcher: watch.NewFakeWithChanSize(1, false), stopped: make(chan struct{})}
	watcher.Action(watch.Bookmark, end)
	var lw *pointListWatch
	native.PrependWatchReactor("pods", func(k8stesting.Action) (bool, watch.Interface, error) {
		lw.release()
		return true, watcher, nil
	})
	key := informerKey{namespace: "checkout", name: "cart-api", resource: podsGVR, point: true}
	selector, err := NameSelector("cart-api")
	require.NoError(t, err)
	_, lw = newPointInformer(native, key, selector, nil, nil, trace.SpanContext{})
	_, err = lw.ListWithContext(context.Background(), metav1.ListOptions{})
	require.True(t, errors.Is(err, errPointReleased), "%v", err)
	select {
	case <-watcher.stopped:
	case <-time.After(10 * time.Second):
		t.Fatal("the watch of a read that ended after the release was left open")
	}
}
