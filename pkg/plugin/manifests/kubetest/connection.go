package kubetest

import (
	"context"
	"sync"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/dynamic"
	core "k8s.io/client-go/kubernetes/typed/core/v1"
	"k8s.io/client-go/metadata"
	"k8s.io/client-go/rest"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
)

// Connection is a plain implementation of what the module asks for, for tests of the module alone. Every
// Follow is a list and a watch of its own, and nothing is shared unless Share says so.
type Connection struct {
	discovery *discovery.DiscoveryClient
	objects   dynamic.Interface
	metadata  metadata.Interface
	core      core.CoreV1Interface

	mu       sync.Mutex
	versions map[cluster.Kind]string
	served   map[string]map[string]cluster.Served // by API version and kind
	shared   map[cluster.Query]*share
	changed  chan struct{}
}

// share is a kind that a reader elsewhere holds.
type share struct {
	objects map[string]*unstructured.Unstructured
	events  []chan cluster.Event
	ended   chan struct{}
}

var _ cluster.Connection = (*Connection)(nil)

func Connect(config *rest.Config) (*Connection, error) {
	c := &Connection{
		versions: make(map[cluster.Kind]string), served: make(map[string]map[string]cluster.Served),
		shared: make(map[cluster.Query]*share), changed: make(chan struct{}),
	}
	var err error
	if c.discovery, err = discovery.NewDiscoveryClientForConfig(config); err != nil {
		return nil, err
	}
	if c.objects, err = dynamic.NewForConfig(config); err != nil {
		return nil, err
	}
	if c.core, err = core.NewForConfig(config); err != nil {
		return nil, err
	}
	c.metadata, err = metadata.NewForConfig(config)
	return c, err
}

func (c *Connection) Secrets() core.SecretsGetter { return c.core }

// ConfigMaps of the server.
func (c *Connection) ConfigMaps() core.ConfigMapsGetter { return c.core }

func (c *Connection) Metadata() metadata.Interface { return c.metadata }

func (c *Connection) Resolve(ctx context.Context, apiVersion, kind string) (cluster.Served, error) {
	c.mu.Lock()
	kinds, ok := c.served[apiVersion]
	c.mu.Unlock()
	if !ok {
		gv, err := schema.ParseGroupVersion(apiVersion)
		if err != nil {
			return cluster.Served{}, cluster.ErrNotServed
		}
		list, err := c.discovery.ServerResourcesForGroupVersionWithContext(ctx, apiVersion)
		if apierrors.IsNotFound(err) {
			list, err = &metav1.APIResourceList{}, nil
		}
		if err != nil {
			return cluster.Served{}, err
		}
		kinds = make(map[string]cluster.Served)
		c.mu.Lock()
		for _, r := range list.APIResources {
			k := cluster.Kind{Group: gv.Group, Resource: r.Name}
			kinds[r.Kind], c.versions[k] = cluster.Served{Kind: k, Namespaced: r.Namespaced}, gv.Version
		}
		c.served[apiVersion] = kinds
		c.mu.Unlock()
	}
	found, ok := kinds[kind]
	if !ok {
		return cluster.Served{}, cluster.ErrNotServed
	}
	return found, nil
}

// Every kind that the modules look for on its own is of version v1, but for the autoscaler, which a manifest brings with it.
func (c *Connection) version(kind cluster.Kind) schema.GroupVersionResource {
	c.mu.Lock()
	defer c.mu.Unlock()
	version := c.versions[kind]
	if version == "" {
		version = "v1"
	}
	return schema.GroupVersionResource{Group: kind.Group, Version: version, Resource: kind.Resource}
}

func (c *Connection) Get(ctx context.Context, ref cluster.Ref) (*unstructured.Unstructured, error) {
	if held := c.Held(ref); held != nil {
		return held, nil
	}
	if ref.Whole() {
		return c.objects.Resource(c.version(ref.Kind)).Namespace(ref.Namespace).Get(ctx, ref.Name, metav1.GetOptions{})
	}
	found, err := c.metadata.Resource(c.version(ref.Kind)).Namespace(ref.Namespace).Get(ctx, ref.Name, metav1.GetOptions{})
	if err != nil {
		return nil, err
	}
	object, err := runtime.DefaultUnstructuredConverter.ToUnstructured(found)
	return &unstructured.Unstructured{Object: object}, err
}

func (c *Connection) List(ctx context.Context, query cluster.Query, visit func(*unstructured.Unstructured) error) error {
	list, err := c.objects.Resource(c.version(query.Kind)).Namespace(query.Namespace).List(ctx, metav1.ListOptions{})
	if err != nil {
		return err
	}
	for i := range list.Items {
		if err := visit(&list.Items[i]); err != nil {
			return err
		}
	}
	return nil
}

func (c *Connection) Heads(ctx context.Context, query cluster.Query, after string) ([]metav1.PartialObjectMetadata, string, error) {
	page, err := c.metadata.Resource(c.version(query.Kind)).Namespace(query.Namespace).List(ctx, metav1.ListOptions{Limit: 500, Continue: after})
	if err != nil {
		return nil, "", err
	}
	return page.Items, page.Continue, nil
}

func (c *Connection) Follow(ctx context.Context, query cluster.Query, emit func(cluster.Event) error) error {
	objects := c.objects.Resource(c.version(query.Kind)).Namespace(query.Namespace)
	list, err := objects.List(ctx, metav1.ListOptions{})
	if err != nil {
		return err
	}
	for i := range list.Items {
		if err := emit(cluster.Event{Set: &list.Items[i]}); err != nil {
			return err
		}
	}
	if err := emit(cluster.Event{Synced: true}); err != nil {
		return err
	}
	stream, err := objects.Watch(ctx, metav1.ListOptions{ResourceVersion: list.GetResourceVersion()})
	if err != nil {
		return err
	}
	defer stream.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case change, ok := <-stream.ResultChan():
			if !ok {
				return apierrors.NewServiceUnavailable("the watch ended")
			}
			object, ok := change.Object.(*unstructured.Unstructured)
			if !ok {
				continue
			}
			event := cluster.Event{Set: object}
			if change.Type == watch.Deleted {
				event = cluster.Event{Gone: &cluster.Ref{Kind: query.Kind, Namespace: object.GetNamespace(), Name: object.GetName()}}
			}
			if err := emit(event); err != nil {
				return err
			}
		}
	}
}

// Share says that somebody elsewhere holds a kind with these objects, and answers how to change
// them and how that reader leaves.
func (c *Connection) Share(query cluster.Query, objects ...*unstructured.Unstructured) (change func(cluster.Event), leave func()) {
	s := &share{objects: make(map[string]*unstructured.Unstructured), ended: make(chan struct{})}
	for _, object := range objects {
		s.objects[object.GetNamespace()+"/"+object.GetName()] = object
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.shared[query] = s
	return func(event cluster.Event) {
			c.mu.Lock()
			defer c.mu.Unlock()
			if event.Gone != nil {
				delete(s.objects, event.Gone.Namespace+"/"+event.Gone.Name)
			} else {
				s.objects[event.Set.GetNamespace()+"/"+event.Set.GetName()] = event.Set
			}
			for _, reader := range s.events {
				reader <- event
			}
		}, func() {
			c.mu.Lock()
			defer c.mu.Unlock()
			delete(c.shared, query)
			close(s.ended)
		}
}

func (c *Connection) holder(query cluster.Query) *share {
	if s := c.shared[cluster.Query{Kind: query.Kind}]; s != nil {
		return s
	}
	return c.shared[query]
}

func (c *Connection) Holds(query cluster.Query) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.holder(query) != nil
}

func (c *Connection) Held(ref cluster.Ref) *unstructured.Unstructured {
	c.mu.Lock()
	defer c.mu.Unlock()
	if s := c.holder(cluster.Query{Kind: ref.Kind, Namespace: ref.Namespace}); s != nil {
		return s.objects[ref.Namespace+"/"+ref.Name]
	}
	return nil
}

func (c *Connection) Join(ctx context.Context, query cluster.Query, emit func(cluster.Event) error) error {
	c.mu.Lock()
	s := c.holder(query)
	if s == nil {
		c.mu.Unlock()
		return cluster.ErrNotShared
	}
	events := make(chan cluster.Event, 4096)
	for _, object := range s.objects {
		events <- cluster.Event{Set: object}
	}
	events <- cluster.Event{Synced: true}
	s.events = append(s.events, events)
	c.mu.Unlock()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-s.ended:
			return cluster.ErrNotShared
		case event := <-events:
			if err := emit(event); err != nil {
				return err
			}
		}
	}
}

func (c *Connection) Changed() <-chan struct{} { return c.changed }
