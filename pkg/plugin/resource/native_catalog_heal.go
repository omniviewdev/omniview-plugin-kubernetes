package resource

import (
	"context"
	"slices"
	"strings"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// A catalog that lacks an API group because it did not answer discovery is read again while the connection is open, so that the kinds of the group appear when it recovers
// without a reconnect.
//
// An attempt shares the bounded discovery refresh: one discovery at a time for a connection, at most one every 30 seconds, and a
// merge that never takes a kind away on the strength of a group that did not answer or of an index that lists none of the extension groups the catalog knew
// (mergeNativeDiscovery, withAbsentNativeExtensions). One wait is pending for a connection, whatever the number of groups: the heal has no timer or goroutine for each of them, and
// none once the connection stops. (An attempt on a server without aggregated discovery does start one goroutine and one timeout for each extension group version, for at most one bound.)
//
// What an attempt costs: the discovery, which is two requests on a server with aggregated discovery (every group, version and resource is in /api and /apis) and one more for
// every group version on a server without it; and one request to revalidate a known cluster identity (the kube-system namespace). It does not list namespaces.
// A group that never answers costs that every 5 minutes. On a server without aggregated discovery a group whose read hangs
// holds its request open for one bound (nativeGroupReadBound, at most 5 s, the same for all the groups that hang together) and then is named again with the reason timeout; the
// attempt waits on nothing else, ends when the connection stops, and leaves no goroutine behind.
//
// A group that answers changes the catalog's revision and not its binding epoch (the SDK's catalog_revision.go), so the host's open sources and watches keep running and the host
// reads the new kinds at its next demand. An open graph observation can answer RESET_REQUIRED ("Graph declaration membership changed"); the permissions view
// watches the separate installed discovery inventory revision via connection metadata.

// nativeHealMaxInterval is the longest wait between two attempts.
const nativeHealMaxInterval = 5 * time.Minute

// nativeHealInterval is the wait before attempt n, the first being 0: the refresh
// throttle, then doubling up to nativeHealMaxInterval. Tests replace it.
var nativeHealInterval = func(attempt int) time.Duration {
	return min(nativeCatalogRefreshInterval<<min(attempt, 4), nativeHealMaxInterval)
}

// nativeHealAfter runs f once after d and returns what cancels it. Tests replace it.
var nativeHealAfter = func(d time.Duration, f func()) (stop func() bool) {
	return time.AfterFunc(d, f).Stop
}

// nativeCatalogHeal is one pending attempt. session carries the plugin's settings
// (the acquisition timeout) from the start or the refresh that began the attempts.
// The entry stays the connection's pending attempt while it runs, so that a refresh
// that installs a catalog meanwhile finds a heal and does not begin a second one.
type nativeCatalogHeal struct {
	session    resourcev2.Session
	generation *nativeCatalogGeneration
	attempt    int
	stop       func() bool
}

// armCatalogHealLocked schedules attempt n for a connection, replacing a pending
// one. The caller holds p.mu.
func (p *kubernetesProvider) armCatalogHealLocked(connectionID string, session resourcev2.Session, generation *nativeCatalogGeneration, attempt int) {
	p.stopCatalogHealLocked(connectionID)
	if p.catalogHeals == nil {
		p.catalogHeals = make(map[string]*nativeCatalogHeal)
	}
	heal := &nativeCatalogHeal{session: session, generation: generation, attempt: attempt}
	heal.stop = nativeHealAfter(nativeHealInterval(attempt), func() { p.healCatalog(connectionID, heal) })
	p.catalogHeals[connectionID] = heal
}

// stopCatalogHealLocked cancels the pending attempt of a connection. An attempt
// already running finds that it is no longer the pending one and ends the loop.
// The caller holds p.mu.
func (p *kubernetesProvider) stopCatalogHealLocked(connectionID string) {
	if heal := p.catalogHeals[connectionID]; heal != nil {
		heal.stop()
		delete(p.catalogHeals, connectionID)
	}
}

// followCatalogHealLocked is what an installed catalog asks of the heal: a wait to be
// pending while it lacks a group, which is begun if none is (at the first attempt's
// interval) and otherwise kept with its backoff; none once it lacks nothing. The
// caller holds p.mu.
func (p *kubernetesProvider) followCatalogHealLocked(ctx context.Context, connectionID string, snapshot *nativeCatalogSnapshot) {
	if len(snapshot.unavailable) == 0 {
		p.stopCatalogHealLocked(connectionID)
		return
	}
	if p.catalogHeals[connectionID] != nil {
		return
	}
	session, _ := resourcev2.SessionFromContext(ctx)
	p.armCatalogHealLocked(connectionID, session, snapshot.generation, 0)
}

// healCatalog runs one attempt, then arms the next while the installed catalog
// still lacks a group.
func (p *kubernetesProvider) healCatalog(connectionID string, heal *nativeCatalogHeal) {
	p.mu.Lock()
	pending := p.catalogHeals[connectionID] == heal
	p.mu.Unlock()
	if !pending {
		return
	}

	ctx := resourcev2.WithSession(context.Background(), heal.session)
	err := p.WithClient(ctx, resourcev2.AccessRoute{Connection: connectionID}, func(ctx context.Context, client *clients.ClientSet) error {
		_, err := p.updateNativeCatalog(ctx, connectionID, client, heal.generation)
		return err
	})

	p.mu.Lock()
	if p.catalogHeals[connectionID] == heal {
		// Nothing stopped, restarted or ended the loop meanwhile: wait longer while the installed catalog still lacks a group, and end the loop when it lacks none.
		if after := p.catalogs[connectionID]; after != nil && len(after.unavailable) != 0 {
			p.armCatalogHealLocked(connectionID, heal.session, heal.generation, heal.attempt+1)
		} else {
			delete(p.catalogHeals, connectionID)
		}
	}
	p.mu.Unlock()
	if err != nil {
		providerLog(p).Debugw("native catalog heal attempt failed", "attempt", heal.attempt+1, "error_code", resourcev2.ErrorCode(err))
	}
}

// nativeUnread is the catalog's Unread for the group versions that did not answer: the types of each such group, each group once. With more groups than a catalog names, it is every type.
func nativeUnread(unavailable []nativeUnavailable) []string {
	var unread []string
	for _, version := range unavailable {
		if group, _, found := strings.Cut(version.GroupVersion, "/"); found {
			unread = append(unread, "k8s:"+group+"/*")
		}
	}
	slices.Sort(unread)
	unread = slices.Compact(unread)
	if len(unread) > resourcev2.MaxCatalogUnread {
		return []string{"*"}
	}
	return unread
}

// The connection fact FactUnavailableAPIGroups names the API group versions the catalog lacks because they did not answer, with the reason of each; the catalog's Unread
// names their types and gives no reason. It is absent while every group answers. Its value is an object: count, how many group versions do not answer, and groups, the
// first unavailableGroupsListed of them in order, each {groupVersion, reason}.

// unavailableGroupsListed is how many group versions the fact names; the rest are counted. The SDK refuses a metadata value over 16 KiB (resourcev2.MaxConnectionMetadataEntryBytes)
// and then fails the observation of every fact of the connection, the server address and the version among them, so the fact has to be bounded whatever the cluster has.
// 32 names whose JSON is as long as the longest legal name (a group of 253 characters, a version of 63, and the reason and the JSON around them) are about 12 KiB; clipGroupVersion
// holds every name to that, by its JSON and not by its length.
const unavailableGroupsListed = 32

// unavailableGroupsValue is the value of the fact FactUnavailableAPIGroups for the group versions that did not answer.
func unavailableGroupsValue(unavailable []nativeUnavailable) map[string]any {
	listed := unavailable[:min(len(unavailable), unavailableGroupsListed)]
	groups := make([]any, 0, len(listed))
	for _, group := range listed {
		groups = append(groups, map[string]any{"groupVersion": clipGroupVersion(group.GroupVersion), "reason": group.Reason})
	}
	return map[string]any{"count": len(unavailable), "groups": groups}
}

// catalogFacts is what the installed catalog already says of the cluster: reading it makes no request.
type catalogFacts struct {
	// clusterUID is the UID of the kube-system Namespace, which the start of the connection read (nativeClusterIdentity). It is empty when the user may not read it.
	clusterUID string
	// groups are the API groups that are installed and answer discovery, sorted (answeredGroups).
	groups []string
	// installed are the API groups that are installed, whether or not they answer, sorted (installedGroups).
	installed []string
	// unavailable are the group versions that did not answer.
	unavailable       []nativeUnavailable
	inventoryRevision string
}

// facts is what the catalog says of the cluster. The caller holds p.mu.
func (s *nativeCatalogSnapshot) facts() catalogFacts {
	facts := catalogFacts{groups: s.answeredGroups(), installed: s.installedGroups(), unavailable: s.unavailable, inventoryRevision: s.rbacTargets.revision}
	if s.identityHint != nil && s.identityHint.Scheme == nativeClusterIdentityScheme {
		facts.clusterUID = s.identityHint.ID
	}
	return facts
}

// installedGroups are the API groups the server lists: those with a group version that answered discovery and those with one that did not, sorted, each once. A group that does not answer is
// installed all the same, and one that the server's index no longer lists is in neither. The core group has no name and is not one of them.
func (s *nativeCatalogSnapshot) installedGroups() []string {
	groups := s.answeredGroups()
	for _, unavailable := range s.unavailable {
		if group, _, found := strings.Cut(unavailable.GroupVersion, "/"); found {
			groups = append(groups, group)
		}
	}
	slices.Sort(groups)
	return slices.Compact(groups)
}

// answeredGroups are the API groups with a group version that answered discovery: the groups the catalog serves, sorted, each once. The core group has no name and is not one of them. A group
// version that did not answer is not counted, whether or not a merge kept its old resources (mergeNativeDiscovery): the group is installed, and what it serves is not there.
func (s *nativeCatalogSnapshot) answeredGroups() []string {
	down := make(map[string]struct{}, len(s.unavailable))
	for _, group := range s.unavailable {
		down[group.GroupVersion] = struct{}{}
	}
	var groups []string
	for _, list := range s.discovery.lists {
		if list == nil {
			continue
		}
		if _, unavailable := down[list.GroupVersion]; unavailable {
			continue
		}
		if group, _, found := strings.Cut(list.GroupVersion, "/"); found {
			groups = append(groups, group)
		}
	}
	slices.Sort(groups)
	return slices.Compact(groups)
}

