package resource

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"slices"
	"time"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"
)

const nativeCatalogRefreshInterval = 30 * time.Second

// nativeRemovalReadInterval is the least time between two reads that a removal makes past the throttle, and the throttle after a read that saw one.
const nativeRemovalReadInterval = 5 * time.Second

type nativeCatalogRefresh struct {
	done chan struct{}
	err  error
}

// Explicit refreshes join shared work and return its result. Ordinary catalog
// observations or reads never enter discovery, even when it is eligible.
func (p *kubernetesProvider) refreshNativeCatalog(ctx context.Context, connectionID string, client *clients.ClientSet) error {
	_, err := p.updateNativeCatalog(ctx, connectionID, client, nil)
	return err
}

type nativeRefreshWait struct {
	active <-chan struct{}
	delay  time.Duration
}

// A background observation is pinned to its generation. When throttled or
// blocked by an in-flight read, it keeps its signal for a trailing refresh.
func (p *kubernetesProvider) updateNativeCatalog(ctx context.Context, connectionID string, client *clients.ClientSet, generation *nativeCatalogGeneration) (nativeRefreshWait, error) {
	p.mu.Lock()
	previous := p.catalogs[connectionID]
	if previous == nil {
		p.mu.Unlock()
		return nativeRefreshWait{}, resourcev2.NewError("UNAVAILABLE", "Connection catalog is not available")
	}
	if previous.generation.client != client || (generation != nil && previous.generation != generation) {
		p.mu.Unlock()
		return nativeRefreshWait{}, resourcev2.NewError("RESET_REQUIRED", "Native connection catalog acquisition was retired")
	}
	if refresh := p.catalogRefreshes[connectionID]; refresh != nil {
		p.mu.Unlock()
		if generation != nil {
			return nativeRefreshWait{active: refresh.done}, nil
		}
		providerLog(p).Debugw("native catalog refresh joined in-flight acquisition")
		select {
		case <-ctx.Done():
			return nativeRefreshWait{}, ctx.Err()
		case <-refresh.done:
			return nativeRefreshWait{}, refresh.err
		}
	}
	// The throttle does not hold back the first definitions the watch read, which a connection starts without. A removal the watch
	// read is held back only by the last removal's read: what was removed would stay in the catalog as served.
	removal := generation != nil && generation.removed.Load()
	delay := time.Until(previous.nextRefresh)
	if removal {
		delay = min(delay, time.Until(previous.generation.removalRead.Add(nativeRemovalReadInterval)))
	}
	if delay > 0 && (generation == nil || !generation.hints.urgent()) {
		err := previous.refreshError
		p.mu.Unlock()
		if generation != nil {
			return nativeRefreshWait{delay: delay}, nil
		}
		providerLog(p).Debugw("native catalog refresh throttled", diag.ClassifyError(err, false).LogFields()...)
		return nativeRefreshWait{}, err
	}
	refresh := &nativeCatalogRefresh{done: make(chan struct{})}
	if p.catalogRefreshes == nil {
		p.catalogRefreshes = make(map[string]*nativeCatalogRefresh)
	}
	p.catalogRefreshes[connectionID] = refresh
	if removal {
		previous.generation.removalRead = time.Now()
	}
	// This read covers the removals seen so far; a later one asks again.
	previous.generation.removed.Store(false)
	p.mu.Unlock()
	owed := previous.generation.hints.attempting()

	var snapshot *nativeCatalogSnapshot
	var changed bool
	refreshStarted := time.Now()
	ctx, span := diag.Tracer().Start(ctx, "kubernetes.catalog.refresh")
	timeout, err := resourcev2.ConnectionAcquisitionTimeout(ctx)
	if err == nil {
		acquisition, cancel := context.WithTimeout(ctx, timeout)
		snapshot, changed, err = p.acquireNativeCatalog(acquisition, connectionID, client, previous, generation != nil)
		cancel()
	}
	p.mu.Lock()
	installed := false
	if p.catalogs[connectionID] != previous || ctx.Err() != nil {
		if err == nil {
			err = resourcev2.NewError("RESET_REQUIRED", "Native connection catalog acquisition was retired")
		}
	} else {
		if err == nil && changed {
			p.catalogs[connectionID] = snapshot
			pruneNativeSchemas(snapshot)
			// The catalog that is installed decides whether a heal is pending, whichever path installed it.
			p.followCatalogHealLocked(ctx, connectionID, snapshot)
			installed = true
		}
		current := p.catalogs[connectionID]
		throttle := nativeCatalogRefreshInterval
		// What was removed may be installed again at once: after a read that saw a removal the next one is not held back long.
		if removal && installed {
			throttle = nativeRemovalReadInterval
		}
		current.nextRefresh = time.Now().Add(throttle)
		current.refreshError = err
		if err == nil && owed {
			previous.generation.hints.published()
		}
	}
	if p.catalogRefreshes[connectionID] == refresh {
		delete(p.catalogRefreshes, connectionID)
	}
	refresh.err = err
	close(refresh.done)
	p.mu.Unlock()
	if installed {
		p.catalogChanges.tell(connectionID)
		p.CatalogChanged()
	}
	if installed && (previous.rbacTargets.revision != snapshot.rbacTargets.revision ||
		(previous.identityHint == nil && snapshot.identityHint != nil) ||
		!slices.Equal(previous.unavailable, snapshot.unavailable) ||
		capabilitiesOf(previous.installedGroups()) != capabilitiesOf(snapshot.installedGroups())) {
		p.invalidateConnectionFacts(ctx, connectionID)
	}
	if snapshot != nil {
		span.SetAttributes(attribute.Int("served_types", len(snapshot.bindings)))
	}
	span.SetAttributes(attribute.Bool("changed", changed), attribute.Int64("duration_ms", time.Since(refreshStarted).Milliseconds()))
	class := diag.EndSpan(span, err, false)
	diag.CatalogRefresh(class.Outcome)
	if class.Outcome == "failure" {
		providerLog(p).Warnw("native catalog refresh failed", append([]any{"changed", changed, "duration_ms", time.Since(refreshStarted).Milliseconds()}, class.LogFields()...)...)
	} else {
		providerLog(p).Debugw("native catalog refresh finished", append([]any{"changed", changed, "duration_ms", time.Since(refreshStarted).Milliseconds()}, class.LogFields()...)...)
	}
	// A replica that lags may not have said the removal yet, and no event asks again: one more read is kept, behind the throttle.
	if removal && !installed {
		return nativeRefreshWait{delay: nativeCatalogRefreshInterval}, err
	}
	// The watch resumes without repeating its snapshot: a publication that failed stays pending a few times, behind the throttle.
	if err != nil && owed && generation != nil && generation.hints.retrying() {
		return nativeRefreshWait{delay: nativeCatalogRefreshInterval}, err
	}
	return nativeRefreshWait{}, err
}

func (p *kubernetesProvider) acquireNativeCatalog(ctx context.Context, connectionID string, client *clients.ClientSet, previous *nativeCatalogSnapshot, discoveryOnly bool) (*nativeCatalogSnapshot, bool, error) {
	support, err := discoverNativeSupport(ctx, client.DiscoveryClient, previous)
	if err != nil {
		return nil, false, err
	}
	// Checking the single backing-cluster UID is a continuity fence, not
	// discovery of scope. A watch-triggered read reuses the admitted scope.
	var hint *resourcev2.NativeAuthorityHint
	if !discoveryOnly || previous.identityHint != nil {
		identity, err := nativeClusterIdentity(ctx, client.KubeClient)
		if err != nil {
			return nil, false, err
		}
		if identity != nil {
			hint = &resourcev2.NativeAuthorityHint{Scheme: nativeClusterIdentityScheme, ID: *identity, Continuity: resourcev2.ContinuityConnectionLocal}
		}
	}
	// An identity that may no longer be read is unknown, not another one: what was read before is what a later UID is compared with.
	if hint == nil && previous != nil {
		hint = previous.identityHint
	}
	if previous != nil && previous.identityHint != nil && hint.ID != previous.identityHint.ID {
		return nil, false, resourcev2.NewError("RESET_REQUIRED", "Native Kubernetes backing identity changed; reconnect before acquiring resources")
	}
	// What the definition watch has read is part of what was read: the digest below covers it.
	if previous != nil {
		previous.generation.hints.apply(support.bindings)
	}
	var watchScope resourcev2.QueryScope
	if discoveryOnly {
		watchScope = previous.watchScope
	} else {
		watchScope, err = p.connections.ResolveScope(ctx, client)
		if err != nil {
			return nil, false, err
		}
	}
	rbacTargets, err := buildRBACTargetCatalog(ctx, support.discovery, support.answered, support.unavailable)
	if err != nil {
		return nil, false, err
	}
	// The other fingerprints are read once, when the connection starts. A refresh
	// carries them forward and re-reads only the namespace UID, which it compares.
	var facts []resourcev2.EnvironmentIdentity
	if previous != nil {
		facts = previous.environmentFacts
	} else {
		facts, err = nativeEnvironmentFacts(ctx, client, support.bindings, watchScope)
		if err != nil {
			return nil, false, err
		}
	}
	// The release of the server is read once, when the connection starts, and every refresh carries it. A server
	// that did not say one is asked again by the refresh: the catalog built without it offers no preview, and
	// is built again when the server says.
	release := nativeRelease{}
	if previous != nil {
		release = previous.release
	}
	if !release.known() {
		release = readNativeRelease(ctx, client)
	}
	// Read at every refresh: the watch of the APIServices and the definitions is what triggers one.
	var served *nativeServing
	if previous != nil {
		served = &previous.serving
	}
	serving := readNativeServing(ctx, client, served)
	encoded, err := json.Marshal(struct {
		Bindings    map[string]nativeType
		Unavailable []nativeUnavailable
		Identity    *resourcev2.NativeAuthorityHint
		WatchScope  resourcev2.QueryScope
		DryRun      bool
		Patch       bool
		Serving     nativeServing
	}{support.bindings, support.unavailable, hint, watchScope, release.servesDryRun(), release.servesPatch(), serving})
	if err != nil {
		return nil, false, err
	}
	digest := sha256.Sum256(encoded)
	revision := hex.EncodeToString(digest[:])
	trace.SpanFromContext(ctx).SetAttributes(attribute.Int("served_types", len(support.bindings)))
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	unchangedDiscovery := previous != nil && previous.discoveryRevision == revision &&
		previous.rbacTargets.revision == rbacTargets.revision
	// Periodic discovery reuses the admitted configuration and scope. It need
	// not rebuild native registrations when neither inventory changed.
	if discoveryOnly && unchangedDiscovery {
		return previous, false, nil
	}
	declared := &nativeIdentity{hint: hint, environment: nativeClusterEnvironment(hint, facts), release: release, serving: serving, unread: nativeUnread(support.unavailable)}
	snapshot, err := p.assembleNativeCatalog(ctx, connectionID, support.bindings, declared, watchScope)
	if err != nil {
		return nil, false, err
	}
	snapshot.environmentFacts = facts
	snapshot.release = release
	snapshot.serving = serving
	snapshot.watchScope = watchScope
	snapshot.rbacTargets = rbacTargets
	if previous != nil {
		if unchangedDiscovery && previous.catalog.Revision == snapshot.catalog.Revision {
			return previous, false, nil
		}
		snapshot.schemas = previous.schemas
		snapshot.generation = previous.generation
	} else {
		snapshot.generation = &nativeCatalogGeneration{client: client}
	}
	snapshot.discoveryRevision = revision
	snapshot.unavailable = support.unavailable
	snapshot.discovery = support.discovery
	return snapshot, true, nil
}
