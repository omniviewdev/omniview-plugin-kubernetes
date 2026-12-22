package clients

import (
	"context"
	"errors"
	"math/rand/v2"
	"sync"

	"github.com/omniview/kubernetes/pkg/diag"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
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
// The order is the API server's own, so nothing compares revisions:
//   - Found: the GET answers the object at revision R, and the WATCH starts at R: the server sends what happened after R, and only that.
//   - No revision to start from (the object is absent, its revision is empty, the WATCH from R answers that R expired, or a watch lost its place):
//     the state and the stream come from one WATCH with the server's initial events (streamPoint), or, from a server without them, from a WATCH
//     from now and GETs until one comes back with no event in between (settlePoint, at most pointSettleRounds rounds, then UNAVAILABLE).
//
// The read is the list of a shared informer (pointListWatch), one per object and mode: its cache is the one state every lease is shown, the
// current state first and every change after. Every read again (resyncPoint) is told to every lease by the informer: a change, a replacement, or
// a removal. One acquisition starts the informer and the key is reserved while it does; the others wait, then join (point_informer.go). A refusal
// while the informer recovers (Forbidden or Unauthorized, of its WATCH or its GET), or a state that does not settle, is final: it is told to every
// lease and the informer stops.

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
	// errInitialEventsUnserved says that the API server ignored a request for initial events.
	errInitialEventsUnserved = errors.New("the API server did not send initial events")
	// errPointUnsettled ends a point read whose state could not be read with a stream after it: the host reopens the source.
	errPointUnsettled = resourcev2.NewError("UNAVAILABLE", "The Kubernetes object kept changing while it was read, or its watch ended; it is read again when the source reopens")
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

// pointWatchOptions are the options of a point read's WATCH: narrowed to the object's name, with bookmarks, and bounded as the reflector bounds its own.
func pointWatchOptions(selector string) metav1.ListOptions {
	return metav1.ListOptions{FieldSelector: selector, AllowWatchBookmarks: true, TimeoutSeconds: pointWatchTimeout()}
}

// openPointWatch opens a WATCH of a point read. The handshake is bound to ctx; the watch, once open, lives until it is stopped. A watch the server
// answers after ctx ended is stopped.
func openPointWatch(ctx context.Context, native dynamic.ResourceInterface, key informerKey, options metav1.ListOptions) (watch.Interface, error) {
	watchCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	type opened struct {
		watcher watch.Interface
		err     error
	}
	answered := make(chan opened, 1)
	var mu sync.Mutex
	abandoned := false
	go func() {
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

// pointList is the list of a point read's state: the object, or nothing, at revision (empty: none to resume a watch from).
func pointList(object *unstructured.Unstructured, revision string) *unstructured.UnstructuredList {
	list := &unstructured.UnstructuredList{Object: map[string]any{}, Items: []unstructured.Unstructured{}}
	if object != nil {
		list.Items = append(list.Items, *object)
	}
	list.SetResourceVersion(revision)
	return list
}

// readPoint is the first read of a point informer: a GET, then a WATCH from the revision it answered. Without a revision to start from (the
// object is absent, its revision is empty, or the WATCH answers that it has expired) the state and the stream are read again (resyncPoint). A
// refused WATCH ends in a WatchRefusedError that holds what the GET read, so its reader can have what it may read; any other failure ends the read.
func readPoint(ctx context.Context, client dynamic.Interface, key informerKey, selector string) (*unstructured.UnstructuredList, watch.Interface, error) {
	native := client.Resource(key.resource).Namespace(key.namespace)
	object, err := getPoint(ctx, native, key)
	if err != nil {
		return nil, nil, err
	}
	if object != nil && object.GetResourceVersion() != "" {
		options := pointWatchOptions(selector)
		options.ResourceVersion = object.GetResourceVersion()
		watcher, err := openPointWatch(ctx, native, key, options)
		if err == nil {
			return pointList(object, object.GetResourceVersion()), watcher, nil
		}
		if !apierrors.IsResourceExpired(err) && !apierrors.IsGone(err) {
			return nil, nil, refusedWatch(ctx, object, err)
		}
	}
	list, watcher, err := resyncPoint(ctx, native, key, selector)
	if err != nil {
		return nil, nil, refusedWatch(ctx, object, err)
	}
	return list, watcher, nil
}

// refusedWatch is err, or, when the API server refused a WATCH of an object its GET read, the WatchRefusedError that holds it.
func refusedWatch(ctx context.Context, object *unstructured.Unstructured, err error) error {
	if apierrors.IsForbidden(err) && ctx.Err() == nil {
		return &WatchRefusedError{Object: object, Err: err}
	}
	return err
}

// resyncPoint reads the state and the stream of a point read with no revision to start from. A server that serves initial events gives both in
// one WATCH (streamPoint); one that refuses them, or ignores them, is settled by GET (settlePoint). Nothing compares revisions.
func resyncPoint(ctx context.Context, native dynamic.ResourceInterface, key informerKey, selector string) (*unstructured.UnstructuredList, watch.Interface, error) {
	list, watcher, err := streamPoint(ctx, native, key, selector)
	if errors.Is(err, errInitialEventsUnserved) || apierrors.IsBadRequest(err) || apierrors.IsInvalid(err) {
		return settlePoint(ctx, native, key, selector)
	}
	return list, watcher, err
}

// streamPoint is one WATCH with the API server's initial events: the object as it is (a synthetic ADDED, or nothing when there is none), then a
// bookmark that ends them; what follows is the stream. It needs only watch on the name. A server that ignores the request sends a bookmark without
// the end, and errInitialEventsUnserved says so.
func streamPoint(ctx context.Context, native dynamic.ResourceInterface, key informerKey, selector string) (*unstructured.UnstructuredList, watch.Interface, error) {
	options := pointWatchOptions(selector)
	initialEvents := true
	options.SendInitialEvents, options.ResourceVersionMatch = &initialEvents, metav1.ResourceVersionMatchNotOlderThan
	watcher, err := openPointWatch(ctx, native, key, options)
	if err != nil {
		return nil, nil, err
	}
	var object *unstructured.Unstructured
	for {
		select {
		case <-ctx.Done():
			watcher.Stop()
			return nil, nil, ctx.Err()
		case event, ok := <-watcher.ResultChan():
			if !ok {
				watcher.Stop()
				return nil, nil, errPointUnsettled
			}
			u, _ := event.Object.(*unstructured.Unstructured)
			switch event.Type {
			case watch.Added, watch.Modified:
				// A server that ignores the field selector sends other objects too.
				if u != nil && u.GetName() == key.name {
					object = u
				}
			case watch.Deleted:
				if u != nil && u.GetName() == key.name {
					object = nil
				}
			case watch.Bookmark:
				if u == nil || u.GetAnnotations()[metav1.InitialEventsAnnotationKey] != "true" {
					watcher.Stop()
					return nil, nil, errInitialEventsUnserved
				}
				return pointList(object, u.GetResourceVersion()), watcher, nil
			case watch.Error:
				watcher.Stop()
				return nil, nil, apierrors.FromObject(event.Object)
			}
		}
	}
}

// pointSettleRounds bounds settlePoint: an object that changes at every round is not settled, and the source ends UNAVAILABLE for the host to reopen.
const pointSettleRounds = 5

// settlePoint reads the state and the stream from a server without initial events: a WATCH from now, then a GET; an event between the start of
// the watch and the answer of the GET makes it GET again, until one comes back with no event in between, which is the state, and the watch the
// stream. A watch from now opens with the object's own synthetic ADDED on a real server, so a present object settles in two rounds.
func settlePoint(ctx context.Context, native dynamic.ResourceInterface, key informerKey, selector string) (*unstructured.UnstructuredList, watch.Interface, error) {
	watcher, err := openPointWatch(ctx, native, key, pointWatchOptions(selector))
	if err != nil {
		return nil, nil, err
	}
	for range pointSettleRounds {
		object, err := getPoint(ctx, native, key)
		if err != nil {
			watcher.Stop()
			return nil, nil, err
		}
		quiet, err := noEvents(watcher)
		if err != nil {
			watcher.Stop()
			return nil, nil, err
		}
		if quiet {
			return pointList(object, ""), watcher, nil
		}
	}
	watcher.Stop()
	return nil, nil, errPointUnsettled
}

// noEvents takes what the watch delivered so far and says whether that was nothing. The GET that follows holds whatever it took.
func noEvents(watcher watch.Interface) (bool, error) {
	quiet := true
	for {
		select {
		case event, ok := <-watcher.ResultChan():
			if !ok {
				return false, errPointUnsettled
			}
			switch event.Type {
			case watch.Error:
				return false, apierrors.FromObject(event.Object)
			case watch.Bookmark:
				// A bookmark says where the stream is, not that the object changed.
			default:
				quiet = false
			}
		default:
			return quiet, nil
		}
	}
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
			// A read again has no revision it can trust: the one it had was lost, or expired.
			list, watcher, err := resyncPoint(read(ctx), native, key, selector)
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
