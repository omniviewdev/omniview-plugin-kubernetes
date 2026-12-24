package resource

import (
	"strconv"
	"testing"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	apidiscoveryv2 "k8s.io/api/apidiscovery/v2"
	rbacv1 "k8s.io/api/rbac/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	clienttesting "k8s.io/client-go/testing"
)

func rbacDiscoveredRequest(t *testing.T, request resourcev2.ActionRequest, size int, cursor string) resourcev2.ActionRequest {
	t.Helper()
	return rbacWindowRequest(t, request, map[string]any{"mode": "all", "pageSize": float64(size), "cursor": cursor})
}

func rbacWindowRequest(t *testing.T, request resourcev2.ActionRequest, options map[string]any) resourcev2.ActionRequest {
	t.Helper()
	input := map[string]any{"resourceVersion": request.Input.Map["resourceVersion"].String}
	for key, value := range options {
		input[key] = value
	}
	request.Input = editorTestValue(t, input)
	return request
}

func readRBACMatrix(t *testing.T, consumer rbacConsumer, request resourcev2.ActionRequest) rbacPermissionsV1 {
	t.Helper()
	result, err := consumer.provider.Action(consumer.ctx, request)
	require.NoError(t, err)
	return rbacConsumerResult(t, result)
}

func discoveryRowNames(rows []rbacPermissionRowV1) []string {
	names := make([]string, len(rows))
	for i, row := range rows {
		names[i] = row.Group + "/" + row.Resource
	}
	return names
}

func TestRBACPermissionsPagesDiscoveredTargetsInRoleScope(t *testing.T) {
	extra := []*metav1.APIResourceList{
		{GroupVersion: "v1", APIResources: []metav1.APIResource{
			{Name: "pods", Kind: "Pod", Namespaced: true, Verbs: metav1.Verbs{"get", "list"}},
			{Name: "pods/exec", Kind: "PodExecOptions", Namespaced: true, Verbs: metav1.Verbs{"create"}},
			{Name: "nodes", Kind: "Node", Verbs: metav1.Verbs{"get", "proxy"}},
		}},
		{GroupVersion: "apps/v1", APIResources: []metav1.APIResource{
			{Name: "deployments", Kind: "Deployment", Namespaced: true, Verbs: metav1.Verbs{"get", "patch", "bind"}},
		}},
		{GroupVersion: "apps/v2", APIResources: []metav1.APIResource{
			{Name: "deployments", Kind: "Deployment", Namespaced: true, Verbs: metav1.Verbs{"list"}},
			{Name: "deployments/scale", Group: "autoscaling", Kind: "Scale", Namespaced: true, Verbs: metav1.Verbs{"update", "review-scale"}},
		}},
	}
	role := &rbacv1.Role{
		ObjectMeta: metav1.ObjectMeta{Name: "viewer", Namespace: "shop", UID: "role-uid", ResourceVersion: "42"},
		Rules: []rbacv1.PolicyRule{
			{APIGroups: []string{"*"}, Resources: []string{"*"}, Verbs: []string{"get", "bind"}},
			{APIGroups: []string{""}, Resources: []string{"pods/exec"}, ResourceNames: []string{"blue"}, Verbs: []string{"create"}},
			{APIGroups: []string{"virtual.example"}, Resources: []string{"permissions"}, Verbs: []string{"patch", "z-extra"}},
		},
	}
	cluster := &rbacv1.ClusterRole{
		ObjectMeta: metav1.ObjectMeta{Name: "viewer", UID: "cluster-role-uid", ResourceVersion: "42"},
		Rules: []rbacv1.PolicyRule{
			{APIGroups: []string{"*"}, Resources: []string{"*"}, Verbs: []string{"*"}},
			{NonResourceURLs: []string{"/readyz"}, Verbs: []string{"get"}},
		},
	}
	empty := &rbacv1.Role{ObjectMeta: metav1.ObjectMeta{Name: "empty", Namespace: "shop", UID: "empty-role", ResourceVersion: "42"}}
	consumer := newRBACConsumerWithDiscovery(t, metav1.Verbs{"get"}, extra, role, cluster, empty)
	request := consumer.request(t, "roles", role.Name, role.Namespace)
	declared := readRBACMatrix(t, consumer, request)
	require.Equal(t, []string{"/pods/exec", "*/*", "virtual.example/permissions"}, discoveryRowNames(declared.Rows))
	require.Empty(t, declared.Rows[1].Operations)
	require.Empty(t, declared.Rows[2].Operations)
	require.Empty(t, declared.NextCursor)
	require.NotContains(t, declared.Columns, "review-scale", "Declared mode does not add discovery-only columns")

	first := readRBACMatrix(t, consumer, rbacDiscoveredRequest(t, request, 2, ""))
	require.Equal(t, []string{"/pods", "/pods/exec"}, discoveryRowNames(first.Rows), "namespaced Roles exclude discovered cluster-scoped endpoints")
	require.Equal(t, declared.CatalogRevision, first.CatalogRevision)
	require.Equal(t, []string{"get", "list", "watch", "create", "update", "patch", "delete", "deletecollection", "bind", "review-scale", "z-extra"}, first.Columns,
		"merge policy and advertised extras in order without duplicating shared verbs")
	require.NotContains(t, first.Columns, "proxy", "Role axes exclude operations advertised only at cluster scope")
	require.False(t, first.DiscoveryIncomplete)
	require.NotEmpty(t, first.NextCursor)
	require.Equal(t, rbacFullCells("get", "bind"), first.Rows[0].Cells)
	require.Equal(t, "served", first.Rows[0].Operations["get"])
	require.Equal(t, "not-served", first.Rows[0].Operations["create"])
	require.NotContains(t, first.Rows[0].Operations, "bind", "discovery cannot disprove an RBAC-only verb")
	require.Equal(t, map[string][]string{"get": nil, "bind": nil, "create": {"blue"}}, first.Rows[1].Cells)
	require.Equal(t, "not-served", first.Rows[1].Operations["get"], "an unadvertised operation still keeps its declared grant")
	require.Equal(t, "served", first.Rows[1].Operations["create"])

	second := readRBACMatrix(t, consumer, rbacDiscoveredRequest(t, request, 2, first.NextCursor))
	require.Equal(t, []string{"apps/deployments", "apps/deployments/scale"}, discoveryRowNames(second.Rows))
	require.Equal(t, first.Columns, second.Columns)
	require.Equal(t, first.CatalogRevision, second.CatalogRevision)
	require.Equal(t, "served", second.Rows[0].Operations["patch"])
	require.Equal(t, "served", second.Rows[0].Operations["list"], "operations are the union of served versions")
	require.Equal(t, "served", second.Rows[1].Operations["update"], "a nonpreferred version can be the only one serving a subresource")
	require.NotContains(t, second.Rows[1].Cells, "update")
	require.Equal(t, "served", second.Rows[1].Operations["review-scale"])
	require.NotContains(t, second.Rows[1].Cells, "review-scale", "a discovered operation is not a declared grant")
	require.NotEmpty(t, second.NextCursor)
	last := readRBACMatrix(t, consumer, rbacDiscoveredRequest(t, request, 2, second.NextCursor))
	require.Equal(t, []string{"rbac.authorization.k8s.io/rolebindings", "rbac.authorization.k8s.io/roles"}, discoveryRowNames(last.Rows))
	require.Empty(t, last.NextCursor)

	clusterRequest := consumer.request(t, "clusterroles", cluster.Name, "")
	consumer.kube.ClearActions()
	result, err := consumer.provider.Action(consumer.ctx, rbacDiscoveredRequest(t, clusterRequest, 2, first.NextCursor))
	require.Equal(t, "RESET_REQUIRED", resourcev2.ErrorCode(err), "a Role cursor must not select a ClusterRole page")
	require.Empty(t, result.Kind)
	require.Empty(t, consumer.kube.Actions())
	clusterFirst := readRBACMatrix(t, consumer, rbacDiscoveredRequest(t, clusterRequest, 2, ""))
	require.Equal(t, []string{"/nodes", "/pods"}, discoveryRowNames(clusterFirst.Rows))
	require.Contains(t, clusterFirst.Columns, "proxy")
	require.Contains(t, clusterFirst.Columns, "review-scale")
	require.Equal(t, "served", clusterFirst.Rows[0].Operations["proxy"])
	require.Contains(t, clusterFirst.Rows[0].Cells, "proxy")
	require.Nil(t, clusterFirst.Rows[0].Cells["proxy"], "an unrestricted wildcard grants a discovered custom operation")
	require.Equal(t, rbacFullCells(clusterFirst.Columns...), clusterFirst.Rows[0].Cells)
	require.NotEmpty(t, clusterFirst.NextCursor)
	clusterSecond := readRBACMatrix(t, consumer, rbacDiscoveredRequest(t, clusterRequest, 2, clusterFirst.NextCursor))
	require.Equal(t, clusterFirst.Columns, clusterSecond.Columns)
	require.Empty(t, clusterFirst.URLRows)
	require.Empty(t, clusterSecond.URLRows)
	require.Equal(t, 1, clusterSecond.URLCount)
	urls := readRBACMatrix(t, consumer, rbacWindowRequest(t, clusterRequest, map[string]any{"mode": "all", "domain": "urls"}))
	require.Equal(t, []rbacPermissionRowV1{{NonResourceURL: "/readyz", Cells: rbacFullCells("get")}}, urls.URLRows)
	require.NotEmpty(t, clusterSecond.NextCursor)
	clusterThird := readRBACMatrix(t, consumer, rbacDiscoveredRequest(t, clusterRequest, 2, clusterSecond.NextCursor))
	require.Equal(t, clusterFirst.Columns, clusterThird.Columns)
	require.Equal(t, "deployments/scale", clusterThird.Rows[0].Resource)
	require.Equal(t, "served", clusterThird.Rows[0].Operations["review-scale"])
	require.Contains(t, clusterThird.Rows[0].Cells, "review-scale")
	require.Nil(t, clusterThird.Rows[0].Cells["review-scale"])

	emptyMatrix := readRBACMatrix(t, consumer, rbacDiscoveredRequest(t, consumer.request(t, "roles", empty.Name, empty.Namespace), 1, ""))
	require.Contains(t, emptyMatrix.Columns, "get")
	require.Empty(t, emptyMatrix.Rows[0].Cells)
	require.Equal(t, "served", emptyMatrix.Rows[0].Operations["get"])
}

func TestRBACPermissionsIncludesAggregatedSubresourceWithoutResponseKind(t *testing.T) {
	document := nativeDiscoveryIndex{Items: []apidiscoveryv2.APIGroupDiscovery{{
		Versions: []apidiscoveryv2.APIVersionDiscovery{{
			Version: "v1", Freshness: apidiscoveryv2.DiscoveryFreshnessCurrent,
			Resources: []apidiscoveryv2.APIResourceDiscovery{{
				Resource: "pods", ResponseKind: &metav1.GroupVersionKind{Version: "v1", Kind: "Pod"},
				Scope: apidiscoveryv2.ScopeNamespace, Verbs: []string{"get"},
				Subresources: []apidiscoveryv2.APISubresourceDiscovery{
					{Subresource: "exec", Verbs: []string{"create"}},
					{Subresource: "scale", Verbs: []string{"get", "update"}},
				},
			}},
		}},
	}}}
	lists := make(map[schema.GroupVersion]*metav1.APIResourceList)
	document.aggregatedGroups(lists, make(map[schema.GroupVersion]error))
	role := &rbacv1.Role{
		ObjectMeta: metav1.ObjectMeta{Name: "exec-viewer", Namespace: "shop", UID: "exec-uid", ResourceVersion: "42"},
		Rules:      []rbacv1.PolicyRule{{APIGroups: []string{""}, Resources: []string{"pods/exec"}, Verbs: []string{"create"}, ResourceNames: []string{"blue"}}},
	}
	consumer := newRBACConsumerWithDiscovery(t, metav1.Verbs{"get"}, []*metav1.APIResourceList{lists[schema.GroupVersion{Version: "v1"}]}, role)
	request := rbacDiscoveredRequest(t, consumer.request(t, "roles", role.Name, role.Namespace), 3, "")
	matrix := readRBACMatrix(t, consumer, request)
	require.Equal(t, []string{"/pods", "/pods/exec", "/pods/scale"}, discoveryRowNames(matrix.Rows))
	require.Equal(t, "served", matrix.Rows[1].Operations["create"])
	require.Equal(t, []string{"blue"}, matrix.Rows[1].Cells["create"])
	require.Equal(t, "served", matrix.Rows[2].Operations["get"])
	require.Equal(t, "served", matrix.Rows[2].Operations["update"])
	actions, err := consumer.provider.GetActions(consumer.ctx, consumer.route, "k8s:/pods")
	require.NoError(t, err)
	for _, action := range actions {
		require.NotContains(t, []string{scaleReplicasAction, editorScaleRead, editorScaleUpdate}, action.ID, "the permission inventory must not enable scale actions")
	}
}

func TestRBACPermissionsRejectsOversizedDiscoveredAxisOnlyInItsScope(t *testing.T) {
	// Exceed the axis limit by one after merging the default columns.
	// The advertised get already belongs to those defaults.
	const customVerbs = rbacPermissionsMaxVerbs - len(rbacResourceVerbs) + 1
	verbs := make(metav1.Verbs, 1+customVerbs)
	verbs[0] = "get"
	for i := range verbs[1:] {
		verbs[i+1] = "custom-" + strconv.FormatInt(int64(i), 36)
	}
	extra := []*metav1.APIResourceList{{GroupVersion: "v1", APIResources: []metav1.APIResource{
		{Name: "nodes", Kind: "Node", Verbs: verbs},
		{Name: "pods", Kind: "Pod", Namespaced: true, Verbs: metav1.Verbs{"get"}},
	}}}
	cluster := &rbacv1.ClusterRole{ObjectMeta: metav1.ObjectMeta{Name: "wide-view", UID: "cluster-wide-uid", ResourceVersion: "42"}}
	role := &rbacv1.Role{ObjectMeta: metav1.ObjectMeta{Name: "narrow-view", Namespace: "shop", UID: "role-narrow-uid", ResourceVersion: "42"}}
	consumer := newRBACConsumerWithDiscovery(t, metav1.Verbs{"get"}, extra, cluster, role)
	wide := rbacDiscoveredRequest(t, consumer.request(t, "clusterroles", cluster.Name, ""), 1, "")
	value, err := consumer.provider.Action(consumer.ctx, wide)
	require.Equal(t, "RESOURCE_LIMIT", resourcev2.ErrorCode(err))
	require.Empty(t, value.Kind, "no partial or truncated axis")
	group := rbacv1.SchemeGroupVersion.Group
	scoped := readRBACMatrix(t, consumer, rbacWindowRequest(t, wide, map[string]any{"mode": "all", "group": group, "pageSize": 1}))
	require.Equal(t, []string{"get", "list", "watch", "create", "update", "patch", "delete", "deletecollection"}, scoped.Columns)
	require.Equal(t, []string{group + "/clusterroles"}, discoveryRowNames(scoped.Rows))

	narrow := rbacDiscoveredRequest(t, consumer.request(t, "roles", role.Name, role.Namespace), 1, "")
	matrix := readRBACMatrix(t, consumer, narrow)
	require.Equal(t, []string{"get", "list", "watch", "create", "update", "patch", "delete", "deletecollection"}, matrix.Columns)
	require.Equal(t, []string{"/pods"}, discoveryRowNames(matrix.Rows))
}

func TestRBACPermissionsRefreshFencesPagesAndRetainsPartialUncertainty(t *testing.T) {
	fixture, client := newRefreshHTTPFixture(t)
	fixture.serveGroupVersion(t, rbacv1.SchemeGroupVersion.Group, "v1", "roles")
	setNonpreferredSubresource := func(verb string) {
		fixture.mu.Lock()
		defer fixture.mu.Unlock()
		fixture.documents["/apis/refresh.example/v2"] = mustJSON(t, metav1.APIResourceList{
			GroupVersion: "refresh.example/v2", APIResources: []metav1.APIResource{
				{Name: "widgets", Kind: "Widget", Namespaced: true, Verbs: metav1.Verbs{"get", "list"}},
				{Name: "widgets/scale", Group: "autoscaling", Kind: "Scale", Namespaced: true, Verbs: metav1.Verbs{verb}},
			},
		})
	}
	setNonpreferredSubresource("update")
	role := &rbacv1.Role{
		ObjectMeta: metav1.ObjectMeta{Name: "viewer", Namespace: "shop", UID: "role-refresh", ResourceVersion: "42"},
		Rules:      []rbacv1.PolicyRule{{APIGroups: []string{"*"}, Resources: []string{"*"}, Verbs: []string{"patch"}}},
	}
	kube := fake.NewSimpleClientset(role, envKubeSystem("http-cluster-uid"))
	client.KubeClient = kube
	scheme := runtime.NewScheme()
	require.NoError(t, rbacv1.AddToScheme(scheme))
	client.DynamicClient = dynamicfake.NewSimpleDynamicClientWithCustomListKinds(scheme, map[schema.GroupVersionResource]string{nativeAPIServiceResource: "APIServiceList"}, role)
	provider := refreshTestProvider()
	ctx, connection := refreshTestContext("rbac-refresh")
	require.NoError(t, provider.startNativeConnection(ctx, connection, client))
	t.Cleanup(func() { provider.retireNativeCatalog(connection.ID, client) })
	consumer := connectRBACConsumer(t, ctx, provider, connection, client, kube)
	request := consumer.request(t, "roles", role.Name, role.Namespace)
	before := fixture.count("")
	first := readRBACMatrix(t, consumer, rbacDiscoveredRequest(t, request, 1, ""))
	require.NotEmpty(t, first.NextCursor)
	require.Equal(t, before, fixture.count(""), "ordinary matrix reads do not fetch or refresh discovery")

	setNonpreferredSubresource("patch")
	expireRefresh(provider, connection.ID)
	require.NoError(t, provider.refreshNativeCatalog(ctx, connection.ID, client))
	before = fixture.count("")
	kube.ClearActions()
	result, err := provider.Action(consumer.ctx, rbacDiscoveredRequest(t, request, 1, first.NextCursor))
	require.Equal(t, "RESET_REQUIRED", resourcev2.ErrorCode(err), "a change outside the preferred resource catalog still expires the cursor")
	require.Empty(t, result.Kind)
	require.Empty(t, kube.Actions())
	fresh := readRBACMatrix(t, consumer, rbacDiscoveredRequest(t, request, 128, ""))
	require.NotEqual(t, first.CatalogRevision, fresh.CatalogRevision)
	require.False(t, fresh.DiscoveryIncomplete)
	require.Equal(t, "widgets/scale", fresh.Rows[len(fresh.Rows)-1].Resource)
	require.Equal(t, "served", fresh.Rows[len(fresh.Rows)-1].Operations["patch"])
	require.Equal(t, before, fixture.count(""))

	fixture.setDown("/apis/refresh.example/v2", true)
	expireRefresh(provider, connection.ID)
	require.NoError(t, provider.refreshNativeCatalog(ctx, connection.ID, client))
	_, err = provider.Action(consumer.ctx, rbacDiscoveredRequest(t, request, 128, ""))
	require.Equal(t, "RESET_REQUIRED", resourcev2.ErrorCode(err), "the catalog now names the group as unread, so it is another catalog")
	catalog, err := provider.Catalog(ctx, resourcev2.CatalogRequest{Route: consumer.route})
	require.NoError(t, err)
	consumer.ctx = resourcev2.WithCatalogRevisionForRoute(ctx, "kubernetes", consumer.route, catalog.Revision)
	before = fixture.count("")
	partial := readRBACMatrix(t, consumer, rbacDiscoveredRequest(t, request, 128, ""))
	require.True(t, partial.DiscoveryIncomplete)
	require.NotEqual(t, fresh.CatalogRevision, partial.CatalogRevision)
	require.Equal(t, discoveryRowNames(fresh.Rows), discoveryRowNames(partial.Rows), "stale previously discovered targets retain their place")
	widgets, scale := partial.Rows[len(partial.Rows)-2], partial.Rows[len(partial.Rows)-1]
	require.Equal(t, "served", widgets.Operations["get"], "fresh version observations remain useful")
	require.NotContains(t, widgets.Operations, "create", "an unread version cannot supply negative evidence")
	require.Empty(t, scale.Operations, "retained stale verbs are not fresh observations")
	require.Equal(t, rbacFullCells("patch"), scale.Cells, "a partial catalog says nothing about declared grants")
	require.Equal(t, before, fixture.count(""))
}

func TestRBACPermissionsRejectsInventoryChangeDuringRead(t *testing.T) {
	role := &rbacv1.Role{ObjectMeta: metav1.ObjectMeta{Name: "viewer", Namespace: "shop", UID: "ordered-role", ResourceVersion: "42"}}
	consumer := newRBACConsumer(t, metav1.Verbs{"get"}, role)
	request := rbacDiscoveredRequest(t, consumer.request(t, "roles", role.Name, role.Namespace), 1, "")
	updated, err := buildRBACTargetCatalog(consumer.ctx, nativeDiscovery{lists: []*metav1.APIResourceList{
		{GroupVersion: "v1", APIResources: []metav1.APIResource{{Name: "pods", Kind: "Pod", Namespaced: true, Verbs: metav1.Verbs{"get"}}}},
	}}, nil, nil)
	require.NoError(t, err)
	consumer.kube.PrependReactor("get", "roles", func(clienttesting.Action) (bool, runtime.Object, error) {
		provider := consumer.provider
		provider.mu.Lock()
		next := *provider.catalogs[consumer.route.Connection]
		next.rbacTargets = updated
		provider.catalogs[consumer.route.Connection] = &next
		provider.mu.Unlock()
		return true, role, nil
	})
	result, err := consumer.provider.Action(consumer.ctx, request)
	require.Equal(t, "RESET_REQUIRED", resourcev2.ErrorCode(err))
	require.Empty(t, result.Kind, "no page from the replaced discovery snapshot may escape")
}
