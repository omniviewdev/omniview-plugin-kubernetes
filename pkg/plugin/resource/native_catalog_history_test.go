package resource

import (
	"context"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/helm"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/discovery/fake"
	clienttesting "k8s.io/client-go/testing"
)

// What a host that keeps history reads in the catalog, through the SDK's own
// resolvers: Secrets, ConfigMaps and Helm repositories keep nothing but who uses
// them and when, a Pod keeps its phase and its last restart count, a workload its
// replicas, and every other kind declares nothing and is recorded as the SDK
// defaults say.
func TestNativeCatalogDeclaresWhatHistoryMayKeep(t *testing.T) {
	types := declaredCatalogTypes(t)

	for _, token := range []string{"k8s:/secrets", "k8s:/configmaps", helm.RepositoryType} {
		sensitive := types[token]
		require.NotNil(t, sensitive.History, token)
		require.True(t, sensitive.History.Sensitive, token)
		for _, fact := range sensitive.Facts {
			require.Equal(t, resourcev2.FactTrackNone, sensitive.FactTracking(fact.Name), "%s records nothing of %s", token, fact.Name)
		}
		require.Equal(t, resourcev2.LabelDrop, sensitive.History.LabelDisposition("app", "web"), token)
	}
	for _, token := range []string{
		"k8s:/pods", "k8s:/serviceaccounts", "k8s:/nodes", "k8s:apps/deployments", "k8s:apps/replicasets",
		"k8s:authentication.k8s.io/tokenreviews", "k8s:external-secrets.io/secrets", helm.ReleaseType, helm.ChartType,
	} {
		other, ok := types[token]
		require.True(t, ok, token)
		require.Nil(t, other.History, "%s declares nothing, so it is recorded as the defaults say", token)
		require.Equal(t, resourcev2.LabelRecord, other.History.LabelDisposition("app", "web"), token)
	}

	for token, want := range map[string]map[string]resourcev2.FactTrack{
		"k8s:/pods": {
			"phase": resourcev2.FactTrackChanges, "restarts": resourcev2.FactTrackLatest, "images": resourcev2.FactTrackChanges,
			"createdAt":    resourcev2.FactTrackLatest,
			"primaryImage": resourcev2.FactTrackLatest, "image": resourcev2.FactTrackLatest, "group": resourcev2.FactTrackNone, "kind": resourcev2.FactTrackNone,
		},
		"k8s:apps/deployments": {"desiredReplicas": resourcev2.FactTrackChanges, "readyReplicas": resourcev2.FactTrackChanges, "images": resourcev2.FactTrackChanges},
		"k8s:/nodes":           {"ready": resourcev2.FactTrackChanges},
		helm.ReleaseType: {
			"chart": resourcev2.FactTrackChanges, "chartVersion": resourcev2.FactTrackChanges,
			"chartIcon": resourcev2.FactTrackNone, "chartSources": resourcev2.FactTrackNone, "chartRepository": resourcev2.FactTrackNone,
		},
	} {
		for fact, track := range want {
			require.Equal(t, track, types[token].FactTracking(fact), "%s fact %s", token, fact)
		}
	}
}

// What AI agents may read in the catalog, apart from what history keeps: a ConfigMap, though history records nothing of it;
// never a Secret; and not a Helm release, whose body holds the values and the rendered manifest, Secrets included, though
// history records its chart. Every other kind says nothing, so a host follows what history says of it.
func TestNativeCatalogDeclaresWhatAgentsMayRead(t *testing.T) {
	types := declaredCatalogTypes(t)
	for token, want := range map[string]struct {
		declared resourcev2.AgentValues
		hidden   bool
	}{
		"k8s:/configmaps":                 {resourcev2.AgentValuesReadable, false},
		"k8s:/secrets":                    {resourcev2.AgentValuesHidden, true},
		helm.ReleaseType:                  {resourcev2.AgentValuesHidden, true},
		helm.RepositoryType:               {resourcev2.AgentValuesUnset, true},
		helm.ChartType:                    {resourcev2.AgentValuesUnset, false},
		"k8s:/pods":                       {resourcev2.AgentValuesUnset, false},
		"k8s:external-secrets.io/secrets": {resourcev2.AgentValuesUnset, false},
	} {
		declared, ok := types[token]
		require.True(t, ok, token)
		require.Equal(t, want.declared, declared.AgentValues, token)
		require.Equal(t, want.hidden, declared.HiddenFromAgents(), token)
	}
}

// declaredCatalogTypes is the types of a catalog of a few native kinds and the Helm types, by their token.
func declaredCatalogTypes(t *testing.T) map[string]resourcev2.ResourceType {
	t.Helper()
	verbs := metav1.Verbs{"get", "list", "watch"}
	discovery := &fake.FakeDiscovery{Fake: &clienttesting.Fake{Resources: []*metav1.APIResourceList{
		{GroupVersion: "v1", APIResources: []metav1.APIResource{
			{Name: "pods", Kind: "Pod", Namespaced: true, Verbs: verbs},
			{Name: "secrets", Kind: "Secret", Namespaced: true, Verbs: verbs},
			{Name: "configmaps", Kind: "ConfigMap", Namespaced: true, Verbs: verbs},
			{Name: "serviceaccounts", Kind: "ServiceAccount", Namespaced: true, Verbs: verbs},
			{Name: "nodes", Kind: "Node", Verbs: verbs},
		}},
		{GroupVersion: "apps/v1", APIResources: []metav1.APIResource{
			{Name: "deployments", Kind: "Deployment", Namespaced: true, Verbs: verbs},
			{Name: "replicasets", Kind: "ReplicaSet", Namespaced: true, Verbs: verbs},
		}},
		{GroupVersion: "authentication.k8s.io/v1", APIResources: []metav1.APIResource{
			{Name: "tokenreviews", Kind: "TokenReview", Verbs: metav1.Verbs{"create"}},
		}},
		// A kind of another group that is called secrets is another kind.
		{GroupVersion: "external-secrets.io/v1", APIResources: []metav1.APIResource{
			{Name: "secrets", Kind: "ExternalSecret", Namespaced: true, Verbs: verbs},
		}},
	}}}
	bindings, _, err := discoverNativeTypes(context.Background(), discovery)
	require.NoError(t, err)
	provider := &kubernetesProvider{logger: zap.NewNop().Sugar(), helmTypes: helm.HelmResourceTypes()}
	provider.helmAncillary = helm.NewHelmAncillary(provider.logger, provider.nativeKinds)
	scope := resourcev2.QueryScope{{Dimension: "namespace", Match: resourcev2.ScopeAny}}
	snapshot, err := provider.assembleNativeCatalog(context.Background(), "route", bindings, nil, scope)
	require.NoError(t, err, "the catalog with its history declarations is not admitted")
	types := make(map[string]resourcev2.ResourceType, len(snapshot.catalog.Types))
	for _, resourceType := range snapshot.catalog.Types {
		types[resourceType.Type] = resourceType
	}
	return types
}
