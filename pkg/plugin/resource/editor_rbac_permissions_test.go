package resource

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	k8stypes "k8s.io/apimachinery/pkg/types"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	clienttesting "k8s.io/client-go/testing"
)

const rbacPermissionsID = "kubernetes.rbac-permissions.v1"

type rbacConsumer struct {
	provider *kubernetesProvider
	kube     *fake.Clientset
	ctx      context.Context
	route    resourcev2.AccessRoute
}

func newRBACConsumer(t *testing.T, roleVerbs metav1.Verbs, objects ...runtime.Object) rbacConsumer {
	t.Helper()
	return newRBACConsumerWithDiscovery(t, roleVerbs, nil, objects...)
}

func newRBACConsumerWithDiscovery(t testing.TB, roleVerbs metav1.Verbs, extra []*metav1.APIResourceList, objects ...runtime.Object) rbacConsumer {
	t.Helper()
	return newRBACConsumerWithTargets(t, roleVerbs, extra, nil, objects...)
}

func newRBACConsumerWithTargets(t testing.TB, roleVerbs metav1.Verbs, extra, targetsOnly []*metav1.APIResourceList, objects ...runtime.Object) rbacConsumer {
	t.Helper()
	ctx := t.Context()
	scheme := runtime.NewScheme()
	require.NoError(t, rbacv1.AddToScheme(scheme))
	kube := fake.NewSimpleClientset(objects...)
	client := &clients.ClientSet{KubeClient: kube, DynamicClient: dynamicfake.NewSimpleDynamicClient(scheme, objects...)}
	discovery := nativeDiscovery{lists: append([]*metav1.APIResourceList{{
		GroupVersion: rbacv1.SchemeGroupVersion.String(),
		APIResources: []metav1.APIResource{
			{Name: "roles", Kind: "Role", Namespaced: true, Verbs: roleVerbs},
			{Name: "clusterroles", Kind: "ClusterRole", Verbs: metav1.Verbs{"get"}},
			{Name: "rolebindings", Kind: "RoleBinding", Namespaced: true, Verbs: metav1.Verbs{"get", "list"}},
		},
	}}, extra...)}
	bindings, err := buildNativeTypes(ctx, discovery)
	require.NoError(t, err)
	connection := types.Connection{ID: "rbac-fixture", Name: "RBAC fixture"}
	provider := &kubernetesProvider{logger: zap.NewNop().Sugar()}
	snapshot, err := provider.assembleNativeCatalog(ctx, connection.ID, bindings, nil, nativeTestAny())
	require.NoError(t, err)
	// Include permission-only targets without registering each as an SDK type.
	discovery.lists = append(discovery.lists, targetsOnly...)
	snapshot.rbacTargets, err = buildRBACTargetCatalog(ctx, discovery, nil, nil)
	require.NoError(t, err)
	provider.catalogs = map[string]*nativeCatalogSnapshot{connection.ID: snapshot}
	return connectRBACConsumer(t, ctx, provider, connection, client, kube)
}

func connectNativeActionTestProvider(t testing.TB, ctx context.Context, provider *kubernetesProvider, connection types.Connection, client *clients.ClientSet) {
	t.Helper()
	var ofPlugin *resourcev2.PluginActionRegistration
	if provider.helmCharts != nil {
		ofPlugin = provider.helmPluginActions()
	}
	controller, err := resourcev2.NewController(resourcev2.Config[clients.ClientSet]{
		Catalog:             provider.catalog,
		ResolveRegistration: provider.registration,
		ConnectionActions:   &editorConnectionActions,
		PluginActions:       ofPlugin,
		ErrorClassifier:     &kubeErrorClassifier{},
		Lifecycle: &resourcev2.Lifecycle[clients.ClientSet]{
			LoadConnections: func(context.Context) ([]types.Connection, error) { return []types.Connection{connection}, nil },
			CreateClient:    func(context.Context, types.Connection) (*clients.ClientSet, error) { return client, nil },
			DestroyClient:   (&kubeConnectionProvider{logger: provider.logger}).DestroyClient,
		},
	})
	require.NoError(t, err)
	provider.Controller = controller
	t.Cleanup(func() { require.NoError(t, controller.Close()) })
	_, err = controller.LoadConnections(ctx)
	require.NoError(t, err)
	_, err = controller.StartConnection(ctx, connection.ID)
	require.NoError(t, err)
}

func connectRBACConsumer(t testing.TB, ctx context.Context, provider *kubernetesProvider, connection types.Connection, client *clients.ClientSet, kube *fake.Clientset) rbacConsumer {
	t.Helper()
	connectNativeActionTestProvider(t, ctx, provider, connection, client)
	route := resourcev2.AccessRoute{Connection: connection.ID}
	catalog, err := provider.Catalog(ctx, resourcev2.CatalogRequest{Route: route})
	require.NoError(t, err)
	return rbacConsumer{provider, kube, resourcev2.WithCatalogRevisionForRoute(ctx, "kubernetes", route, catalog.Revision), route}
}

// Use the discovered descriptor, reference and version a consumer gets from the provider.
func (c rbacConsumer) request(t testing.TB, resource, name, namespace string) resourcev2.ActionRequest {
	t.Helper()
	token := "k8s:rbac.authorization.k8s.io/" + resource
	descriptors, err := c.provider.GetActions(c.ctx, c.route, token)
	require.NoError(t, err)
	index := slices.IndexFunc(descriptors, func(d sdkaction.Descriptor) bool { return d.ID == rbacPermissionsID })
	require.NotEqual(t, -1, index, "declared permissions must be available for %s", token)
	descriptor := &descriptors[index]
	require.Equal(t, sdkaction.ScopeInstance, descriptor.Scope)
	require.False(t, descriptor.Streaming)
	require.Equal(t, sdkaction.EffectRead, descriptor.Effect)
	require.NotNil(t, descriptor.ParamsSchema)
	require.Equal(t, []string{"resourceVersion"}, descriptor.ParamsSchema.Required)
	require.NotNil(t, descriptor.OutputSchema)
	require.ElementsMatch(t, []string{"resourceVersion", "columns", "rows", "urlColumns", "urlRows", "catalogRevision", "discoveryIncomplete", "nextCursor", "groups", "urlCount"}, descriptor.OutputSchema.Required)

	address := resourcev2.ResourceAddress{Provider: "kubernetes", Authority: "rbac-fixture-authority", Type: token, ID: name}
	if namespace != "" {
		address.Scope = []resourcev2.ScopeEntry{{Dimension: "namespace", Value: namespace}}
	}
	record, err := c.provider.Get(c.ctx, resourcev2.GetRequest{
		Route: c.route, Reference: resourcev2.ResourceReference{Address: address},
		Representation: nativeRepresentationVersion + "/" + rbacv1.SchemeGroupVersion.String(),
	})
	require.NoError(t, err)
	require.NotNil(t, record.SourceRevision)
	return resourcev2.ActionRequest{
		Route: c.route, Reference: record.Reference, Action: rbacPermissionsID, ExpectedDescriptor: descriptor,
		Input: editorTestValue(t, map[string]any{"resourceVersion": *record.SourceRevision}),
	}
}

func rbacConsumerResult(t *testing.T, value resourcev2.Value) rbacPermissionsV1 {
	t.Helper()
	wire, err := resourcev2.ToProtoValue(value)
	require.NoError(t, err)
	value, err = resourcev2.FromProtoValue(wire)
	require.NoError(t, err)
	require.Equal(t, "string", value.Map["catalogRevision"].Kind)
	require.NotEmpty(t, value.Map["catalogRevision"].String)
	require.Equal(t, "bool", value.Map["discoveryIncomplete"].Kind)
	require.Equal(t, "string", value.Map["nextCursor"].Kind)
	require.Equal(t, "list", value.Map["groups"].Kind)
	require.Equal(t, "int64", value.Map["urlCount"].Kind)
	for _, domain := range []string{"rows", "urlRows"} {
		require.Equal(t, "list", value.Map[domain].Kind)
		for _, row := range value.Map[domain].List {
			for _, property := range []string{"id", "group", "resource", "nonResourceURL", "cells", "operations"} {
				require.Contains(t, row.Map, property)
			}
			operations := row.Map["operations"]
			require.Equal(t, "map", operations.Kind)
			for _, status := range operations.Map {
				require.Equal(t, "string", status.Kind)
				require.Contains(t, []string{"served", "not-served"}, status.String)
			}
			cells := row.Map["cells"]
			require.Equal(t, "map", cells.Kind)
			for _, cell := range cells.Map {
				if cell.Kind != "null" {
					require.Equal(t, "list", cell.Kind)
					require.NotEmpty(t, cell.List, "a restriction cannot be an empty list")
				}
			}
		}
	}
	native, err := resourcev2.NativeFromValue(value)
	require.NoError(t, err)
	data, err := json.Marshal(native)
	require.NoError(t, err)
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	var result rbacPermissionsV1
	require.NoError(t, decoder.Decode(&result))
	ids := make(map[string]struct{}, len(result.Rows)+len(result.URLRows))
	for _, rows := range [][]rbacPermissionRowV1{result.Rows, result.URLRows} {
		for i := range rows {
			row := &rows[i]
			require.NotEmpty(t, row.ID)
			require.NotContains(t, ids, row.ID, "distinct declared targets need distinct row IDs")
			ids[row.ID] = struct{}{}
			row.ID = ""
			if len(row.Operations) == 0 {
				row.Operations = nil
			}
		}
	}
	return result
}

func requireRBACPointRead(t *testing.T, kube *fake.Clientset, resource, namespace, name string) {
	t.Helper()
	actions := kube.Actions()
	require.Len(t, actions, 1, "must read only the target, not subjects, bindings, or discovery")
	get, ok := actions[0].(clienttesting.GetAction)
	require.True(t, ok, "expected a point GET, got %s", actions[0].GetVerb())
	require.Equal(t, rbacv1.SchemeGroupVersion.WithResource(resource), get.GetResource())
	require.Equal(t, namespace, get.GetNamespace())
	require.Equal(t, name, get.GetName())
}

func rbacFullCells(verbs ...string) map[string][]string {
	cells := make(map[string][]string, len(verbs))
	for _, verb := range verbs {
		cells[verb] = nil
	}
	return cells
}

func TestRBACPermissionsRoleProjectsExactGrants(t *testing.T) {
	role := &rbacv1.Role{
		ObjectMeta: metav1.ObjectMeta{Name: "viewer", Namespace: "shop", UID: "role-uid", ResourceVersion: "opaque:52"},
		Rules: []rbacv1.PolicyRule{
			{APIGroups: []string{"extensions", "apps", "apps"}, Resources: []string{"deployments/scale", "deployments", "deployments"}, ResourceNames: []string{"blue", "amber", "blue"}, Verbs: []string{"get", "get"}},
			{APIGroups: []string{"apps"}, Resources: []string{"deployments"}, ResourceNames: []string{"blue", "red"}, Verbs: []string{"get"}},
			{APIGroups: []string{"apps"}, Resources: []string{"deployments/scale"}, ResourceNames: []string{"amber", "blue"}, Verbs: []string{"patch"}},
			{APIGroups: []string{"apps"}, Resources: []string{"deployments/scale"}, ResourceNames: []string{"amber"}, Verbs: []string{"update"}},
			{APIGroups: []string{"apps"}, Resources: []string{"deployments/scale"}, ResourceNames: []string{"green", "*"}, Verbs: []string{"*"}},
			{APIGroups: []string{"apps"}, Resources: []string{"deployments/scale"}, Verbs: []string{"approve"}},
			{APIGroups: []string{""}, Resources: []string{"pods", "*/status"}, Verbs: []string{"get"}},
			{APIGroups: []string{"*"}, Resources: []string{"tokenreviews"}, Verbs: []string{"*"}},
		},
	}
	consumer := newRBACConsumer(t, metav1.Verbs{"get"}, role)
	request := consumer.request(t, "roles", role.Name, role.Namespace)
	result, err := consumer.provider.Action(consumer.ctx, request)
	require.NoError(t, err)
	requireRBACPointRead(t, consumer.kube, "roles", "shop", "viewer")
	matrix := rbacConsumerResult(t, result)
	require.Equal(t, "opaque:52", matrix.ResourceVersion)
	columns := []string{"get", "list", "watch", "create", "update", "patch", "delete", "deletecollection", "*", "approve"}
	require.Equal(t, columns, matrix.Columns)
	require.Equal(t, []rbacPermissionRowV1{
		{Resource: "*/status", Cells: rbacFullCells("get")},
		{Resource: "pods", Cells: rbacFullCells("get")},
		{Group: "*", Resource: "tokenreviews", Cells: rbacFullCells(columns...)},
		{Group: "apps", Resource: "deployments", Cells: map[string][]string{"get": {"amber", "blue", "red"}}},
		{Group: "apps", Resource: "deployments/scale", Cells: map[string][]string{
			"*": {"*", "green"}, "approve": nil,
			"get": {"*", "amber", "blue", "green"}, "patch": {"*", "amber", "blue", "green"}, "update": {"*", "amber", "green"},
			"list": {"*", "green"}, "watch": {"*", "green"}, "create": {"*", "green"}, "delete": {"*", "green"},
		}},
		{Group: "extensions", Resource: "deployments", Cells: map[string][]string{"get": {"amber", "blue"}}},
		{Group: "extensions", Resource: "deployments/scale", Cells: map[string][]string{"get": {"amber", "blue"}}},
	}, matrix.Rows)
	require.Equal(t, []string{}, matrix.URLColumns)
	require.Equal(t, []rbacPermissionRowV1{}, matrix.URLRows)

	reordered := role.DeepCopy()
	slices.Reverse(reordered.Rules)
	for i := range reordered.Rules {
		rule := &reordered.Rules[i]
		slices.Reverse(rule.APIGroups)
		slices.Reverse(rule.Resources)
		slices.Reverse(rule.ResourceNames)
		slices.Reverse(rule.Verbs)
	}
	require.NoError(t, consumer.kube.Tracker().Update(rbacv1.SchemeGroupVersion.WithResource("roles"), reordered, role.Namespace))
	again, err := consumer.provider.Action(consumer.ctx, request)
	require.NoError(t, err)
	require.Equal(t, result, again, "ordering and row IDs must not depend on the rule order")
}

func TestRBACPermissionsProjectsCoveringResourcePatterns(t *testing.T) {
	role := &rbacv1.Role{
		ObjectMeta: metav1.ObjectMeta{Name: "overlap", Namespace: "shop", UID: "overlap-uid", ResourceVersion: "42"},
		Rules: []rbacv1.PolicyRule{
			{APIGroups: []string{"*"}, Resources: []string{"widgets"}, ResourceNames: []string{"blue", "shared"}, Verbs: []string{"get"}},
			{APIGroups: []string{"acme.io"}, Resources: []string{"*"}, ResourceNames: []string{"green", "shared"}, Verbs: []string{"get"}},
			{APIGroups: []string{"acme.io"}, Resources: []string{"widgets"}, ResourceNames: []string{"amber", "shared"}, Verbs: []string{"get"}},
			{APIGroups: []string{"acme.io"}, Resources: []string{"widgets"}, Verbs: []string{"list"}},
			{APIGroups: []string{"*"}, Resources: []string{"*/status"}, ResourceNames: []string{"blue", "shared"}, Verbs: []string{"patch"}},
			{APIGroups: []string{"acme.io"}, Resources: []string{"*/status"}, Verbs: []string{"get"}},
			{APIGroups: []string{"acme.io"}, Resources: []string{"widgets/status"}, ResourceNames: []string{"amber", "shared"}, Verbs: []string{"get", "patch"}},
			{APIGroups: []string{"acme.io"}, Resources: []string{"widgets/*"}, Verbs: []string{"delete"}},
			{APIGroups: []string{"*"}, Resources: []string{"*/scale"}, Verbs: []string{"*"}},
			{APIGroups: []string{"acme.io"}, Resources: []string{"widgets/scale"}, ResourceNames: []string{"amber"}, Verbs: []string{"patch"}},
			{APIGroups: []string{"*"}, Resources: []string{"*"}, Verbs: []string{"watch"}},
		},
	}
	consumer := newRBACConsumer(t, metav1.Verbs{"get"}, role)
	request := consumer.request(t, "roles", role.Name, role.Namespace)
	result, err := consumer.provider.Action(consumer.ctx, request)
	require.NoError(t, err)
	columns := []string{"get", "list", "watch", "create", "update", "patch", "delete", "deletecollection", "*"}
	matrix := rbacConsumerResult(t, result)
	require.Equal(t, columns, matrix.Columns)
	require.Equal(t, []rbacPermissionRowV1{
		{Group: "*", Resource: "*", Cells: rbacFullCells("watch")},
		{Group: "*", Resource: "*/scale", Cells: rbacFullCells(columns...)},
		{Group: "*", Resource: "*/status", Cells: map[string][]string{"watch": nil, "patch": {"blue", "shared"}}},
		{Group: "*", Resource: "widgets", Cells: map[string][]string{"watch": nil, "get": {"blue", "shared"}}},
		{Group: "acme.io", Resource: "*", Cells: map[string][]string{"watch": nil, "get": {"green", "shared"}}},
		{Group: "acme.io", Resource: "*/status", Cells: map[string][]string{"watch": nil, "get": nil, "patch": {"blue", "shared"}}},
		{Group: "acme.io", Resource: "widgets", Cells: map[string][]string{"watch": nil, "list": nil, "get": {"amber", "blue", "green", "shared"}}},
		{Group: "acme.io", Resource: "widgets/*", Cells: map[string][]string{"watch": nil, "delete": nil, "get": {"green", "shared"}}},
		{Group: "acme.io", Resource: "widgets/scale", Cells: rbacFullCells(columns...)},
		{Group: "acme.io", Resource: "widgets/status", Cells: map[string][]string{"watch": nil, "get": nil, "patch": {"amber", "blue", "shared"}}},
	}, matrix.Rows)
}

func TestRBACPermissionsDoesNotApplyNamesToCollectionOnlyVerbs(t *testing.T) {
	role := &rbacv1.Role{
		ObjectMeta: metav1.ObjectMeta{Name: "named-verbs", Namespace: "shop", UID: "named-role", ResourceVersion: "42"},
		Rules: []rbacv1.PolicyRule{
			{APIGroups: []string{""}, Resources: []string{"*"}, ResourceNames: []string{"wild"}, Verbs: []string{"create", "deletecollection"}},
			{APIGroups: []string{""}, Resources: []string{"jobs"}, ResourceNames: []string{"one"}, Verbs: []string{"create", "deletecollection"}},
			{APIGroups: []string{""}, Resources: []string{"pods", "pods/exec"}, ResourceNames: []string{"one"}, Verbs: []string{"*"}},
			{APIGroups: []string{""}, Resources: []string{"pods/exec"}, ResourceNames: []string{"two"}, Verbs: []string{"create"}},
			{APIGroups: []string{""}, Resources: []string{"configmaps"}, Verbs: []string{"create", "deletecollection"}},
		},
	}
	consumer := newRBACConsumer(t, metav1.Verbs{"get"}, role)
	request := consumer.request(t, "roles", role.Name, role.Namespace)
	result, err := consumer.provider.Action(consumer.ctx, request)
	require.NoError(t, err)
	rows := rbacConsumerResult(t, result).Rows
	require.Len(t, rows, 5)
	require.Equal(t, "*", rows[0].Resource)
	require.Equal(t, map[string][]string{"create": {"wild"}}, rows[0].Cells, "the wildcard retains named create for its subresources")
	require.Equal(t, "configmaps", rows[1].Resource)
	require.Equal(t, rbacFullCells("create", "deletecollection"), rows[1].Cells)
	require.Equal(t, "jobs", rows[2].Resource)
	require.Empty(t, rows[2].Cells)
	require.Equal(t, "pods", rows[3].Resource)
	require.NotContains(t, rows[3].Cells, "create")
	require.NotContains(t, rows[3].Cells, "deletecollection")
	require.Equal(t, []string{"one"}, rows[3].Cells["get"])
	require.Equal(t, "pods/exec", rows[4].Resource)
	require.Equal(t, []string{"one", "two", "wild"}, rows[4].Cells["create"])
	require.NotContains(t, rows[4].Cells, "deletecollection")
}

func TestRBACPermissionsClusterRoleUsesStoredRules(t *testing.T) {
	urlRules := []rbacv1.PolicyRule{
		{NonResourceURLs: []string{"/healthz", "/apis/*", "/healthz"}, Verbs: []string{"get"}},
		{NonResourceURLs: []string{"/apis/*"}, Verbs: []string{"head", "propfind"}},
		{NonResourceURLs: []string{"/apis/v1/*"}, Verbs: []string{"post"}},
		{NonResourceURLs: []string{"/apis/v1/widgets", "/apisish"}, Verbs: []string{"get"}},
	}
	urlRows := []rbacPermissionRowV1{
		{NonResourceURL: "/apis/*", Cells: rbacFullCells("get", "head", "propfind")},
		{NonResourceURL: "/apis/v1/*", Cells: rbacFullCells("get", "head", "propfind", "post")},
		{NonResourceURL: "/apis/v1/widgets", Cells: rbacFullCells("get", "head", "propfind", "post")},
		{NonResourceURL: "/apisish", Cells: rbacFullCells("get")},
		{NonResourceURL: "/healthz", Cells: rbacFullCells("get")},
	}
	urlWildcard := rbacv1.PolicyRule{NonResourceURLs: []string{"*"}, Verbs: []string{"*"}}
	mixed := &rbacv1.ClusterRole{
		ObjectMeta: metav1.ObjectMeta{Name: "resource-wildcard", UID: "cluster-role-mixed", ResourceVersion: "42"},
		Rules:      append(slices.Clone(urlRules), rbacv1.PolicyRule{APIGroups: []string{"*"}, Resources: []string{"*"}, Verbs: []string{"*", "approve"}}),
		AggregationRule: &rbacv1.AggregationRule{ClusterRoleSelectors: []metav1.LabelSelector{{
			MatchLabels: map[string]string{"include": "yes"},
		}}},
	}
	reverse := &rbacv1.ClusterRole{
		ObjectMeta: metav1.ObjectMeta{Name: "url-wildcard", UID: "cluster-role-reverse", ResourceVersion: "42"},
		Rules:      append(slices.Clone(urlRules), urlWildcard, rbacv1.PolicyRule{APIGroups: []string{""}, Resources: []string{"pods"}, Verbs: []string{"list"}}),
	}
	urls := &rbacv1.ClusterRole{
		ObjectMeta: metav1.ObjectMeta{Name: "urls", UID: "cluster-role-urls", ResourceVersion: "42", Labels: map[string]string{"include": "yes"}},
		Rules:      append(slices.Clone(urlRules), urlWildcard),
	}
	empty := &rbacv1.ClusterRole{ObjectMeta: metav1.ObjectMeta{Name: "empty", UID: "cluster-role-empty", ResourceVersion: "42"}}
	consumer := newRBACConsumer(t, metav1.Verbs{"get"}, mixed, reverse, urls, empty)
	resourceColumns := []string{"get", "list", "watch", "create", "update", "patch", "delete", "deletecollection"}
	httpColumns := []string{"get", "head", "post", "put", "patch", "delete", "options", "connect", "trace"}
	httpWildcardColumns := append(slices.Clone(httpColumns), "*", "propfind")
	withURLWildcard := append([]rbacPermissionRowV1{{NonResourceURL: "*"}}, urlRows...)
	for i := range withURLWildcard {
		withURLWildcard[i].Cells = rbacFullCells(httpWildcardColumns...)
	}
	resourceWildcardColumns := append(slices.Clone(resourceColumns), "*", "approve")
	for _, test := range []struct {
		role *rbacv1.ClusterRole
		want rbacPermissionsV1
	}{
		{mixed, rbacPermissionsV1{
			ResourceVersion: "42", Columns: resourceWildcardColumns,
			Rows:       []rbacPermissionRowV1{{Group: "*", Resource: "*", Cells: rbacFullCells(resourceWildcardColumns...)}},
			URLColumns: append(slices.Clone(httpColumns), "propfind"), URLRows: urlRows,
		}},
		{reverse, rbacPermissionsV1{
			ResourceVersion: "42", Columns: resourceColumns,
			Rows:       []rbacPermissionRowV1{{Resource: "pods", Cells: rbacFullCells("list")}},
			URLColumns: httpWildcardColumns, URLRows: withURLWildcard,
		}},
		{urls, rbacPermissionsV1{
			ResourceVersion: "42", Columns: []string{}, Rows: []rbacPermissionRowV1{},
			URLColumns: httpWildcardColumns, URLRows: withURLWildcard,
		}},
		{empty, rbacPermissionsV1{
			ResourceVersion: "42", Columns: []string{}, Rows: []rbacPermissionRowV1{},
			URLColumns: []string{}, URLRows: []rbacPermissionRowV1{},
		}},
	} {
		t.Run(test.role.Name, func(t *testing.T) {
			consumer.kube.ClearActions()
			request := consumer.request(t, "clusterroles", test.role.Name, "")
			result, err := consumer.provider.Action(consumer.ctx, request)
			require.NoError(t, err)
			requireRBACPointRead(t, consumer.kube, "clusterroles", "", test.role.Name)
			matrix := rbacConsumerResult(t, result)
			require.Equal(t, test.want.ResourceVersion, matrix.ResourceVersion)
			require.Equal(t, test.want.Columns, matrix.Columns)
			require.Equal(t, test.want.Rows, matrix.Rows)
			require.Empty(t, matrix.URLColumns)
			require.Equal(t, len(test.want.URLRows), matrix.URLCount)
			require.Empty(t, matrix.URLRows)
			consumer.kube.ClearActions()
			urls := readRBACMatrix(t, consumer, rbacWindowRequest(t, request, map[string]any{"domain": "urls"}))
			requireRBACPointRead(t, consumer.kube, "clusterroles", "", test.role.Name)
			require.Empty(t, urls.Rows)
			require.Empty(t, urls.Columns)
			require.Equal(t, test.want.URLColumns, urls.URLColumns)
			require.Equal(t, test.want.URLRows, urls.URLRows)
		})
	}
}

func TestRBACPermissionsRequiresReadableRole(t *testing.T) {
	consumer := newRBACConsumer(t, metav1.Verbs{"list"})
	for _, token := range []string{"k8s:rbac.authorization.k8s.io/roles", "k8s:rbac.authorization.k8s.io/rolebindings"} {
		descriptors, err := consumer.provider.GetActions(consumer.ctx, consumer.route, token)
		require.NoError(t, err)
		for _, descriptor := range descriptors {
			require.NotEqual(t, rbacPermissionsID, descriptor.ID, token)
		}
	}
}

func TestRBACPermissionsRejectsInvalidOrChangedRecords(t *testing.T) {
	role := &rbacv1.Role{ObjectMeta: metav1.ObjectMeta{Name: "viewer", Namespace: "shop", UID: "role-uid", ResourceVersion: "opaque:52"}}
	consumer := newRBACConsumer(t, metav1.Verbs{"get"}, role)
	original := consumer.request(t, "roles", role.Name, role.Namespace)
	versionInput := func(input map[string]any) func(*resourcev2.ActionRequest) {
		return func(request *resourcev2.ActionRequest) { request.Input = editorTestValue(t, input) }
	}
	empty, previousUID := "", "previous-uid"
	for _, test := range []struct {
		name   string
		mutate func(*resourcev2.ActionRequest)
		code   string
		reads  int
	}{
		{"missing revision", versionInput(map[string]any{}), "INVALID_REQUEST", 0},
		{"empty revision", versionInput(map[string]any{"resourceVersion": ""}), "INVALID_REQUEST", 0},
		{"non-string revision", versionInput(map[string]any{"resourceVersion": 52}), "INVALID_REQUEST", 0},
		{"unknown parameter", versionInput(map[string]any{"resourceVersion": "opaque:52", "subject": "viewer"}), "INVALID_REQUEST", 0},
		{"non-string collapsed group", versionInput(map[string]any{"resourceVersion": "opaque:52", "collapsedGroups": []any{"apps", true}}), "INVALID_REQUEST", 0},
		{"non-string API group", versionInput(map[string]any{"resourceVersion": "opaque:52", "groups": []any{true}}), "INVALID_REQUEST", 0},
		{"unknown plural permission state", versionInput(map[string]any{"resourceVersion": "opaque:52", "filters": []any{"granted", "unknown"}}), "INVALID_REQUEST", 0},
		{"source filters on a declared role", versionInput(map[string]any{"resourceVersion": "opaque:52", "sources": []any{"Role/shop/viewer"}}), "INVALID_REQUEST", 0},
		{"excessive page size", versionInput(map[string]any{"resourceVersion": "opaque:52", "mode": "all", "pageSize": 129}), "INVALID_REQUEST", 0},
		{"malformed cursor", versionInput(map[string]any{"resourceVersion": "opaque:52", "mode": "all", "cursor": "not-a-cursor"}), "INVALID_REQUEST", 0},
		{"missing incarnation", func(r *resourcev2.ActionRequest) { r.Reference.Incarnation = nil }, "INVALID_REQUEST", 0},
		{"empty incarnation", func(r *resourcev2.ActionRequest) { r.Reference.Incarnation = &empty }, "INVALID_REQUEST", 0},
		{"type instead of instance", func(r *resourcev2.ActionRequest) {
			r.TypeTarget = &resourcev2.TypeActionTarget{Provider: r.Reference.Address.Provider, Authority: r.Reference.Address.Authority, Type: r.Reference.Address.Type, Scope: nativeServedScope(true, nativeTestAny())}
			r.Reference = resourcev2.ResourceReference{}
		}, "INVALID_REQUEST", 0},
		{"changed revision", versionInput(map[string]any{"resourceVersion": "opaque:51"}), "CONFLICT", 1},
		{"replaced role at same revision", func(r *resourcev2.ActionRequest) { r.Reference.Incarnation = &previousUID }, "CONFLICT", 1},
		{"deleted role", func(r *resourcev2.ActionRequest) { r.Reference.Address.ID = "deleted" }, "NOT_FOUND", 1},
	} {
		t.Run(test.name, func(t *testing.T) {
			consumer.kube.ClearActions()
			request := original
			test.mutate(&request)
			result, err := consumer.provider.Action(consumer.ctx, request)
			require.Equal(t, test.code, resourcev2.ErrorCode(err), "%v", err)
			require.Empty(t, result.Kind, "do not hand back other grants")
			require.Len(t, consumer.kube.Actions(), test.reads)
		})
	}
}

func TestRBACPermissionsPreservesReadFailures(t *testing.T) {
	role := &rbacv1.Role{ObjectMeta: metav1.ObjectMeta{Name: "viewer", Namespace: "shop", UID: "role-uid", ResourceVersion: "42"}}
	consumer := newRBACConsumer(t, metav1.Verbs{"get"}, role)
	request := consumer.request(t, "roles", role.Name, role.Namespace)
	var serverError error
	consumer.kube.PrependReactor("get", "roles", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, serverError
	})
	const diagnostic = "private server diagnostic"
	for _, test := range []struct {
		code string
		err  error
	}{
		{"UNAUTHORIZED", apierrors.NewUnauthorized(diagnostic)},
		{"FORBIDDEN", apierrors.NewForbidden(rbacv1.SchemeGroupVersion.WithResource("roles").GroupResource(), role.Name, errors.New(diagnostic))},
		{"UNAVAILABLE", apierrors.NewServiceUnavailable(diagnostic)},
	} {
		t.Run(test.code, func(t *testing.T) {
			serverError = test.err
			consumer.kube.ClearActions()
			result, err := consumer.provider.Action(consumer.ctx, request)
			require.Equal(t, test.code, resourcev2.ErrorCode(err), "%v", err)
			require.NotContains(t, err.Error(), diagnostic)
			require.Empty(t, result.Kind)
			requireRBACPointRead(t, consumer.kube, "roles", role.Namespace, role.Name)
		})
	}

	ctx, cancel := context.WithCancel(consumer.ctx)
	cancel()
	consumer.kube.ClearActions()
	_, err := consumer.provider.Action(ctx, request)
	require.Equal(t, "CANCELLED", resourcev2.ErrorCode(err))
	require.Empty(t, consumer.kube.Actions())

	inFlight, stopRead := context.WithCancel(consumer.ctx)
	defer stopRead()
	consumer.kube.PrependReactor("get", "roles", func(clienttesting.Action) (bool, runtime.Object, error) {
		stopRead()
		return true, role, nil
	})
	result, err := consumer.provider.Action(inFlight, request)
	require.Equal(t, "CANCELLED", resourcev2.ErrorCode(err))
	require.Empty(t, result.Kind, "a canceled read cannot deliver grant evidence")
	requireRBACPointRead(t, consumer.kube, "roles", role.Namespace, role.Name)
}

func TestRBACPermissionsRejectsIncompleteRoleResponse(t *testing.T) {
	role := &rbacv1.Role{ObjectMeta: metav1.ObjectMeta{Name: "viewer", Namespace: "shop", UID: "role-uid", ResourceVersion: "42"}}
	consumer := newRBACConsumer(t, metav1.Verbs{"get"}, role)
	request := consumer.request(t, "roles", role.Name, role.Namespace)
	malformed := role.DeepCopy()
	malformed.Rules = []rbacv1.PolicyRule{
		{APIGroups: []string{""}, Resources: []string{"pods"}, Verbs: []string{"get"}},
		{APIGroups: []string{""}, Resources: []string{"secrets"}},
	}
	other := role.DeepCopy()
	other.Name = "other"
	var returned runtime.Object
	consumer.kube.PrependReactor("get", "roles", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, returned, nil
	})
	for _, test := range []struct {
		name string
		role runtime.Object
	}{{"missing", nil}, {"invalid rule", malformed}, {"different address", other}} {
		t.Run(test.name, func(t *testing.T) {
			returned = test.role
			result, err := consumer.provider.Action(consumer.ctx, request)
			require.Equal(t, "UNAVAILABLE", resourcev2.ErrorCode(err), "%v", err)
			require.Empty(t, result.Kind)
		})
	}
}

func TestRBACPermissionsRefusesOversizedProjection(t *testing.T) {
	groups, resources := make([]string, 80), make([]string, 80)
	for i := range groups {
		groups[i] = "group" + strconv.Itoa(i) + ".example"
		resources[i] = "resources" + strconv.Itoa(i)
	}
	manyNames, longNames := make([]string, 550), make([]string, 195)
	for i := range manyNames {
		manyNames[i] = "name-" + strconv.Itoa(i)
	}
	for i := range longNames {
		longNames[i] = strings.Repeat("n", 238) + strconv.Itoa(i)
	}
	role := func(name string, names []string) *rbacv1.Role {
		return &rbacv1.Role{
			ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "shop", UID: k8stypes.UID("uid-" + name), ResourceVersion: "42"},
			Rules:      []rbacv1.PolicyRule{{APIGroups: groups, Resources: resources, ResourceNames: names, Verbs: []string{"get"}}},
		}
	}
	large, wide := role("many-nodes", manyNames), role("many-bytes", longNames)
	large.Rules[0].Verbs = []string{"get", "list", "watch", "patch", "update", "delete", "bind", "approve"}
	wide.Rules[0].Verbs = []string{"get", "list", "watch", "patch", "update", "delete"}
	repeated := role("repeated-rule-work", nil)
	repeated.Rules[0].Verbs = []string{"get", "list", "watch"}
	// The 6,400 distinct targets fit; repeatedly generating them does not.
	repeated.Rules = slices.Repeat(repeated.Rules, 170)
	fanout := role("wildcard-column-fanout", nil)
	fanout.Rules[0].Verbs = []string{"*"}
	extras := make([]string, rbacPermissionsMaxVerbs)
	for i := range extras {
		extras[i] = "custom-verb-" + strconv.Itoa(i)
	}
	fanout.Rules = append(fanout.Rules, rbacv1.PolicyRule{APIGroups: []string{""}, Resources: []string{"pods"}, Verbs: extras})
	named := role("repeated-name-work", manyNames[:128])
	named.Rules[0].APIGroups, named.Rules[0].Resources = groups[:14], resources[:14]
	named.Rules = slices.Repeat(named.Rules, 140)
	consumer := newRBACConsumer(t, metav1.Verbs{"get"}, large, wide, repeated, named, fanout)
	for _, role := range []*rbacv1.Role{large, wide, repeated, named, fanout} {
		t.Run(role.Name, func(t *testing.T) {
			request := consumer.request(t, "roles", role.Name, role.Namespace)
			result, err := consumer.provider.Action(consumer.ctx, request)
			require.Equal(t, "RESOURCE_LIMIT", resourcev2.ErrorCode(err), "%v", err)
			require.Empty(t, result.Kind, "never present truncated permissions as the complete result")

			// Discovered mode projects a bounded page rather than first
			// materializing all of the off-page declared grants.
			request.Input = editorTestValue(t, map[string]any{"resourceVersion": "42", "mode": "all", "pageSize": 1})
			result, err = consumer.provider.Action(consumer.ctx, request)
			if role == fanout {
				require.Equal(t, "RESOURCE_LIMIT", resourcev2.ErrorCode(err), "the axis must fit even when the grants are off-window")
				require.Empty(t, result.Kind)
				return
			}
			require.NoError(t, err)
			discovered := rbacConsumerResult(t, result)
			require.Len(t, discovered.Rows, 1)
			require.Empty(t, discovered.Rows[0].Cells)
		})
	}
}

func TestRBACPermissionsBoundsOverlappingURLWork(t *testing.T) {
	const count, window = 1000, 96
	stem := strings.Repeat("x/", count)
	patterns := make([]string, 0, count+window)
	for i := range count {
		patterns = append(patterns, "/"+stem[:2*i]+"*")
	}
	for i := range window {
		patterns = append(patterns, "/"+stem+"path-"+strconv.Itoa(i))
	}
	// A bounded window of concrete rows still has too many covering URL prefixes.
	role := &rbacv1.ClusterRole{
		ObjectMeta: metav1.ObjectMeta{Name: "many-url-overlaps", UID: "url-overlap-uid", ResourceVersion: "42"},
		Rules:      []rbacv1.PolicyRule{{NonResourceURLs: patterns, Verbs: []string{"get"}}},
	}
	consumer := newRBACConsumer(t, metav1.Verbs{"get"}, role)
	request := consumer.request(t, "clusterroles", role.Name, "")
	request = rbacWindowRequest(t, request, map[string]any{"domain": "urls", "search": "path-", "pageSize": window})
	result, err := consumer.provider.Action(consumer.ctx, request)
	require.Equal(t, "RESOURCE_LIMIT", resourcev2.ErrorCode(err), "%v", err)
	require.Empty(t, result.Kind)
}

func BenchmarkRBACPermissionsProjection(b *testing.B) {
	for _, size := range []int{32, 256} {
		b.Run(strconv.Itoa(size)+"-rules", func(b *testing.B) {
			rules := make([]rbacv1.PolicyRule, 0, size+2)
			rules = append(rules,
				rbacv1.PolicyRule{APIGroups: []string{"*"}, Resources: []string{"*"}, Verbs: []string{"get"}, ResourceNames: []string{"shared"}},
				rbacv1.PolicyRule{NonResourceURLs: []string{"/apis/*", "/apis/v1", "/healthz"}, Verbs: []string{"get"}},
			)
			for i := range size {
				resource := "widgets" + strconv.Itoa(i%(size/2))
				verbs := []string{"get", "watch", "list"}
				if i >= size/2 {
					verbs = []string{"get", "patch"}
				}
				rules = append(rules, rbacv1.PolicyRule{
					APIGroups: []string{"example.io", "apps"}, Resources: []string{resource, resource + "/status"},
					ResourceNames: []string{"blue", "amber"}, Verbs: verbs,
				})
			}
			ctx := b.Context()
			catalog, err := buildRBACTargetCatalog(ctx, nativeDiscovery{}, nil, nil)
			if err != nil {
				b.Fatal(err)
			}
			view := rbacProjectionView{catalog: &catalog, rbacPermissionsParams: rbacPermissionsParams{pageSize: rbacPermissionsDefaultPage}}
			b.ReportAllocs()
			for b.Loop() {
				matrix, err := projectRBACPermissionsV1(ctx, "42", rules, view)
				if err != nil {
					b.Fatal(err)
				}
				if _, err := matrix.value(ctx); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}
