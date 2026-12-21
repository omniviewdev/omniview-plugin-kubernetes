package clients

import (
	"context"
	"errors"
	"math/rand/v2"
	"strconv"
	"sync"

	"github.com/omniview/kubernetes/pkg/diag"
	"go.opentelemetry.io/otel/trace"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	k8stypes "k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/tools/cache"
)

// A point read follows one object without a LIST: it reads the object by name (GET) and follows it with a WATCH narrowed to its name (NameSelector),
// so a person whose role names the object (resourceNames) with get and watch can follow it without being allowed to list anything.
//
// The WATCH is opened before the GET and starts at the most recent revision (no resourceVersion): every change after the GET is in it, a deletion
// included, and the object's own revision, which may be older than the API server keeps events for, never anchors a watch. What the watch says
// before the GET answers is held until it does, and what the GET already answered is dropped (pointAnswer): the follow never goes back to an
// older state, and a deleted object never comes back. A WATCH that has to start again with no revision to resume from is not opened: the object
// is read again (a watch, then a GET), as a list-based informer relists.
//
// A point informer is started by one acquisition, which reserves its key; the others wait for it, then join with a GET of their own, from which
// their snapshot starts (pointJoin). A refusal while the informer recovers (Forbidden or Unauthorized, of its WATCH or its GET) is final: it is told
// to every lease and the informer stops.

// WatchRefusedError is the end of a point read whose object could be read and whose watch the API server refused: Object is the object the GET
// read (nil when there is none), and Err the refusal, classified as the acquisition's probe classifies.
type WatchRefusedError struct {
	Object *unstructured.Unstructured
	Err    error
}

func (e *WatchRefusedError) Error() string { return e.Err.Error() }
func (e *WatchRefusedError) Unwrap() error { return e.Err }

var (
	// errPointWatchUnanchored makes the reflector read the object again instead of watching from no revision, which would miss a deletion made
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

// newerRevision says whether revision is after floor. Kubernetes revisions of one cluster are ordered integers; two that are not integers are
// ordered only when equal, and an unequal one is kept.
func newerRevision(revision, floor string) bool {
	a, errA := strconv.ParseUint(revision, 10, 64)
	b, errB := strconv.ParseUint(floor, 10, 64)
	if errA != nil || errB != nil {
		return revision != floor
	}
	return a > b
}

// pointAnswer is what a point read's GET answered: the object, or nil for none.
type pointAnswer struct {
	object *unstructured.Unstructured
}

// after says whether an event the watch delivered after the GET answered is news to it. Everything is, after an answer of none; after an object,
// only what is newer than its revision, for it or for any other object of that name, which was deleted before it was made. The deletion of the
// object the GET answered is news at that revision too: the object was there when the GET read it.
func (a pointAnswer) after(kind watch.EventType, object any) bool {
	if a.object == nil {
		return true
	}
	u, ok := object.(*unstructured.Unstructured)
	if !ok || u == nil {
		return true
	}
	revision, floor := u.GetResourceVersion(), a.object.GetResourceVersion()
	if kind == watch.Deleted && u.GetUID() == a.object.GetUID() && revision == floor {
		return true
	}
	return newerRevision(revision, floor)
}

// held keeps, of the events a watch delivered before the GET answered, those the answer does not already hold: after an object, those newer than
// it; after none, those after the last deletion, which the answer already holds.
func (a pointAnswer) held(events []watch.Event) []watch.Event {
	if a.object == nil {
		for i := len(events) - 1; i >= 0; i-- {
			if events[i].Type == watch.Deleted {
				return events[i+1:]
			}
		}
		return events
	}
	kept := events[:0:0]
	for _, event := range events {
		if event.Type == watch.Bookmark || event.Type == watch.Error || a.after(event.Type, event.Object) {
			kept = append(kept, event)
		}
	}
	return kept
}

// pointWatch is a point read's WATCH, opened before its GET. It holds what the watch delivers until the GET answers (answered), then delivers
// what is news to the answer.
type pointWatch struct {
	source   watch.Interface
	cancel   context.CancelFunc
	result   chan watch.Event
	answers  chan pointAnswer
	stop     chan struct{}
	stopOnce sync.Once
}

func newPointWatch(source watch.Interface, cancel context.CancelFunc) *pointWatch {
	w := &pointWatch{source: source, cancel: cancel, result: make(chan watch.Event), answers: make(chan pointAnswer, 1), stop: make(chan struct{})}
	go w.run()
	return w
}

func (w *pointWatch) ResultChan() <-chan watch.Event { return w.result }

func (w *pointWatch) Stop() {
	w.stopOnce.Do(func() {
		close(w.stop)
		w.source.Stop()
		w.cancel()
	})
}

// answered gives the watch the GET's answer; it is called once.
func (w *pointWatch) answered(answer pointAnswer) { w.answers <- answer }

func (w *pointWatch) send(event watch.Event) bool {
	select {
	case w.result <- event:
		return true
	case <-w.stop:
		return false
	}
}

func (w *pointWatch) run() {
	defer close(w.result)
	in := w.source.ResultChan()
	var held []watch.Event
	var answer pointAnswer
	for waiting := true; waiting; {
		select {
		case event, ok := <-in:
			if !ok {
				in = nil
				continue
			}
			held = append(held, event)
		case answer = <-w.answers:
			waiting = false
		case <-w.stop:
			return
		}
	}
	for _, event := range answer.held(held) {
		if !w.send(event) {
			return
		}
	}
	for in != nil {
		select {
		case event, ok := <-in:
			if !ok {
				return
			}
			if (event.Type == watch.Bookmark || event.Type == watch.Error || answer.after(event.Type, event.Object)) && !w.send(event) {
				return
			}
		case <-w.stop:
			return
		}
	}
}

// openPointWatch opens the WATCH of a point read. The handshake is bound to ctx; the watch, once open, lives until it is stopped. A watch the
// server answers after ctx ended is stopped.
func openPointWatch(ctx context.Context, native dynamic.ResourceInterface, key informerKey, selector string) (*pointWatch, error) {
	watchCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	type opened struct {
		watcher watch.Interface
		err     error
	}
	answered := make(chan opened, 1)
	var mu sync.Mutex
	abandoned := false
	go func() {
		watcher, err := native.Watch(diag.ResourceRead(watchCtx, key.resource, "watch"), metav1.ListOptions{FieldSelector: selector, AllowWatchBookmarks: true, TimeoutSeconds: pointWatchTimeout()})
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
		return newPointWatch(o.watcher, cancel), nil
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

// readPoint reads the object of key: a WATCH narrowed to it, then its GET, and the list of what the GET answered. A refused WATCH still reads the
// object and ends in a WatchRefusedError, so its reader can have what it may read; any other failure ends the read.
func readPoint(ctx context.Context, client dynamic.Interface, key informerKey, selector string) (*unstructured.UnstructuredList, *pointWatch, error) {
	native := client.Resource(key.resource).Namespace(key.namespace)
	watcher, err := openPointWatch(ctx, native, key, selector)
	var refused error
	if err != nil {
		if ctx.Err() != nil || !apierrors.IsForbidden(err) {
			return nil, nil, err
		}
		refused = err
	}
	object, err := getPoint(ctx, native, key)
	if err != nil {
		if watcher != nil {
			watcher.Stop()
		}
		return nil, nil, err
	}
	if refused != nil {
		return nil, nil, &WatchRefusedError{Object: object, Err: refused}
	}
	watcher.answered(pointAnswer{object: object})
	list := &unstructured.UnstructuredList{Object: map[string]any{}, Items: []unstructured.Unstructured{}}
	if object != nil {
		list.Items = append(list.Items, *object)
	}
	return list, watcher, nil
}

// pointListWatch is the ListerWatcher of a point informer: its list is readPoint, and its first watch after a list is the one readPoint opened.
type pointListWatch struct {
	*cache.ListWatch
	mu       sync.Mutex
	initial  *unstructured.UnstructuredList
	pending  *pointWatch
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
func newPointInformer(client dynamic.Interface, key informerKey, selector string, initial *unstructured.UnstructuredList, pending *pointWatch, parent trace.SpanContext) (cache.SharedIndexInformer, *pointListWatch) {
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

// pointJoin is the handler of an acquisition that joins a running point informer. It holds what the informer tells it until the acquisition's
// own GET answers (settle), and starts from that answer: the snapshot is the GET's object, and what the informer's cache held and is told later
// of what the answer already holds is dropped.
type pointJoin struct {
	next    cache.ResourceEventHandler
	mu      sync.Mutex
	settled bool
	held    []pointJoinEvent
	answer  pointAnswer
	// stale are the objects the informer's cache held when the GET answered none: they are gone, and their removal is not news.
	stale map[k8stypes.UID]struct{}
}

type pointJoinEvent struct {
	kind     watch.EventType
	old, obj any
	initial  bool
}

func (j *pointJoin) OnAdd(obj any, initial bool) {
	j.handle(pointJoinEvent{kind: watch.Added, obj: obj, initial: initial})
}

func (j *pointJoin) OnUpdate(old, obj any) {
	j.handle(pointJoinEvent{kind: watch.Modified, old: old, obj: obj})
}

func (j *pointJoin) OnDelete(obj any) { j.handle(pointJoinEvent{kind: watch.Deleted, obj: obj}) }

func (j *pointJoin) handle(event pointJoinEvent) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if !j.settled {
		j.held = append(j.held, event)
		return
	}
	j.forward(event)
}

// settle starts the joining follow from its GET's answer: its snapshot, then what it holds that is news to the answer.
func (j *pointJoin) settle(object *unstructured.Unstructured) {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.answer, j.settled = pointAnswer{object: object}, true
	if object != nil {
		j.next.OnAdd(object, true)
	}
	live := make([]pointJoinEvent, 0, len(j.held))
	for _, event := range j.held {
		if event.initial {
			// The cache as it was before the GET: the answer replaces it.
			if u, ok := event.obj.(*unstructured.Unstructured); ok && u != nil && (object == nil || u.GetUID() != object.GetUID()) {
				if j.stale == nil {
					j.stale = map[k8stypes.UID]struct{}{}
				}
				j.stale[u.GetUID()] = struct{}{}
			}
			continue
		}
		live = append(live, event)
	}
	if object == nil {
		// None: the answer already holds every deletion told before it.
		for i := len(live) - 1; i >= 0; i-- {
			if live[i].kind == watch.Deleted {
				live = live[i+1:]
				break
			}
		}
	}
	for _, event := range live {
		j.forward(event)
	}
	j.held = nil
}

func (j *pointJoin) forward(event pointJoinEvent) {
	object := event.obj
	if tombstone, ok := object.(cache.DeletedFinalStateUnknown); ok {
		object = tombstone.Obj
	}
	if u, ok := object.(*unstructured.Unstructured); ok && u != nil {
		if _, gone := j.stale[u.GetUID()]; gone {
			if event.kind == watch.Deleted {
				delete(j.stale, u.GetUID())
			}
			return
		}
	}
	if _, tombstone := event.obj.(cache.DeletedFinalStateUnknown); !tombstone && !j.answer.after(event.kind, object) {
		return
	}
	switch event.kind {
	case watch.Added:
		j.next.OnAdd(event.obj, false)
	case watch.Modified:
		j.next.OnUpdate(event.old, event.obj)
	case watch.Deleted:
		j.next.OnDelete(event.obj)
	}
}
