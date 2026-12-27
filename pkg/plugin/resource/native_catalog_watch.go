package resource

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/watch"
)

const (
	nativeDiscoveryDebounce        = time.Second
	nativeDiscoveryFallback        = 5 * time.Minute
	nativeRegistrationWatchTimeout = 5 * time.Minute
)

var (
	nativeDefinitionResource = schema.GroupVersionResource{Group: "apiextensions.k8s.io", Version: "v1", Resource: "customresourcedefinitions"}
	nativeAPIServiceResource = schema.GroupVersionResource{Group: "apiregistration.k8s.io", Version: "v1", Resource: "apiservices"}
)

// nativeWatcher is what a registration watch needs of a client's resource: the metadata and the dynamic client both give it.
type nativeWatcher interface {
	Watch(context.Context, metav1.ListOptions) (watch.Interface, error)
}

func (p *kubernetesProvider) startNativeConnectionCatalogWatch(ctx context.Context, connection types.Connection, client *clients.ClientSet) error {
	if err := p.startNativeConnectionObserved(ctx, connection, client); err != nil {
		return err
	}
	p.mu.RLock()
	snapshot := p.catalogs[connection.ID]
	p.mu.RUnlock()
	if snapshot != nil && snapshot.generation.client == client {
		session, _ := resourcev2.SessionFromContext(ctx)
		go p.watchNativeCatalog(resourcev2.WithSession(context.Background(), session), connection.ID, snapshot.generation)
	}
	return nil
}

func (p *kubernetesProvider) watchNativeCatalog(ctx context.Context, connectionID string, generation *nativeCatalogGeneration) {
	// The startup context ends when OnStart returns. A lease waits for that start
	// to be admitted, cancels on retirement, and drains before client destruction.
	_ = p.WithClient(ctx, resourcev2.AccessRoute{Connection: connectionID}, func(ctx context.Context, client *clients.ClientSet) error {
		if client != generation.client {
			return nil
		}
		ctx, cancel := client.StreamContext(ctx)
		var watches sync.WaitGroup
		defer func() { cancel(); watches.Wait() }()
		changes, first, gone := make(chan struct{}, 1), make(chan struct{}, 1), make(chan struct{}, 1)
		signal := func(removed bool) {
			to := changes
			if removed {
				generation.removed.Store(true)
				to = gone
			}
			if generation.hints.urgent() {
				to = first
			}
			select {
			case to <- struct{}{}:
			default:
			}
		}
		watchNativeRegistrations(ctx, &watches, client, &generation.hints, signal)
		runNativeCatalogWatch(ctx, changes, first, gone, func() nativeRefreshWait {
			waiting, _ := p.updateNativeCatalog(ctx, connectionID, client, generation)
			return waiting
		})
		return nil
	})
}

// One scheduler covers both registration streams and discovery changes that have
// no registration event. Notifications received during a read queue a trailing
// read; notifications while waiting for the throttle share its pending read. A
// notification on first is read at once, whatever is being waited for. One on
// gone, for something that was removed, is read after the debounce and does not
// wait for a read the throttle holds back.
func runNativeCatalogWatch(ctx context.Context, changes, first, gone <-chan struct{}, refresh func() nativeRefreshWait) {
	timer := time.NewTimer(nativeDiscoveryFallback)
	defer timer.Stop()
	var active <-chan struct{}
	pending := false
	for {
		select {
		case <-ctx.Done():
			return
		case <-changes:
			if !pending {
				pending = true
				timer.Reset(nativeDiscoveryDebounce)
			}
		case <-first:
			pending = true
			// A read in flight is followed by another as soon as it ends.
			if active == nil {
				timer.Reset(0)
			}
		case <-gone:
			pending = true
			if active == nil {
				timer.Reset(nativeDiscoveryDebounce)
			}
		case <-active:
			active = nil
			timer.Reset(0)
		case <-timer.C:
			if ctx.Err() != nil {
				return
			}
			// A notification already queued is covered by this acquisition;
			// changes recorded during the acquisition must remain queued.
			select {
			case <-changes:
				pending = true
			default:
			}
			waiting := refresh()
			switch {
			case pending && waiting.active != nil:
				active = waiting.active
			case pending && waiting.delay > 0:
				timer.Reset(waiting.delay)
			default:
				pending = false
				timer.Reset(nativeDiscoveryFallback)
			}
		}
	}
}

// watchNativeRegistrations starts the watches that say the catalog may have changed. Neither lists. Definitions are read whole, for the presentation of their types
// (native_printer_columns.go); of an APIService only the metadata is read. A watch the user may not open says nothing and is tried again at the slow cadence.
func watchNativeRegistrations(ctx context.Context, watches *sync.WaitGroup, client *clients.ClientSet, hints *nativeCRDHints, signal func(removed bool)) {
	if definitions := client.DynamicClient; definitions != nil {
		watches.Go(func() {
			watchNativeRegistration(ctx, definitions.Resource(nativeDefinitionResource), signal, hints)
		})
	}
	if services := client.MetadataClient; services != nil {
		watches.Go(func() { watchNativeRegistration(ctx, services.Resource(nativeAPIServiceResource), signal, nil) })
	}
}

// errNativeInitialEventsUnserved says that a server ignored the request for initial events.
var errNativeInitialEventsUnserved = errors.New("the server does not serve a watch with initial events")

// watchNativeRegistration watches one resource until ctx ends.
//
// Every object added, changed or deleted is signalled as it is read, whatever becomes of the hints; a deletion says so.
//
// With hints, it also keeps them true. A watch with no revision to resume from begins with a snapshot: the objects there are, as the watch's initial events, ended by a bookmark.
// Only a completed snapshot replaces what is held, because a deletion that was missed is in no later event, and only after one is the watch resumed from a revision. A server
// without initial events sends the same objects to a watch from now, and its first bookmark ends them. Nothing here lists. A refusal forgets the hints, and so does an attempt at
// a snapshot that does not complete one.
func watchNativeRegistration(ctx context.Context, resource nativeWatcher, signal func(removed bool), hints *nativeCRDHints) {
	timeout := int64(nativeRegistrationWatchTimeout / time.Second)
	var version string
	initialEvents := hints != nil
	for ctx.Err() == nil {
		options := metav1.ListOptions{ResourceVersion: version, AllowWatchBookmarks: true, TimeoutSeconds: &timeout}
		var snapshot *nativeCRDHints
		if hints != nil && version == "" {
			snapshot = &nativeCRDHints{}
			if initialEvents {
				options.SendInitialEvents, options.ResourceVersionMatch = new(true), metav1.ResourceVersionMatchNotOlderThan
			}
		}
		attempt, stop := context.WithTimeout(ctx, nativeRegistrationWatchTimeout+nativeDiscoveryDebounce)
		stream, err := resource.Watch(attempt, options)
		if err == nil && version == "" {
			// A first or expired watch cannot cover the preceding observation gap.
			signal(false)
		}
		if err == nil {
			version, err = readNativeRegistrationWatch(attempt, stream, version, signal, hints, snapshot, options.SendInitialEvents != nil)
		}
		stop()
		if options.SendInitialEvents != nil && (errors.Is(err, errNativeInitialEventsUnserved) || apierrors.IsBadRequest(err) || apierrors.IsInvalid(err)) {
			initialEvents = false
			continue
		}
		// An attempt at a snapshot that failed, or ran out its time without completing one, leaves nothing to vouch for what was held.
		if snapshot != nil && version == "" && hints.clear() {
			signal(false)
		}
		delay := nativeCatalogRefreshInterval
		switch {
		case apierrors.IsForbidden(err), apierrors.IsUnauthorized(err), apierrors.IsNotFound(err), apierrors.IsMethodNotSupported(err), apierrors.IsNotAcceptable(err):
			// Authorization and support can change during a connection. Retry at
			// the slow reconciliation cadence, never in a refusal loop.
			version, delay = "", nativeDiscoveryFallback
			if hints != nil && hints.clear() {
				signal(false)
			}
		case apierrors.IsResourceExpired(err), apierrors.IsGone(err):
			version = ""
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}

// readNativeRegistrationWatch reads one stream to its end and says which revision to resume from. While snapshot is set no hint and no revision it reads is used until the
// bookmark that completes it.
func readNativeRegistrationWatch(ctx context.Context, stream watch.Interface, version string, signal func(removed bool), hints, snapshot *nativeCRDHints, initialEvents bool) (string, error) {
	defer stream.Stop()
	for {
		select {
		case <-ctx.Done():
			return version, ctx.Err()
		case event, ok := <-stream.ResultChan():
			if !ok {
				return version, nil
			}
			if event.Type == watch.Error {
				return version, apierrors.FromObject(event.Object)
			}
			object, accessErr := meta.Accessor(event.Object)
			if snapshot != nil {
				switch {
				case event.Type != watch.Bookmark:
					snapshot.observe(event.Type, event.Object)
					signal(false)
				case accessErr != nil || (initialEvents && object.GetAnnotations()[metav1.InitialEventsAnnotationKey] != "true"):
					return version, errNativeInitialEventsUnserved
				default:
					version = object.GetResourceVersion()
					hints.replace(snapshot)
					snapshot = nil
					signal(false)
				}
				continue
			}
			if accessErr == nil && object.GetResourceVersion() != "" {
				version = object.GetResourceVersion()
			}
			switch event.Type {
			case watch.Added, watch.Modified, watch.Deleted:
				if hints != nil {
					hints.observe(event.Type, event.Object)
				}
				signal(event.Type == watch.Deleted)
			}
		}
	}
}
