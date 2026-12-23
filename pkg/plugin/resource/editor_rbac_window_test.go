package resource

import (
	"strconv"
	"testing"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	rbacv1 "k8s.io/api/rbac/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

func rbacWindowFixture(t *testing.T) (rbacConsumer, resourcev2.ActionRequest) {
	t.Helper()
	extra := []*metav1.APIResourceList{
		{GroupVersion: "v1", APIResources: []metav1.APIResource{
			{Name: "pods", Kind: "Pod", Namespaced: true, Verbs: metav1.Verbs{"get", "stream"}},
			{Name: "pods/exec", Kind: "PodExecOptions", Namespaced: true, Verbs: metav1.Verbs{"create"}},
			{Name: "services", Kind: "Service", Namespaced: true, Verbs: metav1.Verbs{"list"}},
		}},
		{GroupVersion: "apps/v1", APIResources: []metav1.APIResource{
			{Name: "daemonsets", Kind: "DaemonSet", Namespaced: true, Verbs: metav1.Verbs{"list"}},
			{Name: "deployments", Kind: "Deployment", Namespaced: true, Verbs: metav1.Verbs{"get", "create", "restart"}},
			{Name: "deployments/scale", Kind: "Scale", Namespaced: true, Verbs: metav1.Verbs{"update"}},
			{Name: "statefulsets", Kind: "StatefulSet", Namespaced: true, Verbs: metav1.Verbs{"get"}},
		}},
		{GroupVersion: "batch/v1", APIResources: []metav1.APIResource{{Name: "jobs", Kind: "Job", Namespaced: true, Verbs: metav1.Verbs{"get"}}}},
		{GroupVersion: "late.example/v1", APIResources: []metav1.APIResource{
			{Name: "widgets", Kind: "Widget", Namespaced: true, Verbs: metav1.Verbs{"get", "reconcile"}},
			{Name: "widgets/status", Kind: "Widget", Namespaced: true},
		}},
	}
	role := &rbacv1.Role{
		ObjectMeta: metav1.ObjectMeta{Name: "viewer", Namespace: "shop", UID: "window-role", ResourceVersion: "42"},
		Rules: []rbacv1.PolicyRule{
			{APIGroups: []string{""}, Resources: []string{"pods"}, ResourceNames: []string{"blue"}, Verbs: []string{"get"}},
			{APIGroups: []string{""}, Resources: []string{"pods"}, Verbs: []string{"get"}},
			{APIGroups: []string{""}, Resources: []string{"pods/exec"}, ResourceNames: []string{"blue"}, Verbs: []string{"create"}},
			{APIGroups: []string{"apps"}, Resources: []string{"deployments"}, ResourceNames: []string{"blue"}, Verbs: []string{"create"}},
			{APIGroups: []string{"apps"}, Resources: []string{"statefulsets"}, Verbs: []string{"patch"}},
			{APIGroups: []string{"late.example"}, Resources: []string{"widgets"}, ResourceNames: []string{"amber"}, Verbs: []string{"get"}},
		},
	}
	consumer := newRBACConsumerWithDiscovery(t, metav1.Verbs{"get"}, extra, role)
	return consumer, consumer.request(t, "roles", role.Name, role.Namespace)
}

func TestRBACPermissionsFiltersBeforeSelectingAWindow(t *testing.T) {
	consumer, base := rbacWindowFixture(t)
	for _, test := range []struct {
		name   string
		params map[string]any
		want   []string
	}{
		{"search directly reaches a later group", map[string]any{"mode": "all", "search": "  LATE.EXAMPLE/WIDGEtS ", "filter": "limited", "pageSize": 1}, []string{"late.example/widgets"}},
		{"displayed core label and exact group", map[string]any{"mode": "all", "group": "", "search": "(CORE)/PODS"}, []string{"/pods", "/pods/exec"}},
		{"name restrictions are not target search", map[string]any{"mode": "all", "search": "amber"}, []string{}},
		{"only surviving named cells", map[string]any{"mode": "all", "group": "", "filter": "limited"}, []string{"/pods/exec"}},
		{"ungranted respects inapplicable named create", map[string]any{"mode": "all", "group": "apps", "filter": "ungranted"}, []string{"apps/daemonsets", "apps/deployments", "apps/deployments/scale"}},
		{"unknown discovery is not advertised", map[string]any{"mode": "all", "group": "late.example", "filter": "available"}, []string{"late.example/widgets"}},
		{"empty group result has no continuation", map[string]any{"mode": "all", "group": "batch", "filter": "granted", "pageSize": 1}, []string{}},
		{"declared can filter its own rows", map[string]any{"group": "apps", "filter": "ungranted"}, []string{"apps/deployments"}},
	} {
		t.Run(test.name, func(t *testing.T) {
			consumer.kube.ClearActions()
			matrix := readRBACMatrix(t, consumer, rbacWindowRequest(t, base, test.params))
			require.Equal(t, test.want, discoveryRowNames(matrix.Rows))
			require.Empty(t, matrix.NextCursor)
			require.True(t, matrix.DiscoveryIncomplete)
			requireRBACPointRead(t, consumer.kube, "roles", "shop", "viewer")
		})
	}
}

func TestRBACPermissionsMultiSelectPagesMatchingTargets(t *testing.T) {
	consumer, base := rbacWindowFixture(t)
	options := map[string]any{
		"mode": "all", "search": " S ", "pageSize": 2,
		"group": "", "groups": []any{"late.example", "late.example"},
		"filter": "limited", "filters": []any{"ungranted"},
	}
	request := rbacWindowRequest(t, base, options)
	require.NoError(t, resourcev2.ValidateActionInput(rbacPermissionsDescriptor(), request.Input))
	first := readRBACMatrix(t, consumer, request)
	require.Equal(t, []string{"/pods/exec", "/services"}, discoveryRowNames(first.Rows))
	require.NotEmpty(t, first.NextCursor)
	require.Contains(t, first.Groups, "apps", "the group picker keeps unselected options")
	require.Contains(t, first.Columns, "stream")
	require.Contains(t, first.Columns, "reconcile")
	require.NotContains(t, first.Columns, "restart")

	delete(options, "group")
	delete(options, "filter")
	options["groups"], options["filters"] = []any{"late.example", "", "late.example"}, []any{"ungranted", "limited"}
	options["cursor"] = first.NextCursor
	second := readRBACMatrix(t, consumer, rbacWindowRequest(t, base, options))
	require.Equal(t, []string{"late.example/widgets", "late.example/widgets/status"}, discoveryRowNames(second.Rows))
	require.Empty(t, second.NextCursor)
	require.Equal(t, first.Columns, second.Columns)

	for _, change := range []struct {
		key   string
		value []any
	}{{"groups", []any{"", "apps"}}, {"filters", []any{"ungranted"}}} {
		consumer.kube.ClearActions()
		previous := options[change.key]
		options[change.key] = change.value
		_, err := consumer.provider.Action(consumer.ctx, rbacWindowRequest(t, base, options))
		require.Equal(t, "RESET_REQUIRED", resourcev2.ErrorCode(err))
		require.Empty(t, consumer.kube.Actions())
		options[change.key] = previous
	}
}

func TestRBACPermissionsCollapseResumesRawWindowAndFencesQueryChanges(t *testing.T) {
	consumer, base := rbacWindowFixture(t)
	first := readRBACMatrix(t, consumer, rbacWindowRequest(t, base, map[string]any{"mode": "all", "pageSize": 1}))
	require.Equal(t, []string{"/pods"}, discoveryRowNames(first.Rows))
	require.Equal(t, []string{"", "apps", "batch", "late.example", "rbac.authorization.k8s.io"}, first.Groups)
	require.NotEmpty(t, first.NextCursor)

	consumer.kube.ClearActions()
	second := readRBACMatrix(t, consumer, rbacWindowRequest(t, base, map[string]any{
		"mode": "all", "pageSize": 2, "cursor": first.NextCursor, "collapsedGroups": []any{"apps", "", "batch"},
	}))
	require.Equal(t, []string{"apps/daemonsets", "batch/jobs"}, discoveryRowNames(second.Rows), "skip the already displayed core group, emit one real row for each other collapsed group")
	require.NotEmpty(t, second.NextCursor)
	requireRBACPointRead(t, consumer.kube, "roles", "shop", "viewer")
	reopened := readRBACMatrix(t, consumer, rbacWindowRequest(t, base, map[string]any{"mode": "all", "group": "apps", "pageSize": 2}))
	require.Equal(t, []string{"apps/daemonsets", "apps/deployments"}, discoveryRowNames(reopened.Rows))
	require.Equal(t, first.Groups, reopened.Groups, "the exact group selector does not shrink the picker directory")
	third := readRBACMatrix(t, consumer, rbacWindowRequest(t, base, map[string]any{"mode": "all", "cursor": second.NextCursor, "pageSize": 1}))
	require.Equal(t, []string{"late.example/widgets"}, discoveryRowNames(third.Rows), "opening a group does not reset or backtrack the global cursor")

	for _, options := range []map[string]any{{"search": "pods"}, {"group": ""}, {"filter": "granted"}, {"domain": "urls"}} {
		options["mode"], options["cursor"] = "all", first.NextCursor
		consumer.kube.ClearActions()
		value, err := consumer.provider.Action(consumer.ctx, rbacWindowRequest(t, base, options))
		require.Equal(t, "RESET_REQUIRED", resourcev2.ErrorCode(err))
		require.Empty(t, value.Kind)
		require.Empty(t, consumer.kube.Actions())
	}
}

func TestRBACPermissionsURLWindowsAndSummary(t *testing.T) {
	role := &rbacv1.ClusterRole{
		ObjectMeta: metav1.ObjectMeta{Name: "paths", UID: "path-role", ResourceVersion: "42"},
		Rules: []rbacv1.PolicyRule{
			{APIGroups: []string{"apps"}, Resources: []string{"deployments"}, Verbs: []string{"get"}},
			{NonResourceURLs: []string{"/apis/*"}, Verbs: []string{"head"}},
			{NonResourceURLs: []string{"/apis/v1", "/livez"}, Verbs: []string{"get"}},
		},
	}
	consumer := newRBACConsumer(t, metav1.Verbs{"get"}, role)
	base := consumer.request(t, "clusterroles", role.Name, "")
	summary := readRBACMatrix(t, consumer, rbacWindowRequest(t, base, map[string]any{"summary": true, "search": "APIS"}))
	require.Empty(t, summary.Rows)
	require.Empty(t, summary.URLRows)
	require.Empty(t, summary.NextCursor)
	require.Equal(t, 2, summary.URLCount)
	first := readRBACMatrix(t, consumer, rbacWindowRequest(t, base, map[string]any{"domain": "urls", "search": "APIS", "pageSize": 1}))
	require.Equal(t, []rbacPermissionRowV1{{NonResourceURL: "/apis/*", Cells: rbacFullCells("head")}}, first.URLRows)
	require.Empty(t, first.Rows)
	require.NotEmpty(t, first.NextCursor)
	second := readRBACMatrix(t, consumer, rbacWindowRequest(t, base, map[string]any{"domain": "urls", "search": "apis", "pageSize": 1, "cursor": first.NextCursor}))
	require.Equal(t, []rbacPermissionRowV1{{NonResourceURL: "/apis/v1", Cells: rbacFullCells("get", "head")}}, second.URLRows)
	require.Empty(t, second.NextCursor)
	require.Equal(t, first.URLCount, second.URLCount)
	require.Equal(t, first.URLColumns, second.URLColumns)
	narrow := readRBACMatrix(t, consumer, rbacWindowRequest(t, base, map[string]any{
		"domain": "urls", "search": "v1", "groups": []any{"", "other"}, "filters": []any{"granted", "ungranted"},
	}))
	require.Equal(t, second.URLRows, narrow.URLRows, "covering patterns need not match the search, and API group does not constrain URL targets")
	for _, filter := range []string{"limited", "ungranted", "available"} {
		empty := readRBACMatrix(t, consumer, rbacWindowRequest(t, base, map[string]any{"domain": "urls", "filter": filter}))
		require.Zero(t, empty.URLCount)
		require.Empty(t, empty.URLRows)
		require.Empty(t, empty.NextCursor)
	}
}

func TestRBACPermissionsScopesWorkBeforeExpandingUnrelatedDeclarations(t *testing.T) {
	groups, resources := make([]string, 1100), make([]string, 1100)
	for i := range groups {
		groups[i] = "wide-" + strconv.Itoa(i) + ".example"
		resources[i] = "resource-" + strconv.Itoa(i)
	}
	verbs := make([]string, rbacPermissionsMaxVerbs+1)
	for i := range verbs {
		verbs[i] = "custom-" + strconv.Itoa(i)
	}
	wideResources := &rbacv1.ClusterRole{
		ObjectMeta: metav1.ObjectMeta{Name: "wide-resources", UID: "wide-resources-uid", ResourceVersion: "42"},
		Rules: []rbacv1.PolicyRule{
			{APIGroups: groups, Resources: resources, Verbs: verbs},
			{APIGroups: []string{"good.example"}, Resources: []string{"widgets"}, Verbs: []string{"get"}},
			{APIGroups: []string{"*"}, Resources: []string{"widgets"}, Verbs: []string{"patch"}},
			{NonResourceURLs: []string{"/readyz"}, Verbs: []string{"head"}},
		},
	}
	wideURLs := &rbacv1.ClusterRole{
		ObjectMeta: metav1.ObjectMeta{Name: "wide-urls", UID: "wide-urls-uid", ResourceVersion: "42"},
		Rules: []rbacv1.PolicyRule{
			{NonResourceURLs: []string{"/used"}, Verbs: verbs},
			{APIGroups: []string{"good.example"}, Resources: []string{"widgets"}, Verbs: []string{"get"}},
		},
	}
	for range 512 {
		wideURLs.Rules = append(wideURLs.Rules, rbacv1.PolicyRule{NonResourceURLs: []string{"/used"}, Verbs: []string{"get"}})
	}
	discovery := []*metav1.APIResourceList{{GroupVersion: "v1", APIResources: []metav1.APIResource{
		{Name: "pods", Kind: "Pod", Namespaced: true, Verbs: metav1.Verbs{"get"}},
	}}}
	consumer := newRBACConsumerWithDiscovery(t, metav1.Verbs{"get"}, discovery, wideResources, wideURLs)
	base := consumer.request(t, "clusterroles", wideResources.Name, "")
	url := readRBACMatrix(t, consumer, rbacWindowRequest(t, base, map[string]any{"domain": "urls", "pageSize": 1}))
	require.Equal(t, []rbacPermissionRowV1{{NonResourceURL: "/readyz", Cells: rbacFullCells("head")}}, url.URLRows)
	require.Empty(t, url.Columns)
	require.Contains(t, url.Groups, "wide-1099.example", "directory includes unexpanded groups")

	group := readRBACMatrix(t, consumer, rbacWindowRequest(t, base, map[string]any{"group": "good.example", "pageSize": 1}))
	require.Equal(t, []rbacPermissionRowV1{{Group: "good.example", Resource: "widgets", Cells: rbacFullCells("get", "patch")}}, group.Rows)
	require.NotContains(t, group.Columns, "custom-0")
	require.Empty(t, group.URLColumns)
	require.Contains(t, group.Groups, "wide-1099.example")

	base = consumer.request(t, "clusterroles", wideURLs.Name, "")
	ungranted := readRBACMatrix(t, consumer, rbacWindowRequest(t, base, map[string]any{"mode": "all", "pageSize": 1, "filter": "ungranted"}))
	require.Equal(t, []string{"/pods"}, discoveryRowNames(ungranted.Rows))
	require.Empty(t, ungranted.Rows[0].Cells)
	require.Empty(t, ungranted.URLColumns)
	require.Zero(t, ungranted.URLCount)
}

func TestRBACPermissionsSearchDistinguishesDisplayedCoreFromLiteralCore(t *testing.T) {
	discovery := []*metav1.APIResourceList{
		{GroupVersion: "v1", APIResources: []metav1.APIResource{{Name: "pods", Kind: "Pod", Namespaced: true, Verbs: metav1.Verbs{"get"}}}},
		{GroupVersion: "core/v1", APIResources: []metav1.APIResource{{Name: "pods", Kind: "Pod", Namespaced: true, Verbs: metav1.Verbs{"get"}}}},
	}
	role := &rbacv1.Role{
		ObjectMeta: metav1.ObjectMeta{Name: "example", Namespace: "shop", UID: "core-search-uid", ResourceVersion: "42"},
		Rules:      []rbacv1.PolicyRule{{APIGroups: []string{"", "core"}, Resources: []string{"pods"}, Verbs: []string{"get"}}},
	}
	consumer := newRBACConsumerWithDiscovery(t, metav1.Verbs{"get"}, discovery, role)
	base := consumer.request(t, "roles", role.Name, role.Namespace)
	core, literal := "", "core"
	for _, mode := range []string{"declared", "all"} {
		for _, test := range []struct {
			name, search string
			group        *string
			rows, groups []string
		}{
			{"core label", "(CORE)", nil, []string{"/pods"}, []string{""}},
			{"core path", "(core)/pods", nil, []string{"/pods"}, []string{""}},
			{"core substring", "core", nil, []string{"/pods", "core/pods"}, []string{"", "core"}},
			{"literal group path", "core/pods", nil, []string{"core/pods"}, []string{"core"}},
			{"built-in group picker", "core", &core, []string{"/pods"}, []string{"", "core"}},
			{"literal group picker", "core", &literal, []string{"core/pods"}, []string{"", "core"}},
		} {
			t.Run(mode+"/"+test.name, func(t *testing.T) {
				params := map[string]any{"mode": mode, "search": test.search}
				if test.group != nil {
					params["group"] = *test.group
				}
				matrix := readRBACMatrix(t, consumer, rbacWindowRequest(t, base, params))
				require.Equal(t, test.rows, discoveryRowNames(matrix.Rows))
				require.Equal(t, test.groups, matrix.Groups)
			})
		}
	}
}
