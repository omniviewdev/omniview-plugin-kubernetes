package clients

import (
	"context"
	"errors"
	"fmt"

	"github.com/omniview/kubernetes/pkg/diag"
	"go.opentelemetry.io/otel/trace"
	"k8s.io/client-go/tools/cache"
)

// acquirePoint is AcquireInformer for a point read (object_point.go). One acquisition of a key starts its informer, from its own readPoint, and
// the key is reserved while it does: another waits, then joins the running informer after a GET of its own (joinPoint). classify is the
// acquisition's probe classifier.
func (cs *ClientSet) acquirePoint(ctx context.Context, key informerKey, selector string, handler cache.ResourceEventHandler, classify func(error) error) (*InformerLease, error) {
	for {
		cs.informersMu.Lock()
		if err := ctx.Err(); err != nil {
			cs.informersMu.Unlock()
			return nil, err
		}
		if cs.informersClosed || cs.DynamicClient == nil {
			cs.informersMu.Unlock()
			informerWarn("informer acquisition rejected", key, "reason", "unavailable")
			return nil, fmt.Errorf("native informer client is unavailable")
		}
		if cs.informers == nil {
			cs.informers = make(map[informerKey]*informerSource)
		}
		source := cs.informers[key]
		switch {
		case source != nil && (source.retiring || source.starting != nil):
			// Another acquisition is starting the informer, or the last one is stopping: wait for it, then look again.
			wait, done := source.starting, source.done
			cs.informersMu.Unlock()
			if wait != nil {
				awaitingPointStart(key)
			}
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-wait:
			case <-done:
				cs.informersMu.Lock()
				if cs.informers[key] == source {
					delete(cs.informers, key)
				}
				cs.informersMu.Unlock()
			}
			continue
		case source != nil:
			lease, err := cs.joinPoint(ctx, source, key, handler, classify)
			if errors.Is(err, errPointReleased) {
				continue
			}
			return lease, err
		}
		source = &informerSource{key: key, starting: make(chan struct{}), stopCh: make(chan struct{}), done: make(chan struct{}), failed: make(chan struct{})}
		cs.informers[key] = source
		diag.InformerSources(int(activeInformerSources.Add(1)))
		cs.informersMu.Unlock()
		return cs.startPoint(ctx, source, key, selector, handler, classify)
	}
}

// startPoint starts the informer of a reserved key from the acquisition's own readPoint. A failure gives the key up: whoever waits looks again.
func (cs *ClientSet) startPoint(ctx context.Context, source *informerSource, key informerKey, selector string, handler cache.ResourceEventHandler, classify func(error) error) (*InformerLease, error) {
	initial, pending, err := readPoint(ctx, cs.DynamicClient, key, selector)
	if err != nil {
		cs.abandonPoint(source)
		var refused *WatchRefusedError
		if errors.As(err, &refused) {
			refused.Err = classify(refused.Err)
			return nil, refused
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, classify(err)
	}
	informer, lw := newPointInformer(cs.DynamicClient, key, selector, initial, pending, trace.SpanContextFromContext(ctx))
	// A refusal while the informer recovers is final: retrying would keep the follow live in name and stale in fact.
	if err := informer.SetWatchErrorHandlerWithContext(func(ctx context.Context, r *cache.Reflector, err error) {
		diag.WatchError(err)
		if authorizationFailure(err) || errors.Is(err, errPointUnsettled) {
			cs.failPoint(source, err)
			return
		}
		cache.DefaultWatchErrorHandler(ctx, r, err)
	}); err != nil {
		lw.release()
		cs.abandonPoint(source)
		return nil, err
	}
	cs.informersMu.Lock()
	if source.retiring || cs.informersClosed {
		cs.informersMu.Unlock()
		lw.release()
		cs.abandonPoint(source)
		return nil, fmt.Errorf("native informer client is unavailable")
	}
	registration, err := informer.AddEventHandler(handler)
	if err != nil {
		cs.informersMu.Unlock()
		lw.release()
		cs.abandonPoint(source)
		informerWarn("informer handler registration failed", key, diag.ClassifyError(err, false).LogFields()...)
		return nil, err
	}
	source.informer, source.release = informer, lw.release
	source.leases = 1
	source.running.Go(func() { informer.Run(source.stopCh) })
	close(source.starting)
	source.starting = nil
	cs.informersMu.Unlock()
	informerLog().Debugw("informer source created", informerLogFields(key)...)
	return &InformerLease{Informer: informer, registration: registration, client: cs, key: key, source: source}, nil
}

// abandonPoint gives up a reserved key whose informer did not start.
func (cs *ClientSet) abandonPoint(source *informerSource) {
	cs.informersMu.Lock()
	if !source.retiring {
		source.retiring = true
		close(source.stopCh)
	}
	if source.starting != nil {
		close(source.starting)
		source.starting = nil
	}
	if cs.informers[source.key] == source {
		delete(cs.informers, source.key)
	}
	cs.informersMu.Unlock()
	source.stop()
}

// failPoint tells every lease of a point informer the refusal it met while it recovered, and stops the informer: the key is free for a new one.
func (cs *ClientSet) failPoint(source *informerSource, err error) {
	cs.informersMu.Lock()
	defer cs.informersMu.Unlock()
	if source.failure == nil {
		source.failure = err
		close(source.failed)
	}
	if !source.retiring {
		source.retiring = true
		close(source.stopCh)
	}
	if cs.informers[source.key] == source {
		delete(cs.informers, source.key)
	}
	informerWarn("point informer could not recover", source.key, diag.ClassifyError(err, false).LogFields()...)
}

// joinPoint joins a running point informer. Its GET is the acquisition's own authorization check and nothing else: what the lease is shown is the
// informer's state, the current one first and every change after, as every other lease is. It is called with informersMu held, and releases it.
// errPointReleased says that the informer stopped while the GET ran: the caller looks again.
func (cs *ClientSet) joinPoint(ctx context.Context, source *informerSource, key informerKey, handler cache.ResourceEventHandler, classify func(error) error) (*InformerLease, error) {
	cs.informersMu.Unlock()
	if _, err := getPoint(ctx, cs.DynamicClient.Resource(key.resource).Namespace(key.namespace), key); err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, classify(err)
	}
	cs.informersMu.Lock()
	defer cs.informersMu.Unlock()
	if source.retiring || cs.informers[key] != source {
		return nil, errPointReleased
	}
	registration, err := source.informer.AddEventHandler(handler)
	if err != nil {
		informerWarn("informer handler registration failed", key, diag.ClassifyError(err, false).LogFields()...)
		return nil, err
	}
	source.leases++
	return &InformerLease{Informer: source.informer, registration: registration, client: cs, key: key, source: source}, nil
}
