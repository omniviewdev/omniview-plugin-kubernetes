package resource

import (
	"context"
	"errors"
	"slices"
	"sync"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/plugin/resource/resourcers"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/tools/cache"
)

// This file is how a module of the plugin, such as pkg/plugin/helmreleases, reads live objects: through the
// informers that the connection shares.

// catalogChanges tells who waits for it that a connection has another catalog.
type catalogChanges struct {
	mu      sync.Mutex
	waiting map[string]chan struct{} // by connection
}

// tell says that a connection has another catalog.
func (h *catalogChanges) tell(connection string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if changed := h.waiting[connection]; changed != nil {
		close(changed)
		delete(h.waiting, connection)
	}
}

// moduleCluster is one connection as a module sees it.
type moduleCluster struct {
	provider   *kubernetesProvider
	client     *clients.ClientSet
	connection string
	// health says when the cluster behind an informer stops answering: resourcers.AcquireInformerHealth.
	health func(context.Context, *clients.ClientSet, interface{ LastSyncResourceVersion() string }) (<-chan struct{}, func(), error)
}

func newModuleCluster(p *kubernetesProvider, client *clients.ClientSet, connection string) *moduleCluster {
	return &moduleCluster{provider: p, client: client, connection: connection, health: resourcers.AcquireInformerHealth}
}

var _ cluster.Connection = (*moduleCluster)(nil)

func (c *moduleCluster) Changed() <-chan struct{} {
	h := &c.provider.catalogChanges
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.waiting == nil {
		h.waiting = make(map[string]chan struct{})
	}
	if h.waiting[c.connection] == nil {
		h.waiting[c.connection] = make(chan struct{})
	}
	return h.waiting[c.connection]
}

func withInformers(ctx context.Context, client *clients.ClientSet) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancel(ctx)
	stopped := client.InformerShutdown()
	go func() {
		select {
		case <-stopped:
			cancel()
		case <-ctx.Done():
		}
	}()
	return ctx, cancel
}

var errKindUnread = errors.New("discovery could not read the API group of this kind")

func (c *moduleCluster) Resolve(_ context.Context, apiVersion, kind string) (cluster.Served, error) {
	gv, err := schema.ParseGroupVersion(apiVersion)
	if err != nil {
		return cluster.Served{}, cluster.ErrNotServed
	}
	snapshot, err := c.provider.snapshot(resourcev2.AccessRoute{Connection: c.connection})
	if err != nil {
		return cluster.Served{}, err
	}
	if target, known := snapshot.kinds.Lookup(gv.Group, kind); known {
		binding := snapshot.bindings[target.Type]
		if _, served := binding.Served[apiVersion]; served || len(binding.Served) == 0 && binding.GVR.Version == gv.Version {
			return cluster.Served{Kind: cluster.Kind{Group: gv.Group, Resource: binding.GVR.Resource}, Namespaced: target.Namespaced}, nil
		}
	}
	if slices.ContainsFunc(snapshot.unavailable, func(u nativeUnavailable) bool { return u.GroupVersion == apiVersion }) {
		return cluster.Served{}, errKindUnread
	}
	return cluster.Served{}, cluster.ErrNotServed
}

// served answers the version that every other reader of the kind uses, so that a watch is shared, and whether it can be watched.
func (c *moduleCluster) served(kind cluster.Kind) (gvr schema.GroupVersionResource, watched bool, err error) {
	snapshot, err := c.provider.snapshot(resourcev2.AccessRoute{Connection: c.connection})
	if err != nil {
		return gvr, false, err
	}
	binding, known := snapshot.bindings["k8s:"+kind.Group+"/"+kind.Resource]
	if !known {
		return gvr, false, cluster.ErrNotServed
	}
	return binding.GVR, verbSliceContains(binding.API.Verbs, "list") && verbSliceContains(binding.API.Verbs, "watch"), nil
}

func (c *moduleCluster) Holds(query cluster.Query) bool {
	gvr, _, err := c.served(query.Kind)
	return err == nil && c.client.Holds(query.Namespace, gvr)
}

func (c *moduleCluster) Held(ref cluster.Ref) *unstructured.Unstructured {
	gvr, _, err := c.served(ref.Kind)
	if err != nil {
		return nil
	}
	object, _ := c.client.HeldObject(ref.Namespace, gvr, ref.Name)
	return object
}

func (c *moduleCluster) Get(ctx context.Context, ref cluster.Ref) (*unstructured.Unstructured, error) {
	gvr, _, err := c.served(ref.Kind)
	if err != nil {
		return nil, err
	}
	// A held watch that does not have the object can be a moment behind, so what is missing is asked for.
	if object, _ := c.client.HeldObject(ref.Namespace, gvr, ref.Name); object != nil {
		return object, nil
	}
	ctx = diag.ResourceRead(ctx, gvr, "get")
	if ref.Whole() {
		return c.client.DynamicClient.Resource(gvr).Namespace(ref.Namespace).Get(ctx, ref.Name, metav1.GetOptions{})
	}
	found, err := c.client.MetadataClient.Resource(gvr).Namespace(ref.Namespace).Get(ctx, ref.Name, metav1.GetOptions{})
	if err != nil {
		return nil, err
	}
	object, err := runtime.DefaultUnstructuredConverter.ToUnstructured(found)
	if err != nil {
		return nil, err
	}
	return &unstructured.Unstructured{Object: object}, nil
}

const (
	moduleListPage = 500
	// A list is read whole or not at all, so one without an end is refused.
	moduleListPages = 60
)

func (c *moduleCluster) List(ctx context.Context, query cluster.Query, visit func(*unstructured.Unstructured) error) error {
	gvr, _, err := c.served(query.Kind)
	if err != nil {
		return err
	}
	ctx, cancel := withInformers(diag.ResourceRead(ctx, gvr, "list"), c.client)
	defer cancel()
	objects := c.client.DynamicClient.Resource(gvr).Namespace(query.Namespace)
	options := metav1.ListOptions{Limit: moduleListPage}
	for range moduleListPages {
		page, err := objects.List(ctx, options)
		if err != nil {
			return err
		}
		for i := range page.Items {
			if err := visit(&page.Items[i]); err != nil {
				return err
			}
		}
		if options.Continue = page.GetContinue(); options.Continue == "" {
			return nil
		}
	}
	return errListTooLong
}

func (c *moduleCluster) Heads(ctx context.Context, query cluster.Query, after string) ([]metav1.PartialObjectMetadata, string, error) {
	gvr, _, err := c.served(query.Kind)
	if err != nil {
		return nil, "", err
	}
	ctx, cancel := withInformers(diag.ResourceRead(ctx, gvr, "list"), c.client)
	defer cancel()
	page, err := c.client.MetadataClient.Resource(gvr).Namespace(query.Namespace).List(ctx, metav1.ListOptions{Limit: moduleListPage, Continue: after})
	if err != nil {
		return nil, "", err
	}
	return page.Items, page.Continue, nil
}

var errListTooLong = resourcev2.NewError("RESOURCE_LIMIT", "The cluster has too many objects of this kind for one read.")

// errWatchLost ends a follow whose cluster does not answer. The module asks again after a pause.
var errWatchLost = resourcev2.NewError("UNAVAILABLE", "The Kubernetes API does not answer.")

func (c *moduleCluster) Follow(ctx context.Context, query cluster.Query, emit func(cluster.Event) error) error {
	gvr, watched, err := c.served(query.Kind)
	if err != nil {
		return err
	}
	if !watched {
		return cluster.ErrNotServed
	}
	ctx, cancel := withInformers(ctx, c.client)
	defer cancel()
	events := newModuleEvents(query)
	lease, err := c.client.AcquireInformer(ctx, query.Namespace, gvr, events, clients.WithListProbe(func(err error) error { return err }), clients.Covered())
	if err != nil {
		return err
	}
	defer func() {
		if err := lease.Close(); err != nil {
			c.provider.logger.Warnw("failed to retire a module watch source", diag.ClassifyError(err, false).LogFields()...)
		}
	}()
	syncing, stop := context.WithTimeout(ctx, scopeWatchSyncTimeout)
	defer stop()
	if !lease.WaitForSync(syncing) {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return errWatchLost
	}
	unhealthy, release, err := c.health(ctx, c.client, lease.Informer)
	if err != nil {
		return err
	}
	defer release()
	return events.deliver(ctx, []ending{
		{unhealthy, errWatchLost},
		{lease.Widened(), cluster.ErrMoved},
		{lease.Unwatched(), apierrors.NewForbidden(gvr.GroupResource(), "", errors.New("watching it is not permitted"))},
	}, emit)
}

func (c *moduleCluster) Join(ctx context.Context, query cluster.Query, emit func(cluster.Event) error) error {
	gvr, _, err := c.served(query.Kind)
	if err != nil {
		return cluster.ErrNotShared
	}
	events := newModuleEvents(query)
	guest, err := c.client.JoinInformer(query.Namespace, gvr, events)
	if err != nil {
		return err
	}
	if guest == nil {
		return cluster.ErrNotShared
	}
	defer func() {
		if err := guest.Close(); err != nil {
			c.provider.logger.Debugw("failed to leave a shared source", diag.ClassifyError(err, false).LogFields()...)
		}
	}()
	if !guest.WaitForSync(ctx) {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return cluster.ErrNotShared
	}
	return events.deliver(ctx, []ending{{guest.Ended(), cluster.ErrNotShared}}, emit)
}

// moduleEvents is the handler of one follow. It keeps the last state of each object until the module takes it,
// so a reader that is slow holds nobody up and costs one entry for each object.
type moduleEvents struct {
	query cluster.Query
	ready chan struct{}

	mu      sync.Mutex
	waiting map[string]cluster.Event
}

var _ cache.ResourceEventHandler = (*moduleEvents)(nil)

func newModuleEvents(query cluster.Query) *moduleEvents {
	return &moduleEvents{query: query, ready: make(chan struct{}, 1), waiting: make(map[string]cluster.Event)}
}

func (e *moduleEvents) OnAdd(object any, _ bool) { e.put(object, false) }

func (e *moduleEvents) OnUpdate(before, object any) {
	old, _ := before.(*unstructured.Unstructured)
	if u, ok := object.(*unstructured.Unstructured); ok && old != nil && u.GetResourceVersion() != "" && u.GetResourceVersion() == old.GetResourceVersion() {
		return // A resync repeats what is known.
	}
	e.put(object, false)
}

func (e *moduleEvents) OnDelete(object any) {
	if tombstone, ok := object.(cache.DeletedFinalStateUnknown); ok {
		object = tombstone.Obj
	}
	e.put(object, true)
}

func (e *moduleEvents) put(object any, gone bool) {
	u, ok := object.(*unstructured.Unstructured)
	if !ok || u == nil || e.query.Namespace != "" && u.GetNamespace() != e.query.Namespace {
		return
	}
	event := cluster.Event{Set: u}
	if gone {
		event = cluster.Event{Gone: &cluster.Ref{Kind: e.query.Kind, Namespace: u.GetNamespace(), Name: u.GetName()}}
	}
	e.mu.Lock()
	e.waiting[u.GetNamespace()+"/"+u.GetName()] = event
	e.mu.Unlock()
	select {
	case e.ready <- struct{}{}:
	default:
	}
}

func (e *moduleEvents) take() map[string]cluster.Event {
	e.mu.Lock()
	defer e.mu.Unlock()
	events := e.waiting
	e.waiting = make(map[string]cluster.Event)
	return events
}

// ending is a reason to end a delivery. A nil channel never does.
type ending struct {
	when <-chan struct{}
	err  error
}

// deliver answers the state at the start, says that it was whole, and then what changes, until the context or the source ends.
func (e *moduleEvents) deliver(ctx context.Context, endings []ending, emit func(cluster.Event) error) error {
	ctx, stop := context.WithCancelCause(ctx)
	defer stop(nil)
	for _, end := range endings {
		if end.when != nil {
			go func() {
				select {
				case <-end.when:
					stop(end.err)
				case <-ctx.Done():
				}
			}()
		}
	}
	synced := false
	for {
		for _, event := range e.take() {
			if err := emit(event); err != nil {
				return err
			}
		}
		if !synced {
			synced = true
			if err := emit(cluster.Event{Synced: true}); err != nil {
				return err
			}
		}
		select {
		case <-e.ready:
		case <-ctx.Done():
			return context.Cause(ctx)
		}
	}
}
