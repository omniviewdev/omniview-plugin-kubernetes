package helm

import (
	"fmt"
	"strings"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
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
	for i := range membershipManifestObjects + 1 {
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

func releaseDerived(rel *release.Release, ref resource.ResourceReference, kinds *facts.Kinds) *resource.DerivedFacts {
	var objects []manifests.Entry
	if _, cut := manifests.NewDocuments().Each(rel.Manifest, func(e manifests.Entry) { objects = append(objects, e) }); cut {
		objects = nil
	}
	return keepFacts(rel, objects).Derive(ref, kinds)
}
