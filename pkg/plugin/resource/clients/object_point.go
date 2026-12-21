package clients

import (
	"context"
	"errors"
	"math/rand/v2"
	"sync"

	"github.com/omniview/kubernetes/pkg/diag"
	"go.opentelemetry.io/otel/trace"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/tools/cache"
)

// A point read follows one object without a LIST: it reads the object by name (GET) and follows it with a WATCH narrowed to its name (NameSelector),
// so a person whose role names the object (resourceNames) with get and watch can follow it without being allowed to list anything.
//
// The WATCH is opened before the GET and starts at the most recent revision (no resourceVersion): every change after the GET is in it, a deletion
// included, and the object's own revision, which may be older than the API server keeps events for, never anchors a watch. A WATCH that has to start
// again with no revision to resume from is not opened: the object is read again (a watch, then a GET), as a list-based informer relists.

// WatchRefusedError is the end of a point read whose object could be read and whose watch the API server refused: Object is the object the GET
// read (nil when there is none), and Err the refusal, classified as the acquisition's probe classifies.
type WatchRefusedError struct {
	Object *unstructured.Unstructured
	Err    error
}

func (e *WatchRefusedError) Error() string { return e.Err.Error() }
func (e *WatchRefusedError) Unwrap() error { return e.Err }

// errPointWatchUnanchored makes the reflector read the object again instead of watching from no revision, which would miss a deletion made
// between the end of one watch and the start of the next.
var errPointWatchUnanchored = errors.New("the follow of one object starts again from a read of it")

// pointWatchTimeout is the server-side bound of a watch that the reflector did not open itself, as the reflector bounds its own (5 to 10 minutes).
func pointWatchTimeout() *int64 {
	seconds := int64(300 + rand.IntN(300))
	return &seconds
}

// readPoint reads the object of key: with follow, a WATCH narrowed to it, then its GET. The object's absence is an empty list. A refused WATCH
// still reads the object and ends in a WatchRefusedError, so its reader can have what it may read; any other failure ends the read.
func readPoint(ctx context.Context, client dynamic.Interface, key informerKey, selector string, follow bool) (*unstructured.UnstructuredList, watch.Interface, error) {
	native := client.Resource(key.resource).Namespace(key.namespace)
	var watcher watch.Interface
	var refused error
	if follow {
		var err error
		// The watch outlives this call: the informer that it starts stops it.
		watcher, err = native.Watch(diag.ResourceRead(context.WithoutCancel(ctx), key.resource, "watch"), metav1.ListOptions{FieldSelector: selector, AllowWatchBookmarks: true, TimeoutSeconds: pointWatchTimeout()})
		if err != nil {
			if !apierrors.IsForbidden(err) {
				return nil, nil, err
			}
			watcher, refused = nil, err
		}
	}
	object, err := native.Get(diag.ResourceRead(ctx, key.resource, "get"), key.name, metav1.GetOptions{})
	if err != nil && !apierrors.IsNotFound(err) {
		if watcher != nil {
			watcher.Stop()
		}
		return nil, nil, err
	}
	if err != nil {
		object = nil
	}
	if refused != nil {
		return nil, nil, &WatchRefusedError{Object: object, Err: refused}
	}
	list := &unstructured.UnstructuredList{Object: map[string]any{}, Items: []unstructured.Unstructured{}}
	if object != nil {
		list.Items = append(list.Items, *object)
	}
	return list, watcher, nil
}

// pointListWatch is the ListerWatcher of a point read's informer: its list is readPoint, and its first watch after a list is the one readPoint opened.
type pointListWatch struct {
	*cache.ListWatch
	mu      sync.Mutex
	initial *unstructured.UnstructuredList
	pending watch.Interface
}

// The reflector must not stream a list: a point read never lists.
func (*pointListWatch) IsWatchListSemanticsUnSupported() bool { return true }

// release stops a watch that was opened for a list and never taken, when the informer stops between the two.
func (p *pointListWatch) release() {
	p.mu.Lock()
	pending := p.pending
	p.pending, p.initial = nil, nil
	p.mu.Unlock()
	if pending != nil {
		pending.Stop()
	}
}

// newPointInformer is the informer of one object read by point. initial and pending are the acquisition's own readPoint, used for the first list
// and its watch; both nil, the informer reads the object itself.
func newPointInformer(client dynamic.Interface, key informerKey, selector string, initial *unstructured.UnstructuredList, pending watch.Interface, parent trace.SpanContext) (cache.SharedIndexInformer, *pointListWatch) {
	read := func(ctx context.Context) context.Context { return trace.ContextWithSpanContext(ctx, parent) }
	native := client.Resource(key.resource).Namespace(key.namespace)
	lw := &pointListWatch{initial: initial, pending: pending}
	lw.ListWatch = &cache.ListWatch{
		ListWithContextFunc: func(ctx context.Context, _ metav1.ListOptions) (runtime.Object, error) {
			lw.mu.Lock()
			if lw.initial != nil {
				list := lw.initial
				lw.initial = nil
				lw.mu.Unlock()
				return list, nil
			}
			lw.mu.Unlock()
			list, watcher, err := readPoint(read(ctx), client, key, selector, true)
			if err != nil {
				return nil, err
			}
			lw.mu.Lock()
			previous := lw.pending
			lw.pending = watcher
			lw.mu.Unlock()
			if previous != nil {
				previous.Stop()
			}
			return list, nil
		},
		WatchFuncWithContext: func(ctx context.Context, options metav1.ListOptions) (watch.Interface, error) {
			lw.mu.Lock()
			watcher := lw.pending
			lw.pending = nil
			lw.mu.Unlock()
			if watcher != nil {
				return watcher, nil
			}
			if options.ResourceVersion == "" {
				return nil, errPointWatchUnanchored
			}
			options.FieldSelector = selector
			return native.Watch(diag.ResourceRead(read(ctx), key.resource, "watch"), options)
		},
	}
	return cache.NewSharedIndexInformerWithOptions(lw, &unstructured.Unstructured{}, cache.SharedIndexInformerOptions{
		ResyncPeriod: DefaultResyncPeriod, Indexers: cache.Indexers{cache.NamespaceIndex: cache.MetaNamespaceIndexFunc}, ObjectDescription: key.resource.String(),
	}), lw
}
