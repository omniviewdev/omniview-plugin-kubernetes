package resource

import (
	"slices"
	"testing"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	"github.com/stretchr/testify/require"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// followedSummary assembles the catalog of a connection that serves the given resources of the core and apps groups, and returns the summary action that its Namespace type offers.
func followedSummary(t *testing.T, core []metav1.APIResource, apps ...metav1.APIResource) sdkaction.Descriptor {
	t.Helper()
	return namespaceAction(t, namespaceSummaryAction, core, apps...)
}

// namespaceAction assembles the catalog of a connection that serves the given resources, and returns the action of that id that its Namespace type offers.
func namespaceAction(t *testing.T, id string, core []metav1.APIResource, apps ...metav1.APIResource) sdkaction.Descriptor {
	t.Helper()
	lists := []*metav1.APIResourceList{{GroupVersion: "v1", APIResources: core}}
	if len(apps) != 0 {
		lists = append(lists, &metav1.APIResourceList{GroupVersion: "apps/v1", APIResources: apps})
	}
	snapshot, err := assembleActionBaselineCatalog(t.Context(), newActionBaselineProvider(t), nativeDiscovery{lists: lists}, nil)
	require.NoError(t, err)
	namespaces, ok := snapshot.bindings[namespaceType]
	require.True(t, ok, "the connection serves Namespaces")
	index := slices.IndexFunc(namespaces.Actions, func(descriptor sdkaction.Descriptor) bool { return descriptor.ID == id })
	require.GreaterOrEqual(t, index, 0, "a Namespace offers %s", id)
	return namespaces.Actions[index]
}

// What a Namespace's quotas and limit ranges say is a read that nothing follows: a change of the kinds the summary follows does not read it again, and a person's Refresh does.
func TestNamespaceLimitsFollowNothing(t *testing.T) {
	limits := namespaceAction(t, namespaceLimitsAction, []metav1.APIResource{resourceOf("namespaces", "Namespace", false), resourceOf("pods", "Pod", true)})
	require.Nil(t, limits.Follows)
	require.Zero(t, limits.MinIntervalMs)
	require.Equal(t, sdkaction.EffectRead, limits.Effect)
	require.Equal(t, sdkaction.ScopeInstance, limits.Scope)
	require.Nil(t, limits.Confirmation)
	require.NoError(t, sdkaction.Validate(limits))
}

func resourceOf(name, kind string, namespaced bool) metav1.APIResource {
	return metav1.APIResource{Name: name, Kind: kind, Namespaced: namespaced, Verbs: metav1.Verbs{"get", "list", "watch"}}
}

// The summary follows the namespaced kinds it counts that the connection serves, in the order it counts them, and no kind that the connection does not have: a host refuses to open a binding
// whose action follows a type that the connection does not serve, and a cluster with no autoscaling API is no reason for the summary of its Namespaces to fail.
func TestNamespaceSummaryFollowsTheCountedKindsTheConnectionServesInItsNamespace(t *testing.T) {
	summary := followedSummary(t,
		[]metav1.APIResource{
			resourceOf("namespaces", "Namespace", false),
			resourceOf("secrets", "Secret", true),
			resourceOf("pods", "Pod", true),
			resourceOf("configmaps", "ConfigMap", true),
			resourceOf("nodes", "Node", false),
			resourceOf("events", "Event", true),
		},
		resourceOf("deployments", "Deployment", true),
	)
	require.NotNil(t, summary.Follows)
	require.Equal(t, []string{"k8s:/pods", "k8s:apps/deployments", "k8s:/configmaps", "k8s:/secrets"}, summary.Follows.Types, "the counted kinds this connection serves, in the order the summary counts them: not Nodes, which no namespace holds, and not Events, which it does not count")
	require.Equal(t, sdkaction.FollowNamed, summary.Follows.Where)
	require.Equal(t, "namespace", summary.Follows.Dimension)
	require.False(t, summary.Follows.Self, "the answer does not say what the Namespace's own record says")
	require.EqualValues(t, 2000, summary.MinIntervalMs)
	require.NoError(t, sdkaction.Validate(summary))
}

func TestNamespaceSummaryFollowsAtMostWhatADeclarationMayNameWhenEveryKindIsServed(t *testing.T) {
	core := []metav1.APIResource{resourceOf("namespaces", "Namespace", false)}
	for _, counted := range namespaceCounted {
		if counted.Resource.Group == "" {
			core = append(core, resourceOf(counted.Resource.Resource, counted.Kind, true))
		}
	}
	var apps []metav1.APIResource
	lists := []*metav1.APIResourceList{{GroupVersion: "v1", APIResources: core}}
	for _, counted := range namespaceCounted {
		if counted.Resource.Group != "" {
			apps = append(apps, resourceOf(counted.Resource.Resource, counted.Kind, true))
			lists = append(lists, &metav1.APIResourceList{GroupVersion: counted.Resource.Group + "/" + counted.Resource.Version, APIResources: apps[len(apps)-1:]})
		}
	}
	snapshot, err := assembleActionBaselineCatalog(t.Context(), newActionBaselineProvider(t), nativeDiscovery{lists: lists}, nil)
	require.NoError(t, err)
	namespaces := snapshot.bindings[namespaceType]
	index := slices.IndexFunc(namespaces.Actions, func(descriptor sdkaction.Descriptor) bool { return descriptor.ID == namespaceSummaryAction })
	require.GreaterOrEqual(t, index, 0)
	summary := namespaces.Actions[index]
	require.NotNil(t, summary.Follows)
	require.Len(t, summary.Follows.Types, len(namespaceCounted))
	require.LessOrEqual(t, len(summary.Follows.Types), sdkaction.MaxFollowTypes)
	require.NoError(t, sdkaction.Validate(summary))
}

func TestNamespaceSummaryOfAConnectionThatServesNoCountedKindFollowsNothing(t *testing.T) {
	summary := followedSummary(t, []metav1.APIResource{resourceOf("namespaces", "Namespace", false), resourceOf("nodes", "Node", false)})
	require.Nil(t, summary.Follows, "a declaration that names nothing to follow is refused by the SDK")
	require.Zero(t, summary.MinIntervalMs, "an interval means nothing without a follow")
	require.NoError(t, sdkaction.Validate(summary))
}

// workloadRBACActionOf assembles the catalog of a connection that serves the given core and RBAC resources, and returns the workload permissions action that the type offers.
func workloadRBACActionOf(t *testing.T, typ string, core []metav1.APIResource, rbac ...metav1.APIResource) sdkaction.Descriptor {
	t.Helper()
	lists := []*metav1.APIResourceList{{GroupVersion: "v1", APIResources: core}}
	if len(rbac) != 0 {
		lists = append(lists, &metav1.APIResourceList{GroupVersion: "rbac.authorization.k8s.io/v1", APIResources: rbac})
	}
	snapshot, err := assembleActionBaselineCatalog(t.Context(), newActionBaselineProvider(t), nativeDiscovery{lists: lists}, nil)
	require.NoError(t, err)
	binding, ok := snapshot.bindings[typ]
	require.True(t, ok, "the connection serves %s", typ)
	index := slices.IndexFunc(binding.Actions, func(descriptor sdkaction.Descriptor) bool { return descriptor.ID == workloadRBACAction })
	require.GreaterOrEqual(t, index, 0, "%s offers %s", typ, workloadRBACAction)
	return binding.Actions[index]
}

// The review of a workload's or an account's permissions follows the four kinds of RBAC object everywhere, so that a host reads it again when a Role, a ClusterRole or one of their bindings is
// added, changed or removed, and never on a timer. It is declared for the kinds the connection serves: a host refuses to open a binding whose action follows a type the connection does not have.
func TestWorkloadRBACFollowsTheRBACKindsTheConnectionServes(t *testing.T) {
	core := []metav1.APIResource{resourceOf("pods", "Pod", true), resourceOf("serviceaccounts", "ServiceAccount", true)}
	all := []metav1.APIResource{
		resourceOf("clusterrolebindings", "ClusterRoleBinding", false),
		resourceOf("roles", "Role", true),
		resourceOf("clusterroles", "ClusterRole", false),
		resourceOf("rolebindings", "RoleBinding", true),
	}
	for _, typ := range []string{"k8s:/pods", "k8s:/serviceaccounts"} {
		review := workloadRBACActionOf(t, typ, core, all...)
		require.NotNil(t, review.Follows, typ)
		require.Equal(t, []string{
			"k8s:rbac.authorization.k8s.io/roles", "k8s:rbac.authorization.k8s.io/rolebindings",
			"k8s:rbac.authorization.k8s.io/clusterroles", "k8s:rbac.authorization.k8s.io/clusterrolebindings",
		}, review.Follows.Types, "%s: the four kinds, in a fixed order", typ)
		require.Equal(t, sdkaction.FollowEverywhere, review.Follows.Where, typ)
		require.False(t, review.Follows.Self, "%s: the review is bound to the version of the object, so a new version is a new read, not a followed one", typ)
		require.EqualValues(t, 1000, review.MinIntervalMs, typ)
		require.Equal(t, sdkaction.EffectRead, review.Effect)
		require.NoError(t, sdkaction.Validate(review))
	}
}

func TestWorkloadRBACFollowsOnlyTheRBACKindsTheConnectionHas(t *testing.T) {
	core := []metav1.APIResource{resourceOf("pods", "Pod", true)}
	review := workloadRBACActionOf(t, "k8s:/pods", core, resourceOf("roles", "Role", true), resourceOf("rolebindings", "RoleBinding", true))
	require.NotNil(t, review.Follows)
	require.Equal(t, []string{"k8s:rbac.authorization.k8s.io/roles", "k8s:rbac.authorization.k8s.io/rolebindings"}, review.Follows.Types)
	require.NoError(t, sdkaction.Validate(review))

	bare := workloadRBACActionOf(t, "k8s:/pods", core)
	require.Nil(t, bare.Follows, "a declaration that names nothing to follow is refused by the SDK")
	require.Zero(t, bare.MinIntervalMs, "an interval means nothing without a follow")
	require.NoError(t, sdkaction.Validate(bare))
}

// The viewer's action follows the object it is declared for, and its interval is the SDK's default.
func TestDataInspectFollowsTheObjectItDescribes(t *testing.T) {
	descriptor := dataInspectDescriptor()
	require.NotNil(t, descriptor.Follows)
	require.True(t, descriptor.Follows.Self)
	require.Empty(t, descriptor.Follows.Types)
	require.Zero(t, descriptor.MinIntervalMs)
	require.NoError(t, sdkaction.Validate(descriptor))
}
