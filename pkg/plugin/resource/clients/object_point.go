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
// The order is the API server's own, so nothing compares revisions and nothing is held:
//   - Found: the GET answers the object at revision R, and the WATCH starts at R: the server sends what happened after R, and only that.
//   - Absent: the GET answers 404, a WATCH starts now (no revision), and once it is open the object is read again. Still absent: the watch sends
//     its creation. Found at R2: that watch is closed and the read goes on as found, from R2. An object made and deleted between the first GET and
//     the start of the watch may show once in that watch's first events and leave again: in order, and ending absent.
//
// The read is the list of a shared informer (pointListWatch), one per object and mode: its cache is the one state every lease is shown, the
// current state first and every change after. A watch that loses its place (410 Gone, or one that ends with no revision to resume from) reads the
// object again, and the informer tells every lease what the read found: a change, a replacement, or a removal. One acquisition starts the
// informer and the key is reserved while it does; the others wait, then join (point_informer.go). A refusal while the informer recovers
// (Forbidden or Unauthorized, of its WATCH or its GET) is final: it is told to every lease and the informer stops.

// WatchRefusedError is the end of a point read whose object could be read and whose watch the API server refused: Object is the object the GET
// read (nil when there is none), and Err the refusal, classified as the acquisition's probe classifies.
type WatchRefusedError struct {
	Object *unstructured.Unstructured
	Err    error
}

func (e *WatchRefusedError) Error() string { return e.Err.Error() }
func (e *WatchRefusedError) Unwrap() error { return e.Err }

var (
	// errPointWatchUnanchored makes the reflector read the object again instead of watching from no revision, which would miss what happened
	// between the end of one watch and the start of the next.
	errPointWatchUnanchored = errors.New("the follow of one object starts again from a read of it")
	// errPointReleased refuses a read that ends after its informer stopped: nothing is handed to an informer that is gone.
	errPointReleased = errors.New("the follow of one object has stopped")
)

// awaitingPointStart is called when an acquisition waits for another to start the point informer of its key. Tests replace it to see the wait.
var awaitingPointStart = func(informerKey) {}

// authorizationFailure says whether err is a refusal that asking again does not change.
func authorizationFailure(err error) bool {
	return apierrors.IsForbidden(err) || apierrors.IsUnauthorized(err)
}

// pointWatchTimeout is the server-side bound of a watch that the reflector did not open itself, as the reflector bounds its own (5 to 10 minutes).
func pointWatchTimeout() *int64 {
	seconds := int64(300 + rand.IntN(300))
	return &seconds
}

// stoppedWatch is a watch whose request lives until it is stopped, not until the context that opened it ends.
type stoppedWatch struct {
	watch.Interface
	cancel context.CancelFunc
}

func (w stoppedWatch) Stop() {
	w.Interface.Stop()
	w.cancel()
}

// openPointWatch opens the WATCH of a point read from revision (none: from now). The handshake is bound to ctx; the watch, once open, lives until
// it is stopped. A watch the server answers after ctx ended is stopped.
func openPointWatch(ctx context.Context, native dynamic.ResourceInterface, key informerKey, selector, revision string) (watch.Interface, error) {
	watchCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	type opened struct {
		watcher watch.Interface
		err     error
	}
	answered := make(chan opened, 1)
	var mu sync.Mutex
	abandoned := false
	go func() {
		options := metav1.ListOptions{FieldSelector: selector, ResourceVersion: revision, AllowWatchBookmarks: true, TimeoutSeconds: pointWatchTimeout()}
		watcher, err := native.Watch(diag.ResourceRead(watchCtx, key.resource, "watch"), options)
		mu.Lock()
		defer mu.Unlock()
		if abandoned {
			if watcher != nil {
				watcher.Stop()
			}
			return
		}
		answered <- opened{watcher, err}
	}()
	select {
	case o := <-answered:
		if o.err != nil {
			cancel()
			return nil, o.err
		}
		return stoppedWatch{Interface: o.watcher, cancel: cancel}, nil
	case <-ctx.Done():
		mu.Lock()
		abandoned = true
		mu.Unlock()
		cancel()
		select {
		case o := <-answered:
			if o.watcher != nil {
				o.watcher.Stop()
			}
		default:
		}
		return nil, ctx.Err()
	}
}

// getPoint is the GET of a point read: the object, or nil when there is none.
func getPoint(ctx context.Context, native dynamic.ResourceInterface, key informerKey) (*unstructured.Unstructured, error) {
	object, err := native.Get(diag.ResourceRead(ctx, key.resource, "get"), key.name, metav1.GetOptions{})
	if apierrors.IsNotFound(err) {
		return nil, nil
	}
	return object, err
}

// readPoint reads the object of key in the order above: the list of what it found, at the revision its watch starts from, and that watch. A
// refused WATCH ends in a WatchRefusedError that holds what the GET read, so its reader can have what it may read; any other failure ends the read.
func readPoint(ctx context.Context, client dynamic.Interface, key informerKey, selector string) (*unstructured.UnstructuredList, watch.Interface, error) {
	native := client.Resource(key.resource).Namespace(key.namespace)
	object, err := getPoint(ctx, native, key)
	if err != nil {
		return nil, nil, err
	}
	refused := func(err error) error {
		if apierrors.IsForbidden(err) && ctx.Err() == nil {
			return &WatchRefusedError{Object: object, Err: err}
		}
		return err
	}
	if object == nil {
		// Absent: watch from now, then read again.
		watcher, err := openPointWatch(ctx, native, key, selector, "")
		if err != nil {
			return nil, nil, refused(err)
		}
		if object, err = getPoint(ctx, native, key); err != nil || object == nil {
			if err != nil {
				watcher.Stop()
				return nil, nil, err
			}
			return &unstructured.UnstructuredList{Object: map[string]any{}, Items: []unstructured.Unstructured{}}, watcher, nil
		}
		watcher.Stop()
	}
	watcher, err := openPointWatch(ctx, native, key, selector, object.GetResourceVersion())
	if err != nil {
		return nil, nil, refused(err)
	}
	list := &unstructured.UnstructuredList{Object: map[string]any{}, Items: []unstructured.Unstructured{*object}}
	list.SetResourceVersion(object.GetResourceVersion())
	return list, watcher, nil
}

// pointListWatch is the ListerWatcher of a point informer: its list is readPoint, and its first watch after a list is the one readPoint opened.
type pointListWatch struct {
	*cache.ListWatch
	mu       sync.Mutex
	initial  *unstructured.UnstructuredList
	pending  watch.Interface
	released bool
}

// The reflector must not stream a list: a point read never lists.
func (*pointListWatch) IsWatchListSemanticsUnSupported() bool { return true }

// release stops the watch a list opened and no watch took, and refuses every read that ends later: the informer has stopped.
func (p *pointListWatch) release() {
	p.mu.Lock()
	pending := p.pending
	p.pending, p.initial, p.released = nil, nil, true
	p.mu.Unlock()
	if pending != nil {
		pending.Stop()
	}
}

// newPointInformer is the informer of one object read by point, whose first list and watch are the starting acquisition's own readPoint.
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
			list, watcher, err := readPoint(read(ctx), client, key, selector)
			if err != nil {
				return nil, err
			}
			lw.mu.Lock()
			if lw.released {
				lw.mu.Unlock()
				watcher.Stop()
				return nil, errPointReleased
			}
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
