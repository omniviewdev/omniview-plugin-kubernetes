package clients

import (
	"context"
	"sync"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/tools/cache"
)

// Covered joins the source of every namespace instead of the one of the namespace, when that source runs and answers. The handler then hears of every namespace, and the
// lease keeps the wider source open.
func Covered() InformerOption {
	return func(o *informerOptions) { o.covered = true }
}

// coveringLocked is the running source that holds every object of the resource in the namespace, which can be the source of every namespace, or nil. It is called with
// informersMu held.
func (cs *ClientSet) coveringLocked(namespace string, gvr schema.GroupVersionResource) *informerSource {
	for _, held := range []string{"", namespace} {
		if source := cs.informers[informerKey{namespace: held, resource: gvr}]; source != nil && !source.retiring && source.listable() {
			return source
		}
	}
	return nil
}

// Holds says that a source which holds every object of the resource in the namespace runs and answers.
func (cs *ClientSet) Holds(namespace string, gvr schema.GroupVersionResource) bool {
	cs.informersMu.Lock()
	defer cs.informersMu.Unlock()
	return cs.coveringLocked(namespace, gvr) != nil
}

// HeldObject is an object of a source that runs and answers, or nil. held says that there is such a source, so that nil means that the object is not there. It is shared
// with every reader of the source and is never modified.
func (cs *ClientSet) HeldObject(namespace string, gvr schema.GroupVersionResource, name string) (object *unstructured.Unstructured, held bool) {
	cs.informersMu.Lock()
	source := cs.coveringLocked(namespace, gvr)
	cs.informersMu.Unlock()
	if source == nil {
		return nil, false
	}
	key := name
	if namespace != "" {
		key = namespace + "/" + name
	}
	found, _, err := source.informer.GetStore().GetByKey(key)
	if err != nil {
		return nil, false
	}
	object, _ = found.(*unstructured.Unstructured)
	return object, true
}

// HeldObjects are the objects of the resource that the sources which run and answer hold: those of the source of every namespace, else of each namespace that one
// holds. held says that there is such a source, so that no object is not taken for none, and whole that they are of the source of every namespace: both are of
// the same moment as the choice of the sources. The objects are shared with every reader and are never modified.
func (cs *ClientSet) HeldObjects(gvr schema.GroupVersionResource) (objects []*unstructured.Unstructured, held, whole bool) {
	cs.informersMu.Lock()
	var sources []*informerSource
	everywhere := cs.coveringLocked("", gvr)
	if everywhere != nil {
		sources = []*informerSource{everywhere}
	} else {
		for key, source := range cs.informers {
			if key.resource == gvr && key.name == "" && !source.retiring && source.listable() {
				sources = append(sources, source)
			}
		}
	}
	cs.informersMu.Unlock()
	for _, source := range sources {
		for _, item := range source.informer.GetStore().List() {
			if object, ok := item.(*unstructured.Unstructured); ok {
				objects = append(objects, object)
			}
		}
	}
	return objects, len(sources) > 0, everywhere != nil
}

// InformerGuest hears a source that others hold. It is no lease: the source stops with the last lease, whoever listens.
type InformerGuest struct {
	registration cache.ResourceEventHandlerRegistration
	source       *informerSource
}

// JoinInformer adds a handler to the running source that holds every object of the resource in the namespace. It answers nil when there is none.
func (cs *ClientSet) JoinInformer(namespace string, gvr schema.GroupVersionResource, handler cache.ResourceEventHandler) (*InformerGuest, error) {
	cs.informersMu.Lock()
	defer cs.informersMu.Unlock()
	source := cs.coveringLocked(namespace, gvr)
	if source == nil {
		return nil, nil
	}
	registration, err := source.informer.AddEventHandler(handler)
	if err != nil {
		return nil, err
	}
	return &InformerGuest{registration: registration, source: source}, nil
}

// Ended is closed when the last lease of the source is.
func (g *InformerGuest) Ended() <-chan struct{} { return g.source.stopCh }

// WaitForSync waits for the initial adds of this handler. It answers false when the source or the context ended first.
func (g *InformerGuest) WaitForSync(ctx context.Context) bool {
	select {
	case <-g.registration.HasSyncedChecker().Done():
		return true
	case <-g.source.stopCh:
	case <-ctx.Done():
	}
	return false
}

func (g *InformerGuest) Close() error { return g.source.informer.RemoveEventHandler(g.registration) }

// Widened is closed when a source of every namespace holds the resource, unless this lease is one of that source already. A reader of one namespace can close its lease then
// and acquire again with Covered, so that the cluster is not watched twice.
func (l *InformerLease) Widened() <-chan struct{} {
	if l.key.namespace == "" || l.key.name != "" {
		return nil
	}
	cs := l.client
	cs.informersMu.Lock()
	defer cs.informersMu.Unlock()
	if cs.widened == nil {
		cs.widened = make(map[schema.GroupVersionResource]chan struct{})
	}
	known := cs.widened[l.key.resource]
	if known == nil {
		known = make(chan struct{})
		cs.widened[l.key.resource] = known
		if source := cs.informers[informerKey{resource: l.key.resource}]; source != nil && !source.retiring && source.listable() {
			close(known)
			delete(cs.widened, l.key.resource)
		}
	}
	return known
}

func (cs *ClientSet) tellWidened(source *informerSource) {
	if source.key.namespace != "" || source.key.name != "" || !source.listable() {
		return
	}
	cs.informersMu.Lock()
	defer cs.informersMu.Unlock()
	if waiting := cs.widened[source.key.resource]; waiting != nil && !source.retiring {
		close(waiting)
		delete(cs.widened, source.key.resource)
	}
}

// Unwatched is closed when the API server lets these clients list the resource and not watch it. client-go goes on listing then, which is no live state.
func (l *InformerLease) Unwatched() <-chan struct{} { return l.source.watched.refusal() }

// readState is the refusal that the running informer of a list met last: a LIST that the API server refused, or a WATCH it refused where it refuses the LIST too.
type readState struct {
	mu      sync.Mutex
	err     error
	refused chan struct{} // made when somebody asks, and closed by a refusal
}

func (r *readState) set(err error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	switch {
	case authorizationFailure(err):
		if r.err == nil {
			if r.refused == nil {
				r.refused = make(chan struct{})
			}
			close(r.refused)
		}
		r.err = err
	case err == nil && r.err != nil:
		r.err, r.refused = nil, nil
	}
}

func (r *readState) signal() <-chan struct{} {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.refused == nil {
		r.refused = make(chan struct{})
	}
	return r.refused
}

func (r *readState) failure() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.err
}

// watchState is how the API server answered the last WATCH of a source.
type watchState struct {
	// heard is called after each WATCH that was accepted.
	heard func()

	mu      sync.Mutex
	refused chan struct{} // made when somebody asks, and closed by a refusal
	closed  bool
}

func (w *watchState) set(err error) {
	w.mu.Lock()
	switch {
	case apierrors.IsForbidden(err) && !w.closed:
		if w.refused == nil {
			w.refused = make(chan struct{})
		}
		close(w.refused)
		w.closed = true
	case err == nil && w.closed:
		w.refused, w.closed = nil, false
	}
	w.mu.Unlock()
	if err == nil && w.heard != nil {
		w.heard()
	}
}

func (w *watchState) refusal() <-chan struct{} {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.refused == nil {
		w.refused = make(chan struct{})
	}
	return w.refused
}
