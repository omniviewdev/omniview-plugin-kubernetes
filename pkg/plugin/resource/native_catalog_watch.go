package resource

import (
	"context"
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
	"k8s.io/client-go/metadata"
)

const (
	nativeDiscoveryDebounce        = time.Second
	nativeDiscoveryFallback        = 5 * time.Minute
	nativeRegistrationWatchTimeout = 5 * time.Minute
)

var nativeRegistrationResources = [...]schema.GroupVersionResource{
	{Group: "apiextensions.k8s.io", Version: "v1", Resource: "customresourcedefinitions"},
	{Group: "apiregistration.k8s.io", Version: "v1", Resource: "apiservices"},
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
		changes := make(chan struct{}, 1)
		signal := func() {
			select {
			case changes <- struct{}{}:
			default:
			}
		}
		if registrations := client.MetadataClient; registrations != nil {
			// Watch only; no list or registration body is needed.
			for _, resource := range nativeRegistrationResources {
				watches.Go(func() { watchNativeRegistration(ctx, registrations.Resource(resource), signal) })
			}
		}
		runNativeCatalogWatch(ctx, changes, func() nativeRefreshWait {
			waiting, _ := p.updateNativeCatalog(ctx, connectionID, client, generation)
			return waiting
		})
		return nil
	})
}

// One scheduler covers both registration streams and discovery changes that have
// no registration event. Notifications received during a read queue a trailing
// read; notifications while waiting for the throttle share its pending read.
func runNativeCatalogWatch(ctx context.Context, changes <-chan struct{}, refresh func() nativeRefreshWait) {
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

func watchNativeRegistration(ctx context.Context, resource metadata.ResourceInterface, signal func()) {
	watchNativeMetadata(ctx, resource, signal, nil, nil)
}

func watchNativeMetadata(ctx context.Context, resource metadata.ResourceInterface, signal func(), health func(bool), firstAttempt func()) {
	timeout := int64(nativeRegistrationWatchTimeout / time.Second)
	var version string
	for ctx.Err() == nil {
		attempt, stop := context.WithTimeout(ctx, nativeRegistrationWatchTimeout+nativeDiscoveryDebounce)
		stream, err := resource.Watch(attempt, metav1.ListOptions{ResourceVersion: version, AllowWatchBookmarks: true, TimeoutSeconds: &timeout})
		if health != nil {
			health(err == nil)
		}
		if err == nil && version == "" {
			// A first or expired watch cannot cover the preceding observation gap.
			signal()
		}
		if firstAttempt != nil {
			firstAttempt()
			firstAttempt = nil
		}
		if err == nil {
			version, err = readNativeRegistrationWatch(attempt, stream, version, signal)
			if health != nil && err != nil && ctx.Err() == nil && attempt.Err() == nil {
				health(false)
			}
		}
		stop()
		delay := nativeCatalogRefreshInterval
		switch {
		case apierrors.IsForbidden(err), apierrors.IsUnauthorized(err), apierrors.IsNotFound(err), apierrors.IsMethodNotSupported(err), apierrors.IsNotAcceptable(err):
			// Authorization and support can change during a connection. Retry at
			// the slow reconciliation cadence, never in a refusal loop.
			version, delay = "", nativeDiscoveryFallback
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

func readNativeRegistrationWatch(ctx context.Context, stream watch.Interface, version string, signal func()) (string, error) {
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
			if object, err := meta.Accessor(event.Object); err == nil && object.GetResourceVersion() != "" {
				version = object.GetResourceVersion()
			}
			switch event.Type {
			case watch.Added, watch.Modified, watch.Deleted:
				signal()
			}
		}
	}
}
