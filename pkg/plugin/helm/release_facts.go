package helm

import (
	"container/list"
	"os"
	"sync"
	"weak"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"helm.sh/helm/v3/pkg/release"
)

const (
	// maxReleaseFactsBytes bounds the derived facts of one release: a release
	// whose membership exceeds it carries its chart facts without members.
	maxReleaseFactsBytes = 512 << 10
	// releaseCacheBytes bounds the encoded records releaseCache holds for every
	// connection together; a record above releaseCacheEntryBytes is never held.
	releaseCacheBytes      = 32 << 20
	releaseCacheEntryBytes = releaseCacheBytes / 4
)

// connectionKinds returns the native kinds of a connection's catalog, which
// address the members of its releases, or nil before the catalog is known.
func (h *HelmAncillary) connectionKinds(connection string) *facts.Kinds {
	if h.kinds == nil {
		return nil
	}
	return h.kinds(connection)
}

// releaseRecord is the record of an installed release with the facts derived
// from it while it is in memory; kinds addresses its members.
func releaseRecord(kinds *facts.Kinds, ref resource.ResourceReference, snapshot namedReleaseSnapshot) (resource.Record, error) {
	record, err := helmReleaseRecord(ref, snapshot)
	if err != nil {
		return resource.Record{}, err
	}
	record.Derived = releaseDerived(snapshot.release, ref, kinds)
	return record, nil
}

// releaseCost is a record's share of a source page on the wire.
type releaseCost struct{ bytes, nodes, fields int }

func releaseRecordCost(record resource.Record) (releaseCost, error) {
	bytes, nodes, fields, err := resource.SourceRecordWireCost(record)
	return releaseCost{bytes: bytes, nodes: nodes, fields: fields}, err
}

// releaseCacheKey names one installed release as one connection generation
// (its client, and so its credentials) reads it.
type releaseCacheKey struct {
	client                                                   weak.Pointer[clients.ClientSet]
	connection, provider, authority, driver, namespace, name string
}

func newReleaseCacheKey(client *clients.ClientSet, target resource.ReadTarget, namespace, name string) releaseCacheKey {
	return releaseCacheKey{
		client: weak.Make(client), connection: target.Route.Connection, provider: target.Provider, authority: target.Authority,
		driver: os.Getenv("HELM_DRIVER"), namespace: namespace, name: name,
	}
}

// releaseStorage is the stored state of a release's latest revision. Helm
// rewrites a revision in place as it moves from pending to deployed to
// superseded: that changes the storage object's resourceVersion, never its UID
// or the revision number, so all three identify the state.
type releaseStorage struct {
	uid, resourceVersion string
	version              int
}

type releaseCacheEntry struct {
	key     releaseCacheKey
	storage releaseStorage
	kinds   *facts.Kinds // the catalog the member links were resolved against
	record  resource.Record
	cost    releaseCost
	element *list.Element
}

// releaseRecordCache keeps the records of installed releases, so that a release
// whose storage state is unchanged since the same connection generation last
// read it is neither fetched nor decoded again: the metadata listing naming its
// state is the read's own authorized observation. Held records are shared and
// never modified. The least recently used go first beyond releaseCacheBytes.
type releaseRecordCache struct {
	mu      sync.Mutex
	bytes   int
	recent  list.List // *releaseCacheEntry, most recently used first
	entries map[releaseCacheKey]*releaseCacheEntry
}

var releaseCache releaseRecordCache

// lookup returns the record held for a release in this storage state, with
// member links resolved against the same catalog kinds.
func (c *releaseRecordCache) lookup(key releaseCacheKey, storage releaseStorage, kinds *facts.Kinds) (resource.Record, releaseCost, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	entry := c.entries[key]
	if entry == nil || entry.storage != storage || entry.kinds != kinds {
		return resource.Record{}, releaseCost{}, false
	}
	c.recent.MoveToFront(entry.element)
	return entry.record, entry.cost, true
}

// hold keeps a record for later reads of the same storage state.
func (c *releaseRecordCache) hold(key releaseCacheKey, storage releaseStorage, kinds *facts.Kinds, record resource.Record, cost releaseCost) {
	if storage.uid == "" || storage.resourceVersion == "" || cost.bytes > releaseCacheEntryBytes {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.entries == nil {
		c.entries = make(map[releaseCacheKey]*releaseCacheEntry)
	}
	if prior := c.entries[key]; prior != nil {
		c.drop(prior)
	}
	entry := &releaseCacheEntry{key: key, storage: storage, kinds: kinds, record: record, cost: cost}
	entry.element = c.recent.PushFront(entry)
	c.entries[key] = entry
	c.bytes += cost.bytes
	for c.bytes > releaseCacheBytes {
		c.drop(c.recent.Back().Value.(*releaseCacheEntry))
	}
}

func (c *releaseRecordCache) drop(entry *releaseCacheEntry) {
	c.recent.Remove(entry.element)
	delete(c.entries, entry.key)
	c.bytes -= entry.cost.bytes
}

// releaseDerived derives the facts of an installed release: its chart's name,
// version, icon and sources and, for a deployed release, a member link to every
// rendered member the connection's catalog can address, carrying the facts of
// the chart that rendered it.
func releaseDerived(rel *release.Release, ref resource.ResourceReference, kinds *facts.Kinds) *resource.DerivedFacts {
	if rel.Chart == nil || rel.Chart.Metadata == nil {
		return nil
	}
	meta := rel.Chart.Metadata
	icon, hasIcon := chartIcon(meta.Icon)
	sources := chartSources(meta.Sources)
	derived := &resource.DerivedFacts{}
	entity := make(map[string]resource.FactValue, 4)
	if chartSegment(meta.Name) && len(meta.Name) <= resource.MaxFactTextBytes {
		entity[facts.Chart] = resource.StringFact(meta.Name)
	}
	if meta.Version != "" && len(meta.Version) <= 128 {
		entity[facts.ChartVersion] = resource.StringFact(meta.Version)
	}
	if hasIcon {
		entity[facts.ChartIcon] = resource.StringFact(icon)
	}
	if len(sources) != 0 {
		entity[facts.ChartSources] = resource.StringsFact(sources)
	}
	if len(entity) != 0 {
		derived.Facts = entity
	}
	if membership := membershipOf(rel); membership != nil {
		derived.Links = memberLinks(membership, ref, kinds, icon)
		if resource.DerivedWireSize(*derived) > maxReleaseFactsBytes {
			derived.Links = nil
		}
	}
	if derived.Facts == nil && derived.Links == nil {
		return nil
	}
	return derived
}

type memberAddress struct {
	typ, namespace, name string
}

// memberLinks links a release to its members. A member whose kind this
// connection does not serve cannot be addressed and is left out; so are
// members that resolve to the same object. A namespaced member without a
// namespace in the manifest lives in the release namespace. Members rendered by
// one chart share its facts.
func memberLinks(membership *releaseMembership, ref resource.ResourceReference, kinds *facts.Kinds, icon string) []resource.DerivedLink {
	releaseNamespace := namespaceOf(ref)
	chartFacts := make(map[string]map[string]resource.FactValue, len(membership.charts))
	scopes := make(map[string][]resource.ScopeEntry, 1)
	indices := make(map[memberAddress]int, len(membership.members))
	links := make([]resource.DerivedLink, 0, len(membership.members))
	for _, member := range membership.members {
		target, known := kinds.Lookup(member.group, member.kind)
		if !known {
			continue
		}
		namespace := ""
		if target.Namespaced {
			namespace = member.namespace
			if namespace == "" {
				namespace = releaseNamespace
			}
		}
		address := memberAddress{target.Type, namespace, member.name}
		if prior, duplicate := indices[address]; duplicate {
			if prior >= 0 {
				links[prior].Relation = ""
				indices[address] = -1
			}
			continue
		}
		scope, ok := scopes[namespace]
		if !ok {
			scope = []resource.ScopeEntry{}
			if namespace != "" {
				scope = []resource.ScopeEntry{{Dimension: "namespace", Value: namespace}}
			}
			scopes[namespace] = scope
		}
		values, ok := chartFacts[member.chart]
		if !ok {
			values = memberChartFacts(membership, member.chart, icon)
			chartFacts[member.chart] = values
		}
		indices[address] = len(links)
		links = append(links, resource.DerivedLink{
			Relation:  resource.LinkRelationMemberOf,
			Direction: resource.EdgeIncoming,
			Target: resource.ResourceReference{Address: resource.ResourceAddress{
				Provider: ref.Address.Provider, Authority: ref.Address.Authority, Type: target.Type, Scope: scope, ID: member.name,
			}},
			Facts: values,
		})
	}
	kept := links[:0]
	for _, link := range links {
		if link.Relation != "" {
			kept = append(kept, link)
		}
	}
	if len(kept) == 0 {
		return nil
	}
	return kept
}

// memberChartFacts are the facts of the chart at a template path, as a member
// link carries them: the chart name, and what storage proves of its origin.
func memberChartFacts(membership *releaseMembership, path, icon string) map[string]resource.FactValue {
	chart := membership.charts[path]
	values := map[string]resource.FactValue{facts.Chart: resource.StringFact(chart.name)}
	if path == membership.root {
		if icon != "" {
			values[facts.ChartIcon] = resource.StringFact(icon)
		}
		if len(chart.sources) != 0 {
			values[facts.ChartSources] = resource.StringsFact(chart.sources)
		}
	}
	if chart.repository != "" {
		values[facts.ChartRepository] = resource.StringFact(chart.repository)
	}
	return values
}

// chartSources keeps the public source locations a chart declares, at most eight.
func chartSources(declared []string) []string {
	var sources []string
	for _, source := range declared {
		if chartLocation(source) {
			sources = append(sources, source)
			if len(sources) == membershipChartSources {
				break
			}
		}
	}
	return sources
}
