package helm

import (
	"cmp"
	"encoding/json"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"helm.sh/helm/v3/pkg/chart"
	"helm.sh/helm/v3/pkg/release"
)

const (
	// maxReleaseFactsBytes bounds the derived facts of one release: a release
	// whose membership exceeds it carries its chart facts without members.
	maxReleaseFactsBytes = 512 << 10
)

// KeptFacts is what the facts of a stored release are derived from, without its manifest, its values and its
// templates. The members are resolved again for each answer, because a cluster can come to serve their kinds later.
type KeptFacts struct {
	facts      map[string]resource.FactValue
	icon       string
	membership *releaseMembership
	// namespace is where the release was installed, which is not always where its records are.
	namespace string
}

// KeepFacts reads them from the JSON of a stored record and the objects of its manifest. It answers nil when there are none.
func KeepFacts(record []byte, objects []manifests.Entry) *KeptFacts {
	var stored struct {
		Info      *release.Info
		Manifest  string
		Namespace string
		Chart     *struct {
			Metadata *chart.Metadata
			Lock     *chart.Lock
		}
	}
	if json.Unmarshal(record, &stored) != nil || stored.Chart == nil {
		return nil
	}
	return keepFacts(&release.Release{Namespace: stored.Namespace, Info: stored.Info, Manifest: stored.Manifest, Chart: &chart.Chart{Metadata: stored.Chart.Metadata, Lock: stored.Chart.Lock}}, objects)
}

func keepFacts(rel *release.Release, objects []manifests.Entry) *KeptFacts {
	if rel.Chart == nil || rel.Chart.Metadata == nil {
		return nil
	}
	meta := rel.Chart.Metadata
	icon, hasIcon := chartIcon(meta.Icon)
	sources := chartSources(meta.Sources)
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
	return &KeptFacts{facts: entity, icon: icon, membership: membershipOf(rel, objects), namespace: rel.Namespace}
}

// Derive answers the facts of the release at ref with the kinds that the cluster serves now.
func (k *KeptFacts) Derive(ref resource.ResourceReference, kinds *facts.Kinds) *resource.DerivedFacts {
	if k == nil {
		return nil
	}
	derived := &resource.DerivedFacts{}
	if len(k.facts) != 0 {
		derived.Facts = k.facts
	}
	if k.membership != nil {
		derived.Links = memberLinks(k.membership, ref, cmp.Or(k.namespace, namespaceOf(ref)), kinds, k.icon)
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
func memberLinks(membership *releaseMembership, ref resource.ResourceReference, releaseNamespace string, kinds *facts.Kinds, icon string) []resource.DerivedLink {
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
