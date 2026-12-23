package helm

import (
	"fmt"
	"strings"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"helm.sh/helm/v3/pkg/chart"
	"helm.sh/helm/v3/pkg/release"
)

const stackIcon = "https://raw.githubusercontent.com/prometheus-community/helm-charts/main/charts/kube-prometheus-stack/icon.png"

func stackRelease(manifest string) *release.Release {
	return &release.Release{
		Name: "observatory", Namespace: "observability", Version: 4,
		Info: &release.Info{Status: release.StatusDeployed},
		Chart: &chart.Chart{Metadata: &chart.Metadata{
			Name: "kube-prometheus-stack", Version: "94.4.1", Icon: stackIcon,
			Sources: []string{"https://github.com/prometheus-community/helm-charts", "https://user:secret@source.invalid/chart"},
			Dependencies: []*chart.Dependency{
				{Name: "grafana", Alias: "dashboards", Version: "14.7.1", Repository: "oci://ghcr.io/grafana-community/helm-charts"},
				{Name: "custom", Version: "^1.1.0"},
			},
		}},
		Manifest: manifest,
	}
}

const stackManifest = `---
# Source: kube-prometheus-stack/charts/dashboards/templates/service.yaml
apiVersion: v1
kind: Service
metadata:
  name: non-brand-service
---
# Source: kube-prometheus-stack/templates/grafana/dashboards.yml
apiVersion: v1
kind: ConfigMap
metadata:
  name: parent-dashboard
  namespace: observability
---
# Source: kube-prometheus-stack/templates/ambiguous.yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: duplicated
---
# Source: kube-prometheus-stack/charts/dashboards/templates/deployment.yaml
apiVersion: apps/v1beta1
kind: Deployment
metadata:
  name: duplicated
---
apiVersion: v1
kind: Service
metadata:
  name: unproven
---
# Source: kube-prometheus-stack/charts/custom/templates/configmap.yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: unresolved-child
---
# Source: kube-prometheus-stack/templates/clusterrole.yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: stack-reader
  namespace: ignored
---
# Source: kube-prometheus-stack/templates/widget.yaml
apiVersion: example.com/v1
kind: Widget
metadata:
  name: not-served
`

func stackKinds() *facts.Kinds {
	kinds := facts.NewKinds(4)
	kinds.Add("", "Service", "k8s:/services", true)
	kinds.Add("", "ConfigMap", "k8s:/configmaps", true)
	kinds.Add("apps", "Deployment", "k8s:apps/deployments", true)
	kinds.Add("rbac.authorization.k8s.io", "ClusterRole", "k8s:rbac.authorization.k8s.io/clusterroles", false)
	return kinds
}

func releaseRef() resource.ResourceReference {
	return resource.ResourceReference{Address: resource.ResourceAddress{
		Provider: "kubernetes", Authority: "cluster", Type: ReleaseType, ID: "observatory",
		Scope: []resource.ScopeEntry{{Dimension: "namespace", Value: "observability"}},
	}}
}

func releaseDescriptor() resource.ResourceType {
	for _, descriptor := range HelmResourceTypes() {
		if descriptor.Type == ReleaseType {
			return descriptor
		}
	}
	panic("no release type")
}

func member(typ, namespace, name string) resource.ResourceReference {
	scope := []resource.ScopeEntry{}
	if namespace != "" {
		scope = []resource.ScopeEntry{{Dimension: "namespace", Value: namespace}}
	}
	return resource.ResourceReference{Address: resource.ResourceAddress{Provider: "kubernetes", Authority: "cluster", Type: typ, Scope: scope, ID: name}}
}

func TestReleaseFactsLinkMembersToTheirSupplyingChart(t *testing.T) {
	derived := releaseDerived(stackRelease(stackManifest), releaseRef(), stackKinds())
	require.NotNil(t, derived)
	require.NoError(t, resource.ValidateDerivedFacts(releaseDescriptor(), *derived))
	root := map[string]resource.FactValue{
		facts.Chart: resource.StringFact("kube-prometheus-stack"), facts.ChartIcon: resource.StringFact(stackIcon),
		facts.ChartSources: resource.StringsFact([]string{"https://github.com/prometheus-community/helm-charts"}),
	}
	require.Equal(t, map[string]resource.FactValue{
		facts.Chart: resource.StringFact("kube-prometheus-stack"), facts.ChartVersion: resource.StringFact("94.4.1"),
		facts.ChartIcon:    resource.StringFact(stackIcon),
		facts.ChartSources: resource.StringsFact([]string{"https://github.com/prometheus-community/helm-charts"}),
	}, derived.Facts)
	require.Equal(t, []resource.DerivedLink{
		{Relation: resource.LinkRelationMemberOf, Direction: resource.EdgeIncoming, Target: member("k8s:/services", "observability", "non-brand-service"), Facts: map[string]resource.FactValue{
			facts.Chart: resource.StringFact("grafana"), facts.ChartRepository: resource.StringFact("oci://ghcr.io/grafana-community/helm-charts"),
		}},
		{Relation: resource.LinkRelationMemberOf, Direction: resource.EdgeIncoming, Target: member("k8s:/configmaps", "observability", "parent-dashboard"), Facts: root},
		{Relation: resource.LinkRelationMemberOf, Direction: resource.EdgeIncoming, Target: member("k8s:rbac.authorization.k8s.io/clusterroles", "", "stack-reader"), Facts: root},
	}, derived.Links)

	failed := stackRelease(stackManifest)
	failed.Info.Status = release.StatusFailed
	derived = releaseDerived(failed, releaseRef(), stackKinds())
	require.Nil(t, derived.Links, "only a deployed release proves its members")
	require.Equal(t, "kube-prometheus-stack", *derived.Facts[facts.Chart].String)
	require.Nil(t, releaseDerived(stackRelease(stackManifest), releaseRef(), nil).Links, "members of a connection without a catalog cannot be addressed")

	var oversized strings.Builder
	for i := range membershipManifestDocuments + 1 {
		fmt.Fprintf(&oversized, "---\n# Source: kube-prometheus-stack/templates/configmap.yaml\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: config-%d\n", i)
	}
	require.Nil(t, releaseDerived(stackRelease(oversized.String()), releaseRef(), stackKinds()).Links, "a manifest over the document bound proves no membership")
}

func TestReleaseFactsResolveConflictingNamespacesAsAmbiguous(t *testing.T) {
	manifest := `---
# Source: kube-prometheus-stack/templates/a.yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: shared
---
# Source: kube-prometheus-stack/templates/b.yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: shared
  namespace: observability
---
# Source: kube-prometheus-stack/templates/c.yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: elsewhere
  namespace: other
`
	derived := releaseDerived(stackRelease(manifest), releaseRef(), stackKinds())
	require.Len(t, derived.Links, 1)
	require.Equal(t, member("k8s:/configmaps", "other", "elsewhere"), derived.Links[0].Target)
}

// An idle release source is re-read periodically: a release whose storage is
// unchanged is neither fetched nor decoded again, while Helm's in-place rewrite
// of a revision (pending to deployed: same UID and revision) is read again.
func TestEnumerateReleasesReusesUnchangedStorage(t *testing.T) {
	t.Setenv("HELM_DRIVER", "secrets")
	fake := newHelmStorageFake(t, []string{"app", "web"}, 2)
	client, ctx := fake.client(t)
	first := enumerateAll(t, ctx, client, 256)
	require.EqualValues(t, 2, fake.secretGets.Load())

	fake.reset()
	require.Equal(t, first, enumerateAll(t, ctx, client, 256))
	require.EqualValues(t, 0, fake.secretGets.Load(), "unchanged storage is read again")

	for i := range fake.secrets {
		if fake.secrets[i].Name == "sh.helm.release.v1.web.v2" {
			fake.secrets[i].ResourceVersion = "2"
		}
	}
	fake.reset()
	require.Equal(t, first, enumerateAll(t, ctx, client, 256))
	require.Equal(t, map[string]int{"sh.helm.release.v1.web.v2": 1}, fake.gets, "only the rewritten revision is read again")

	other, otherCtx := fake.client(t)
	fake.reset()
	enumerateAll(t, otherCtx, other, 256)
	require.EqualValues(t, 2, fake.secretGets.Load(), "another connection generation reads storage with its own credentials")
}

// Member links cost several wire messages each: releases that together exceed
// the frame's node limit are split across pages, never refused.
func TestEnumerateReleasesBudgetsPagesByWireNodes(t *testing.T) {
	t.Setenv("HELM_DRIVER", "secrets")
	// Fill most of the node budget with cheap list values. The derived
	// member links must still be what tips the records over the limit.
	const releases, members = 14, 128
	// A null list entry costs two wire nodes; leave room for 512 nodes per release.
	config := map[string]any{"values": make([]any, (resource.MaxValueNodes/releases-512)/2)}
	var manifest strings.Builder
	for i := range members {
		fmt.Fprintf(&manifest, "---\n# Source: wide/templates/config.yaml\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: config-%d\n", i)
	}
	fake := &helmStorageFake{gets: map[string]int{}}
	for i := range releases {
		fake.add(t, &release.Release{
			Name: fmt.Sprintf("wide-%02d", i), Namespace: "selected", Version: 1,
			Config:   config,
			Info:     &release.Info{Status: release.StatusDeployed},
			Chart:    &chart.Chart{Metadata: &chart.Metadata{Name: "wide", Version: "1.0.0"}},
			Manifest: manifest.String(),
		})
	}
	client, ctx := fake.client(t)
	kinds := facts.NewKinds(1)
	kinds.Add("", "ConfigMap", "k8s:/configmaps", true)
	h := NewHelmAncillary(zap.NewNop().Sugar(), func(string) *facts.Kinds { return kinds })
	pages, total, allNodes := 0, 0, 0
	var cursor *string
	for {
		page, err := h.Enumerate(ctx, client, resource.EnumerateRequest{Target: enumerateTarget(), PageSize: 256, Cursor: cursor})
		require.NoError(t, err)
		_, nodes, fields, err := resource.SourcePageWireCost(page)
		require.NoError(t, err)
		require.LessOrEqual(t, nodes, resource.MaxValueNodes)
		require.LessOrEqual(t, fields, resource.MaxWireFields)
		for _, record := range page.Records {
			require.Len(t, record.Derived.Links, members)
		}
		if pages == 0 {
			// Every release has the same shape, so measure one without links.
			require.NotEmpty(t, page.Records)
			record := page.Records[0]
			derived := *record.Derived
			derived.Links = nil
			record.Derived = &derived
			_, recordNodes, _, err := resource.SourceRecordWireCost(record)
			require.NoError(t, err)
			require.Less(t, releases*recordNodes, resource.MaxValueNodes, "without member links the records must fit")
		}
		pages++
		total += len(page.Records)
		allNodes += nodes
		if page.NextCursor == nil {
			break
		}
		cursor = page.NextCursor
	}
	require.Greater(t, allNodes, resource.MaxValueNodes, "the releases must not fit one page")
	require.Greater(t, pages, 1)
	require.Equal(t, releases, total)
	require.EqualValues(t, releases, fake.secretGets.Load(), "a page listed again reads no release twice")
}

func TestHelmReleaseGetCarriesDerivedFacts(t *testing.T) {
	fixture := newHelmReleaseActionFixture(t)
	fixture.installed.Manifest = "---\n# Source: fixture/templates/config.yaml\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: settings\n"
	fixture.store(t, fixture.installed, "storage-uid")
	kinds := facts.NewKinds(1)
	kinds.Add("", "ConfigMap", "k8s:/configmaps", true)
	fixture.ancillary.kinds = func(connection string) *facts.Kinds {
		require.Equal(t, "owned-cluster", connection)
		return kinds
	}
	record, err := fixture.ancillary.Get(fixture.ctx, fixture.client, resource.GetRequest{
		Route: resource.AccessRoute{Connection: "owned-cluster"}, Reference: fixture.reference, Representation: helmRepresentation,
	})
	require.NoError(t, err)
	require.NotNil(t, record.Derived)
	require.NoError(t, resource.ValidateDerivedFacts(releaseDescriptor(), *record.Derived))
	require.Equal(t, "fixture", *record.Derived.Facts[facts.Chart].String)
	require.Len(t, record.Derived.Links, 1)
	require.Equal(t, resource.ResourceAddress{Provider: "kubernetes", Authority: "fixture-authority", Type: "k8s:/configmaps", ID: "settings",
		Scope: []resource.ScopeEntry{{Dimension: "namespace", Value: "selected"}}}, record.Derived.Links[0].Target.Address)
	_, hasProvenance := record.Body.Map["visualProvenance"]
	require.False(t, hasProvenance, "membership travels as derived facts, not in the release body")
}
