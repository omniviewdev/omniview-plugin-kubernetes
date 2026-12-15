package resource

import (
	"context"
	"fmt"
	"strconv"
	"testing"
	"testing/synctest"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	sdktypes "github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/require"
	corev1 "k8s.io/api/core/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/dynamic/fake"
	kubefake "k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/metadata"
	metadatafake "k8s.io/client-go/metadata/fake"
	ktesting "k8s.io/client-go/testing"
)

func TestWorkloadRBACUsesExactPodTemplateIdentity(t *testing.T) {
	for _, tc := range []struct {
		group, resource, kind, name string
		path                        []string
	}{
		{"", "pods", "Pod", "runner", []string{"spec"}},
		{"apps", "deployments", "Deployment", "runner", []string{"spec", "template", "spec"}},
		{"batch", "cronjobs", "CronJob", "default", []string{"spec", "jobTemplate", "spec", "template", "spec"}},
		{"", "replicationcontrollers", "ReplicationController", "legacy", []string{"spec", "template", "spec"}},
	} {
		t.Run(tc.kind, func(t *testing.T) {
			gvr := schema.GroupVersionResource{Group: tc.group, Version: "v1", Resource: tc.resource}
			object := &unstructured.Unstructured{Object: map[string]any{"metadata": map[string]any{"name": "work", "namespace": "team", "uid": "old", "resourceVersion": "10"}}}
			object.SetAPIVersion(gvr.GroupVersion().String())
			object.SetKind(tc.kind)
			spec := map[string]any{}
			if tc.name == "legacy" {
				spec["serviceAccount"] = tc.name
			} else if tc.name != "default" {
				spec["serviceAccountName"] = tc.name
			}
			require.NoError(t, unstructured.SetNestedMap(object.Object, spec, tc.path...))
			client := &clients.ClientSet{DynamicClient: fake.NewSimpleDynamicClient(runtime.NewScheme(), object)}
			uid := "old"
			ref := resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{ID: "work"}, Incarnation: &uid}
			subject, err := readWorkloadRBACIdentity(t.Context(), client, gvr, ref, "team", "10")
			require.NoError(t, err)
			require.Equal(t, workloadServiceAccount{name: tc.name, namespace: "team"}, subject)
			_, err = readWorkloadRBACIdentity(t.Context(), client, gvr, ref, "team", "11")
			require.Equal(t, "CONFLICT", resourcev2.ErrorCode(err))
		})
	}
}

func TestWorkloadRBACServiceAccountTarget(t *testing.T) {
	ctx := t.Context()
	meta := metav1.ObjectMeta{Name: "build", Namespace: "team", UID: "current", ResourceVersion: "10"}
	account := &corev1.ServiceAccount{ObjectMeta: meta, Secrets: []corev1.ObjectReference{{Name: "build-token"}}}
	pod := &corev1.Pod{ObjectMeta: meta}
	role, grant := workloadRBACFixtureRole(meta.Namespace, rbacv1.PolicyRule{APIGroups: []string{""}, Resources: []string{"pods"}, Verbs: []string{"get"}})
	grant.Subjects[0].Name = account.Name
	scheme := runtime.NewScheme()
	require.NoError(t, corev1.AddToScheme(scheme))
	dynamic := fake.NewSimpleDynamicClient(scheme, account, pod)
	kube := kubefake.NewSimpleClientset(role, grant)
	client := &clients.ClientSet{KubeClient: kube, DynamicClient: dynamic}
	discovery := nativeDiscovery{lists: []*metav1.APIResourceList{{GroupVersion: "v1", APIResources: []metav1.APIResource{
		{Name: "serviceaccounts", Kind: "ServiceAccount", Namespaced: true, Verbs: metav1.Verbs{"get"}},
		{Name: "pods", Kind: "Pod", Namespaced: true, Verbs: metav1.Verbs{"get"}},
	}}}}
	bindings, err := buildNativeTypes(ctx, discovery)
	require.NoError(t, err)
	connection := sdktypes.Connection{ID: "account-fixture", Name: "Account fixture"}
	provider := &kubernetesProvider{catalogs: make(map[string]*nativeCatalogSnapshot)}
	snapshot, err := provider.assembleNativeCatalog(ctx, connection.ID, bindings, nil, nativeTestAny())
	require.NoError(t, err)
	snapshot.rbacTargets, err = buildRBACTargetCatalog(ctx, discovery, nil, nil)
	require.NoError(t, err)
	snapshot.generation = &nativeCatalogGeneration{client: client}
	provider.installNativeCatalogLocked(connection.ID, snapshot)
	t.Cleanup(func() { provider.retireNativeCatalog(connection.ID, client) })
	consumer := connectRBACConsumer(t, ctx, provider, connection, client, kube)

	for _, tc := range []struct {
		resource, uid, version, subject string
		grants                          int
	}{
		{"serviceaccounts", "current", "10", "build", 1},
		{"pods", "current", "10", "default", 0},
		{"serviceaccounts", "old", "10", "", 0},
		{"serviceaccounts", "current", "9", "", 0},
	} {
		t.Run(tc.resource+"/"+tc.uid+"/"+tc.version, func(t *testing.T) {
			token := "k8s:/" + tc.resource
			actions, err := provider.GetActions(consumer.ctx, consumer.route, token)
			require.NoError(t, err)
			var descriptor *sdkaction.Descriptor
			for _, action := range actions {
				if action.ID == workloadRBACAction {
					descriptor = &action
					break
				}
			}
			require.NotNil(t, descriptor)
			require.Equal(t, sdkaction.ScopeInstance, descriptor.Scope)
			require.Equal(t, sdkaction.EffectRead, descriptor.Effect)
			require.False(t, descriptor.Streaming)

			dynamic.ClearActions()
			kube.ClearActions()
			value, err := provider.Action(consumer.ctx, resourcev2.ActionRequest{
				Route: consumer.route, Action: descriptor.ID, ExpectedDescriptor: descriptor,
				Reference: resourcev2.ResourceReference{Incarnation: &tc.uid, Address: resourcev2.ResourceAddress{
					Provider: "kubernetes", Authority: "fixture-authority", Type: token, ID: meta.Name,
					Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: meta.Namespace}},
				}},
				Input: editorTestValue(t, map[string]any{
					"resourceVersion": tc.version, "groups": []any{"apps", ""}, "filters": []any{"available", "granted"},
					"sources": []any{"Role/team/read", "RoleBinding/team/missing"},
				}),
			})
			reads := dynamic.Actions()
			require.Len(t, reads, 1)
			require.True(t, reads[0].Matches("get", tc.resource))
			require.Empty(t, reads[0].GetSubresource())
			require.Equal(t, meta.Namespace, reads[0].GetNamespace())
			require.Equal(t, meta.Name, reads[0].(ktesting.GetAction).GetName())
			if tc.subject == "" {
				require.Equal(t, "CONFLICT", resourcev2.ErrorCode(err), "%v", err)
				require.Empty(t, value.Kind)
				require.Empty(t, kube.Actions())
				return
			}
			require.NoError(t, err)
			require.Equal(t, tc.subject, value.Map["serviceAccount"].Map["name"].String)
			require.Equal(t, meta.Namespace, value.Map["serviceAccount"].Map["namespace"].String)
			require.Len(t, value.Map["rows"].List, tc.grants)
			for _, read := range kube.Actions() {
				require.Equal(t, rbacv1.GroupName, read.GetResource().Group)
			}
		})
	}
}

func TestWorkloadRBACScopedProvenance(t *testing.T) {
	ctx := t.Context()
	meta := func(namespace, name string) metav1.ObjectMeta {
		return metav1.ObjectMeta{Namespace: namespace, Name: name}
	}
	roleRef := func(kind, name string) rbacv1.RoleRef {
		return rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: kind, Name: name}
	}
	subject := workloadServiceAccount{name: "runner", namespace: "team"}
	direct := rbacv1.Subject{Kind: "ServiceAccount", Name: "runner", Namespace: "team"}
	group := rbacv1.Subject{Kind: "Group", Name: "system:serviceaccounts:team"}
	user := rbacv1.Subject{Kind: "User", Name: "system:serviceaccount:team:runner"}
	readNamed := rbacv1.PolicyRule{APIGroups: []string{""}, Resources: []string{"pods", "nodes"}, Verbs: []string{"get"}, ResourceNames: []string{"one"}}
	readPods := rbacv1.PolicyRule{APIGroups: []string{""}, Resources: []string{"pods"}, Verbs: []string{"get"}}
	readURL := rbacv1.PolicyRule{NonResourceURLs: []string{"/apis/*"}, Verbs: []string{"get"}}
	readLog := rbacv1.PolicyRule{APIGroups: []string{""}, Resources: []string{"*/log"}, Verbs: []string{"*"}}
	client := kubefake.NewSimpleClientset(
		&rbacv1.ClusterRole{ObjectMeta: meta("", "global"), Rules: []rbacv1.PolicyRule{readNamed, readURL}},
		&rbacv1.ClusterRoleBinding{ObjectMeta: meta("", "global-bind"), RoleRef: roleRef("ClusterRole", "global"), Subjects: []rbacv1.Subject{group}},
		&rbacv1.ClusterRole{ObjectMeta: meta("", "log"), Rules: []rbacv1.PolicyRule{readLog}},
		&rbacv1.RoleBinding{ObjectMeta: meta("other", "log-bind"), RoleRef: roleRef("ClusterRole", "log"), Subjects: []rbacv1.Subject{direct}},
		&rbacv1.RoleBinding{ObjectMeta: meta("other", "log-again"), RoleRef: roleRef("ClusterRole", "log"), Subjects: []rbacv1.Subject{direct}},
		&rbacv1.Role{ObjectMeta: meta("team", "local"), Rules: []rbacv1.PolicyRule{readPods}},
		&rbacv1.RoleBinding{ObjectMeta: meta("team", "local-bind"), RoleRef: roleRef("Role", "local"), Subjects: []rbacv1.Subject{user}},
		&rbacv1.RoleBinding{ObjectMeta: meta("wrong", "not-our-sa"), RoleRef: roleRef("ClusterRole", "missing"), Subjects: []rbacv1.Subject{{Kind: "ServiceAccount", Name: "runner"}}},
	)
	apis := []*metav1.APIResourceList{{GroupVersion: "v1", APIResources: []metav1.APIResource{
		{Name: "pods", Namespaced: true, Verbs: metav1.Verbs{"get", "list"}},
		{Name: "pods/log", Namespaced: true, Verbs: metav1.Verbs{"get"}},
		{Name: "nodes", Verbs: metav1.Verbs{"get"}},
	}}}
	catalog, err := buildRBACTargetCatalog(ctx, nativeDiscovery{lists: apis}, nil, nil)
	require.NoError(t, err)

	check := func(selection workloadRBACSelection, scope rbacTargetScope, sources []string, urls bool) (rbacPermissionsV1, *workloadRBACSnapshot, *rbacProjectionEvidence) {
		resolved, err := resolveWorkloadRBAC(ctx, client.RbacV1(), subject, selection)
		require.NoError(t, err)
		require.Empty(t, resolved.issues)
		view := rbacProjectionView{catalog: &catalog, scope: scope, scoped: true,
			rbacPermissionsParams: rbacPermissionsParams{all: !urls, urls: urls, pageSize: 32}}
		rules, evidence := resolved.projection(sources, selection)
		projected, err := projectRBACPermissionWindow(ctx, "10", rules, view, evidence)
		require.NoError(t, err)
		return projected, resolved, evidence
	}
	client.ClearActions()
	all, snapshot, evidence := check(workloadRBACSelection{scope: workloadRBACAllNamespaces, bindings: []string{""}}, rbacTargetsNamespace, nil, false)
	require.Len(t, snapshot.sources, 4)
	require.Len(t, all.Rows, 2)
	require.Equal(t, "pods", all.Rows[0].Resource)
	require.Contains(t, all.Rows[0].workload.cells, "get")
	require.Zero(t, all.Rows[0].workload.cells["get"])
	require.Equal(t, map[string]int{"ClusterRole//global": 1, "Role/team/local": 0}, all.Rows[0].workload.evidence["get"])
	require.Equal(t, [][]string{{"one"}}, evidence.nameSets)
	require.Equal(t, "pods/log", all.Rows[1].Resource)
	require.Equal(t, map[string]int{"ClusterRole//log": 0}, all.Rows[1].workload.evidence["get"])
	wire, err := all.value(ctx)
	require.NoError(t, err)
	wire = snapshot.value(wire, subject, workloadRBACSelection{}, evidence, false)
	require.Equal(t, rbacStringList([]string{"RoleBinding/other/log-again", "RoleBinding/other/log-bind"}), wire.Map["roleSources"].Map["ClusterRole//log"])
	require.Equal(t, 1, countWorkloadRBACGets(client.Actions(), "clusterroles", "log"), "two bindings of one role still read it once")

	other, _, filtered := check(workloadRBACSelection{scope: workloadRBACNamespace, bindings: []string{"other"}}, rbacTargetsNamespace, []string{"ClusterRole//global"}, false)
	require.Equal(t, []string{"one"}, filtered.nameSets[other.Rows[0].workload.cells["get"]-1])
	require.Empty(t, other.Rows[1].workload.evidence)
	cluster, _, _ := check(workloadRBACSelection{scope: workloadRBACCluster}, rbacTargetsCluster, nil, false)
	require.Len(t, cluster.Rows, 1)
	require.Equal(t, "nodes", cluster.Rows[0].Resource)
	urls, _, _ := check(workloadRBACSelection{scope: workloadRBACCluster}, rbacTargetsCluster, nil, true)
	require.Len(t, urls.URLRows, 1)
	require.Equal(t, map[string]int{"ClusterRole//global": 0}, urls.URLRows[0].workload.evidence["get"])
}

func countWorkloadRBACGets(actions []ktesting.Action, resource, name string) int {
	count := 0
	for _, action := range actions {
		if get, ok := action.(ktesting.GetAction); ok && action.GetResource().Resource == resource && get.GetName() == name {
			count++
		}
	}
	return count
}

func TestWorkloadRBACPartialAllNamespaceReadRetainsLocalEvidence(t *testing.T) {
	subject := workloadServiceAccount{name: "runner", namespace: "team"}
	client := kubefake.NewSimpleClientset(
		&rbacv1.RoleBinding{ObjectMeta: metav1.ObjectMeta{Namespace: "team", Name: "local"}, RoleRef: rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "Role", Name: "read"}, Subjects: []rbacv1.Subject{{Kind: "ServiceAccount", Name: "runner"}}},
		&rbacv1.Role{ObjectMeta: metav1.ObjectMeta{Namespace: "team", Name: "read"}, Rules: []rbacv1.PolicyRule{{APIGroups: []string{""}, Resources: []string{"pods"}, Verbs: []string{"get"}}}},
	)
	client.PrependReactor("list", "rolebindings", func(action ktesting.Action) (bool, runtime.Object, error) {
		if action.GetNamespace() == "" {
			return true, nil, apierrors.NewForbidden(rbacv1.Resource("rolebindings"), "", nil)
		}
		return false, nil, nil
	})
	result, err := resolveWorkloadRBAC(t.Context(), client.RbacV1(), subject, workloadRBACSelection{scope: workloadRBACAllNamespaces, bindings: []string{""}})
	require.NoError(t, err)
	require.Len(t, result.sources, 1)
	require.Equal(t, "team", result.sources[0].binding.namespace)
	require.Equal(t, []workloadRBACIssue{{object: workloadRBACObject{kind: "RoleBinding"}, reason: "forbidden"}}, result.issues)
}

func TestWorkloadRBACSelectionNeverWidensConfiguredScope(t *testing.T) {
	names := []string{"team", "other"}
	configured := resourcev2.QueryScope{{Dimension: "namespace", Match: resourcev2.ScopeOneOf, Values: &names}}
	selected, err := selectWorkloadRBACScope(configured, workloadRBACParams{scope: workloadRBACAllNamespaces}, "team")
	require.NoError(t, err)
	require.True(t, selected.restricted)
	require.Equal(t, []string{"other", "team"}, selected.bindings)
	_, err = selectWorkloadRBACScope(configured, workloadRBACParams{scope: workloadRBACNamespace, namespace: "foreign"}, "team")
	require.Equal(t, "FORBIDDEN", resourcev2.ErrorCode(err))
}

type workloadRBACFixture struct {
	provider *kubernetesProvider
	kube     *kubefake.Clientset
	dynamic  *fake.FakeDynamicClient
	client   *clients.ClientSet
	binding  nativeType
	request  resourcev2.ActionRequest
}

func workloadRBACFixtureRole(namespace string, rules ...rbacv1.PolicyRule) (*rbacv1.Role, *rbacv1.RoleBinding) {
	role := &rbacv1.Role{ObjectMeta: metav1.ObjectMeta{Namespace: namespace, Name: "read"}, Rules: rules}
	binding := &rbacv1.RoleBinding{ObjectMeta: metav1.ObjectMeta{Namespace: namespace, Name: "local"},
		RoleRef:  rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "Role", Name: role.Name},
		Subjects: []rbacv1.Subject{{Kind: "ServiceAccount", Namespace: "team", Name: "runner"}},
	}
	return role, binding
}

func newWorkloadRBACFixture(t testing.TB, objects ...runtime.Object) workloadRBACFixture {
	t.Helper()
	return newWorkloadRBACFixtureWithDiscovery(t, nil, objects...)
}

func newWorkloadRBACFixtureWithDiscovery(t testing.TB, extra []*metav1.APIResourceList, objects ...runtime.Object) workloadRBACFixture {
	t.Helper()
	object := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Namespace: "team", Name: "work", UID: "old", ResourceVersion: "10"},
		Spec: corev1.PodSpec{ServiceAccountName: "runner"}}
	scheme := runtime.NewScheme()
	require.NoError(t, corev1.AddToScheme(scheme))
	kube, dynamic := kubefake.NewSimpleClientset(objects...), fake.NewSimpleDynamicClient(scheme, object)
	client := &clients.ClientSet{KubeClient: kube, DynamicClient: dynamic}
	discovery := nativeDiscovery{lists: append([]*metav1.APIResourceList{{GroupVersion: "v1", APIResources: []metav1.APIResource{
		{Name: "pods", Kind: "Pod", Namespaced: true, Verbs: metav1.Verbs{"get", "list"}},
		{Name: "services", Kind: "Service", Namespaced: true, Verbs: metav1.Verbs{"get", "list"}},
		{Name: "nodes", Kind: "Node", Verbs: metav1.Verbs{"get"}},
	}}}, extra...)}
	bindings, err := buildNativeTypes(t.Context(), discovery)
	require.NoError(t, err)
	targets, err := buildRBACTargetCatalog(t.Context(), discovery, nil, nil)
	require.NoError(t, err)
	native := bindings["k8s:/pods"]
	provider := &kubernetesProvider{catalogs: make(map[string]*nativeCatalogSnapshot)}
	provider.installNativeCatalogLocked("fixture", &nativeCatalogSnapshot{
		generation: &nativeCatalogGeneration{client: client}, rbacTargets: targets,
	})
	t.Cleanup(func() { provider.retireNativeCatalog("fixture", client) })
	uid := string(object.UID)
	request := resourcev2.ActionRequest{
		Route: resourcev2.AccessRoute{Connection: "fixture"}, Action: workloadRBACAction,
		Reference: resourcev2.ResourceReference{Incarnation: &uid, Address: resourcev2.ResourceAddress{
			Provider: "kubernetes", Authority: "fixture", Type: native.Descriptor.Type, ID: object.Name,
			Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: object.Namespace}},
		}},
		Input: resourcev2.Value{Kind: "map", Map: map[string]resourcev2.Value{
			"resourceVersion": workloadRBACString(object.ResourceVersion), "pageSize": {Kind: "int64", Int: "1"},
		}},
	}
	return workloadRBACFixture{provider, kube, dynamic, client, native, request}
}

func (f workloadRBACFixture) read(ctx context.Context) (resourcev2.Value, error) {
	return f.provider.workloadRBACAction(ctx, f.client, f.binding, f.request)
}

func (f workloadRBACFixture) setScope(names ...string) *workloadRBACState {
	p := f.provider
	p.mu.Lock()
	defer p.mu.Unlock()
	previous := p.catalogs[f.request.Route.Connection]
	snapshot := *previous
	snapshot.workloadRBAC = nil
	snapshot.watchScope = resourcev2.QueryScope{{Dimension: "namespace", Match: resourcev2.ScopeOneOf, Values: &names}}
	p.installNativeCatalogLocked(f.request.Route.Connection, &snapshot)
	return snapshot.workloadRBAC
}

func TestWorkloadRBACActionWindowsReuseReadsAndRejectChangedRules(t *testing.T) {
	ctx := t.Context()
	role, binding := workloadRBACFixtureRole("team", rbacv1.PolicyRule{APIGroups: []string{""}, Resources: []string{"pods", "services"}, Verbs: []string{"get"}})
	f := newWorkloadRBACFixture(t, binding, role)
	first, err := f.read(ctx)
	require.NoError(t, err)
	require.NoError(t, resourcev2.ValidateActionOutput(workloadRBACDescriptor(), first))
	require.Len(t, first.Map["rows"].List, 1)
	require.Equal(t, "pods", first.Map["rows"].List[0].Map["resource"].String)
	require.Equal(t, workloadRBACString("team"), first.Map["namespace"])
	require.Equal(t, rbacStringList([]string{"team"}), first.Map["namespaces"])
	next := first.Map["nextCursor"]
	require.NotEmpty(t, next.String)
	require.Len(t, f.kube.Actions(), 3)
	for _, action := range f.kube.Actions() {
		require.Contains(t, []string{"list", "get"}, action.GetVerb())
	}
	f.kube.ClearActions()
	f.request.Input.Map["cursor"] = next
	second, err := f.read(ctx)
	require.NoError(t, err)
	require.Equal(t, "services", second.Map["rows"].List[0].Map["resource"].String)
	require.Empty(t, f.kube.Actions(), "continuation must not list bindings or fetch roles again")

	role.Rules[0].Verbs = []string{"list"}
	require.NoError(t, f.kube.Tracker().Update(rbacv1.SchemeGroupVersion.WithResource("roles"), role, role.Namespace))
	f.provider.catalogs[f.request.Route.Connection].workloadRBAC.revision.Add(1)
	_, err = f.read(ctx)
	require.Equal(t, "RESET_REQUIRED", resourcev2.ErrorCode(err))
}

func TestWorkloadRBACMultiSelectProjectsOnlyChosenBindingEvidence(t *testing.T) {
	ctx := t.Context()
	named, local := workloadRBACFixtureRole("team",
		rbacv1.PolicyRule{APIGroups: []string{""}, Resources: []string{"pods"}, Verbs: []string{"get"}, ResourceNames: []string{"blue"}},
		rbacv1.PolicyRule{APIGroups: []string{""}, Resources: []string{"services"}, Verbs: []string{"get"}},
	)
	omitted, omittedBinding := workloadRBACFixtureRole("team",
		rbacv1.PolicyRule{APIGroups: []string{""}, Resources: []string{"pods"}, Verbs: []string{"get"}},
	)
	omitted.Name, omittedBinding.Name, omittedBinding.RoleRef.Name = "omitted", "omitted", "omitted"
	shared := &rbacv1.ClusterRole{ObjectMeta: metav1.ObjectMeta{Name: "shared"}, Rules: []rbacv1.PolicyRule{
		{APIGroups: []string{"apps", "other.example"}, Resources: []string{"deployments"}, Verbs: []string{"get"}},
	}}
	selected := &rbacv1.RoleBinding{
		ObjectMeta: metav1.ObjectMeta{Namespace: "team", Name: "selected"},
		RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: shared.Name},
		Subjects:   local.Subjects,
	}
	alternate := selected.DeepCopy()
	alternate.Name = "alternate"
	f := newWorkloadRBACFixture(t, named, local, omitted, omittedBinding, shared, selected, alternate)
	input := f.request.Input.Map
	input["groups"] = rbacStringList([]string{"apps", ""})
	input["filters"] = rbacStringList([]string{"limited", "granted"})
	input["search"] = workloadRBACString("p")
	input["source"] = workloadRBACString("RoleBinding/team/selected")
	input["sources"] = rbacStringList([]string{"Role/team/read", "Role/team/read"})
	require.NoError(t, resourcev2.ValidateActionInput(workloadRBACDescriptor(), f.request.Input))
	first, err := f.read(ctx)
	require.NoError(t, err)
	require.Len(t, first.Map["rows"].List, 1)
	pods := first.Map["rows"].List[0].Map
	require.Equal(t, "pods", pods["resource"].String)
	require.Equal(t, map[string]resourcev2.Value{"Role/team/read": {Kind: "int64", Int: "0"}}, pods["evidence"].Map["get"].Map)
	require.Equal(t, []resourcev2.Value{rbacStringList([]string{"blue"})}, first.Map["nameSets"].List)
	require.Equal(t, rbacStringList([]string{"", "apps", "other.example"}), first.Map["groups"])
	require.Len(t, first.Map["sources"].List, 4, "keep the full source picker directory")
	require.NotEmpty(t, first.Map["nextCursor"].String)
	require.Equal(t, 1, countWorkloadRBACGets(f.kube.Actions(), "clusterroles", "shared"))
	require.Len(t, f.kube.Actions(), 5)

	f.kube.ClearActions()
	delete(input, "source")
	input["sources"] = rbacStringList([]string{"Role/team/read", "RoleBinding/team/selected"})
	input["cursor"] = first.Map["nextCursor"]
	second, err := f.read(ctx)
	require.NoError(t, err)
	require.Len(t, second.Map["rows"].List, 1)
	deployments := second.Map["rows"].List[0].Map
	require.Equal(t, "apps", deployments["group"].String)
	require.Equal(t, "deployments", deployments["resource"].String)
	require.Equal(t, map[string]resourcev2.Value{"ClusterRole//shared": {Kind: "null"}}, deployments["evidence"].Map["get"].Map)
	require.Equal(t, rbacStringList([]string{"RoleBinding/team/selected"}), second.Map["roleSources"].Map["ClusterRole//shared"])
	require.Empty(t, second.Map["nextCursor"].String)

	input["sources"] = rbacStringList([]string{"Role/team/read", "RoleBinding/team/alternate"})
	_, err = f.read(ctx)
	require.Equal(t, "RESET_REQUIRED", resourcev2.ErrorCode(err))
	delete(input, "cursor")
	changed, err := f.read(ctx)
	require.NoError(t, err)
	require.Equal(t, rbacStringList([]string{"RoleBinding/team/alternate"}), changed.Map["roleSources"].Map["ClusterRole//shared"])
	require.Empty(t, f.kube.Actions(), "query variants reuse the same bounded subject and scope observation")
}

func TestWorkloadRBACNamespaceSetFencesCacheAndCursor(t *testing.T) {
	ctx := t.Context()
	rule := rbacv1.PolicyRule{APIGroups: []string{""}, Resources: []string{"pods", "services"}, Verbs: []string{"get"}}
	role, binding := workloadRBACFixtureRole("team", rule)
	f := newWorkloadRBACFixture(t, role, binding)
	f.setScope("quiet", "team", "other")
	f.request.Input.Map["scope"] = workloadRBACString(string(workloadRBACNamespaces))
	f.request.Input.Map["namespaces"] = rbacStringList([]string{"team", "other", "team"})
	f.request.Input.Map["groups"] = rbacStringList([]string{"", "apps"})
	f.request.Input.Map["filters"] = rbacStringList([]string{"granted", "available"})
	f.request.Input.Map["sources"] = rbacStringList([]string{"Role/team/read", "RoleBinding/team/local"})
	require.NoError(t, resourcev2.ValidateActionInput(workloadRBACDescriptor(), f.request.Input))
	first, err := f.read(ctx)
	require.NoError(t, err)
	require.NoError(t, resourcev2.ValidateActionOutput(workloadRBACDescriptor(), first))
	require.Equal(t, workloadRBACString(""), first.Map["namespace"])
	require.Equal(t, rbacStringList([]string{"other", "team"}), first.Map["namespaces"])
	require.NotEmpty(t, first.Map["nextCursor"].String)
	listed := func() []string {
		var names []string
		for _, action := range f.kube.Actions() {
			if action.Matches("list", "rolebindings") {
				names = append(names, action.GetNamespace())
			}
		}
		return names
	}
	require.Equal(t, []string{"other", "team"}, listed())

	f.kube.ClearActions()
	f.request.Input.Map["cursor"] = first.Map["nextCursor"]
	f.request.Input.Map["namespaces"] = rbacStringList([]string{"other", "team"})
	second, err := f.read(ctx)
	require.NoError(t, err)
	require.Equal(t, "services", second.Map["rows"].List[0].Map["resource"].String)
	require.Empty(t, f.kube.Actions(), "the canonical set must share its observation and cursor")

	f.request.Input.Map["namespaces"] = rbacStringList([]string{"team", "quiet"})
	_, err = f.read(ctx)
	require.Equal(t, "RESET_REQUIRED", resourcev2.ErrorCode(err))
	require.Equal(t, []string{"quiet", "team"}, listed())
	delete(f.request.Input.Map, "cursor")
	changed, err := f.read(ctx)
	require.NoError(t, err)
	require.Equal(t, first.Map["rulesRevision"], changed.Map["rulesRevision"], "same evidence must not allow a different selection to reuse a cursor")

	f.setScope("team", "other")
	f.kube.ClearActions()
	f.dynamic.ClearActions()
	f.request.Input.Map["cursor"] = changed.Map["nextCursor"]
	_, err = f.read(ctx)
	require.Equal(t, "FORBIDDEN", resourcev2.ErrorCode(err))
	require.Empty(t, f.kube.Actions())
	require.Empty(t, f.dynamic.Actions())
}

func TestWorkloadRBACNamespaceSetDoesNotImplicitlySelectAll(t *testing.T) {
	f := newWorkloadRBACFixture(t)
	f.setScope("team", "other")
	set := rbacStringList([]string{"other", "team"})
	for _, tc := range []struct {
		name, code string
		params     map[string]resourcev2.Value
	}{
		{"omitted-scope", "INVALID_REQUEST", map[string]resourcev2.Value{"namespaces": set}},
		{"omitted-set", "INVALID_REQUEST", map[string]resourcev2.Value{"scope": workloadRBACString("namespaces")}},
		{"empty-set", "INVALID_REQUEST", map[string]resourcev2.Value{"scope": workloadRBACString("namespaces"), "namespaces": rbacStringList(nil)}},
		{"empty-member", "INVALID_REQUEST", map[string]resourcev2.Value{"scope": workloadRBACString("namespaces"), "namespaces": rbacStringList([]string{"team", ""})}},
		{"wildcard-member", "INVALID_REQUEST", map[string]resourcev2.Value{"scope": workloadRBACString("namespaces"), "namespaces": rbacStringList([]string{"*"})}},
		{"non-string-member", "INVALID_REQUEST", map[string]resourcev2.Value{"scope": workloadRBACString("namespaces"), "namespaces": {Kind: "list", List: []resourcev2.Value{{Kind: "null"}}}}},
		{"ambiguous-set", "INVALID_REQUEST", map[string]resourcev2.Value{"scope": workloadRBACString("namespaces"), "namespaces": set, "namespace": workloadRBACString("")}},
		{"all-with-set", "INVALID_REQUEST", map[string]resourcev2.Value{"scope": workloadRBACString("all-namespaces"), "namespaces": set}},
		{"cluster-with-set", "INVALID_REQUEST", map[string]resourcev2.Value{"scope": workloadRBACString("cluster"), "namespaces": set}},
		{"foreign-namespace", "FORBIDDEN", map[string]resourcev2.Value{"scope": workloadRBACString("namespaces"), "namespaces": rbacStringList([]string{"team", "foreign"})}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tc.params["resourceVersion"] = workloadRBACString("10")
			request := f.request
			request.Input.Map = tc.params
			_, err := f.provider.workloadRBACAction(t.Context(), f.client, f.binding, request)
			require.Equal(t, tc.code, resourcev2.ErrorCode(err))
			require.Empty(t, f.kube.Actions())
			require.Empty(t, f.dynamic.Actions())
		})
	}
}

func TestWorkloadRBACNamespaceListBudgetDoesNotUseWatchCap(t *testing.T) {
	names := make([]string, workloadRBACListPages+1)
	for i := range names {
		names[i] = "team-" + strconv.Itoa(100+i)
	}
	role, binding := workloadRBACFixtureRole(names[workloadRBACNamespaceWatches], rbacv1.PolicyRule{
		APIGroups: []string{""}, Resources: []string{"pods"}, Verbs: []string{"get"},
	})
	f := newWorkloadRBACFixture(t, role, binding)
	f.request.Input.Map["scope"] = workloadRBACString(string(workloadRBACNamespaces))
	f.request.Input.Map["namespaces"] = rbacStringList(names)
	window, err := f.read(t.Context())
	require.NoError(t, err)
	require.Equal(t, rbacStringList(names), window.Map["namespaces"])
	require.Len(t, window.Map["issues"].List, 1)
	require.Equal(t, "limit", window.Map["issues"].List[0].Map["reason"].String)
	require.Len(t, window.Map["rows"].List, 1, "a namespace beyond the watch cap can still contribute grants")
	require.Equal(t, "1", window.Map["rows"].List[0].Map["coverage"].Map["get"].Int)
	var listed []string
	for _, action := range f.kube.Actions() {
		if action.Matches("list", "rolebindings") {
			listed = append(listed, action.GetNamespace())
		}
	}
	require.Equal(t, names[:workloadRBACListPages], listed, "degrade rather than widen the selection to an all-namespace list")
}

func TestWorkloadRBACScopeChangeRejectsOldEvidenceAndCursors(t *testing.T) {
	for _, foreignGrant := range []bool{false, true} {
		name := "same-evidence"
		if foreignGrant {
			name = "retired-evidence"
		}
		t.Run(name, func(t *testing.T) {
			rule := rbacv1.PolicyRule{APIGroups: []string{""}, Resources: []string{"pods", "services"}, Verbs: []string{"get"}}
			role, binding := workloadRBACFixtureRole("team", rule)
			var objects []runtime.Object
			objects = append(objects, role, binding)
			if foreignGrant {
				extra, ref := workloadRBACFixtureRole("other", rule)
				objects = append(objects, extra, ref)
			}
			f := newWorkloadRBACFixture(t, objects...)
			f.setScope("other", "team")
			f.request.Input.Map["scope"] = workloadRBACString(string(workloadRBACAllNamespaces))
			initial, err := f.read(t.Context())
			require.NoError(t, err)
			require.NotEmpty(t, initial.Map["nextCursor"].String)
			f.setScope("team")
			f.kube.ClearActions()
			f.request.Input.Map["cursor"] = initial.Map["nextCursor"]
			_, err = f.read(t.Context())
			require.Equal(t, "RESET_REQUIRED", resourcev2.ErrorCode(err))
			delete(f.request.Input.Map, "cursor")
			current, err := f.read(t.Context())
			require.NoError(t, err)
			require.Equal(t, rbacStringList([]string{"team"}), current.Map["namespaceBounds"])
			require.Len(t, current.Map["sources"].List, 1)
			for _, action := range f.kube.Actions() {
				require.NotEqual(t, "other", action.GetNamespace())
			}
			if !foreignGrant {
				require.Equal(t, initial.Map["rulesRevision"], current.Map["rulesRevision"],
					"the scope fence must not depend on role content changing")
			}
		})
	}
}

func TestWorkloadRBACRejectsRoleReadCrossingInvalidation(t *testing.T) {
	for _, reason := range []string{"scope-change", "watch-event"} {
		t.Run(reason, func(t *testing.T) {
			role, binding := workloadRBACFixtureRole("team", rbacv1.PolicyRule{APIGroups: []string{""}, Resources: []string{"pods"}, Verbs: []string{"get"}})
			f := newWorkloadRBACFixture(t, role, binding)
			state := f.setScope("other", "team")
			ctx, cancel := context.WithTimeout(t.Context(), time.Second)
			defer cancel()
			held, release := make(chan struct{}), make(chan struct{})
			f.kube.PrependReactor("get", "roles", func(ktesting.Action) (bool, runtime.Object, error) {
				close(held)
				select {
				case <-release:
				case <-ctx.Done():
				}
				return false, nil, nil
			})
			done := make(chan error, 1)
			go func() {
				_, err := f.read(ctx)
				done <- err
			}()
			receiveNativeCatalogWatch(t, ctx, held)
			if reason == "scope-change" {
				f.setScope("team")
			} else {
				state.revision.Add(1)
			}
			close(release)
			require.Equal(t, "RESET_REQUIRED", resourcev2.ErrorCode(receiveNativeCatalogWatch(t, ctx, done)))
		})
	}
}

func TestWorkloadRBACMalformedCursorDoesNotReadKubernetes(t *testing.T) {
	f := newWorkloadRBACFixture(t)
	f.request.Input.Map["cursor"] = workloadRBACString("not-a-cursor")
	_, err := f.read(t.Context())
	require.Equal(t, "INVALID_REQUEST", resourcev2.ErrorCode(err))
	require.Empty(t, f.dynamic.Actions())
	require.Empty(t, f.kube.Actions())
}

func TestWorkloadRBACDeclaresUnknownScopeWithoutMisclassifyingKnownTargets(t *testing.T) {
	role, binding := workloadRBACFixtureRole("team", rbacv1.PolicyRule{APIGroups: []string{""}, Resources: []string{"forgotten", "nodes"}, Verbs: []string{"get"}})
	f := newWorkloadRBACFixture(t, role, binding)
	found, err := f.read(t.Context())
	require.NoError(t, err)
	require.Len(t, found.Map["rows"].List, 1)
	unknown := found.Map["rows"].List[0].Map
	require.Equal(t, "forgotten", unknown["resource"].String)
	require.True(t, unknown["scopeUnknown"].Bool)
	require.Equal(t, "null", unknown["cells"].Map["get"].Kind)
	require.Empty(t, found.Map["nextCursor"].String, "known cluster resources must not appear in namespace scope")
	f.request.Input.Map["scope"] = workloadRBACString(string(workloadRBACCluster))
	cluster, err := f.read(t.Context())
	require.NoError(t, err)
	require.Empty(t, cluster.Map["rows"].List, "namespace bindings cannot grant cluster-scoped requests")
}

func TestWorkloadRBACLimitedFilterKeepsLimitsInAnotherNamespace(t *testing.T) {
	rule := rbacv1.PolicyRule{APIGroups: []string{""}, Resources: []string{"pods"}, Verbs: []string{"get"}}
	full, local := workloadRBACFixtureRole("team", rule)
	rule.ResourceNames = []string{"one"}
	limited, remote := workloadRBACFixtureRole("other", rule)
	f := newWorkloadRBACFixture(t, full, local, limited, remote)
	f.request.Input.Map["scope"] = workloadRBACString(string(workloadRBACAllNamespaces))
	f.request.Input.Map["filter"] = workloadRBACString("limited")
	window, err := f.read(t.Context())
	require.NoError(t, err)
	require.Len(t, window.Map["rows"].List, 1)
	row := window.Map["rows"].List[0].Map
	require.Equal(t, "null", row["evidence"].Map["get"].Map["Role/team/read"].Kind)
	require.Equal(t, "0", row["evidence"].Map["get"].Map["Role/other/read"].Int)
	f.request.Input.Map["scope"] = workloadRBACString(string(workloadRBACNamespace))
	localWindow, err := f.read(t.Context())
	require.NoError(t, err)
	require.Empty(t, localWindow.Map["rows"].List)
}

func TestWorkloadRBACNamespaceSetCombinesLocalGrantsAndKeepsAttribution(t *testing.T) {
	pods := func(verbs, names []string) rbacv1.PolicyRule {
		return rbacv1.PolicyRule{APIGroups: []string{""}, Resources: []string{"pods"}, Verbs: verbs, ResourceNames: names}
	}
	team, teamBinding := workloadRBACFixtureRole("team",
		pods([]string{"delete", "update", "watch"}, nil),
		pods([]string{"list", "patch"}, []string{"team-pod"}),
		pods([]string{"create"}, []string{""}),
	)
	other, otherBinding := workloadRBACFixtureRole("other",
		pods([]string{"delete"}, nil),
		pods([]string{"list", "update"}, []string{"other-pod"}),
		pods([]string{"create"}, []string{""}),
	)
	shared := &rbacv1.ClusterRole{ObjectMeta: metav1.ObjectMeta{Name: "shared"}, Rules: []rbacv1.PolicyRule{pods([]string{"get"}, nil)}}
	localShared := teamBinding.DeepCopy()
	localShared.Name = "shared"
	localShared.RoleRef.Kind, localShared.RoleRef.Name = "ClusterRole", shared.Name
	remoteShared := localShared.DeepCopy()
	remoteShared.Namespace = "other"
	wide := &rbacv1.ClusterRole{ObjectMeta: metav1.ObjectMeta{Name: "wide"}, Rules: []rbacv1.PolicyRule{pods([]string{"delete"}, []string{"any-pod"})}}
	wideBinding := &rbacv1.ClusterRoleBinding{
		ObjectMeta: metav1.ObjectMeta{Name: "wide"}, Subjects: teamBinding.Subjects,
		RoleRef: rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: wide.Name},
	}
	f := newWorkloadRBACFixture(t, team, teamBinding, other, otherBinding, shared, localShared, remoteShared, wide, wideBinding)
	f.request.Input.Map["scope"] = workloadRBACString(string(workloadRBACNamespaces))
	f.request.Input.Map["namespaces"] = rbacStringList([]string{"team", "other"})
	window, err := f.read(t.Context())
	require.NoError(t, err)
	require.Len(t, window.Map["rows"].List, 1)
	row := window.Map["rows"].List[0].Map
	require.Equal(t, map[string]resourcev2.Value{
		"list": {Kind: "int64", Int: "2"}, "patch": {Kind: "int64", Int: "3"},
		"update": {Kind: "int64", Int: "2"}, "watch": {Kind: "int64", Int: "1"},
	}, row["coverage"].Map)
	require.Equal(t, "null", row["cells"].Map["create"].Kind, "the nameless create grant applies in both namespaces")
	require.Equal(t, "null", row["cells"].Map["delete"].Kind, "local unrestricted roles dominate a cluster-wide named grant")
	require.Equal(t, "null", row["cells"].Map["get"].Kind, "the same role in two local bindings covers both selections")
	require.Equal(t, "null", row["cells"].Map["update"].Kind, "the aggregate token alone cannot describe coverage")
	require.Equal(t, rbacStringList([]string{"RoleBinding/other/shared", "RoleBinding/team/shared"}), window.Map["roleSources"].Map["ClusterRole//shared"])
	require.Equal(t, 1, countWorkloadRBACGets(f.kube.Actions(), "clusterroles", "shared"))
	require.Equal(t, "null", row["evidence"].Map["delete"].Map["Role/team/read"].Kind)
	named := row["evidence"].Map["delete"].Map["ClusterRole//wide"]
	require.Equal(t, "int64", named.Kind)
	ref, err := strconv.Atoi(named.Int)
	require.NoError(t, err)
	require.Equal(t, rbacStringList([]string{"any-pod"}), window.Map["nameSets"].List[ref])

	f.request.Input.Map["source"] = workloadRBACString("RoleBinding/team/shared")
	filtered, err := f.read(t.Context())
	require.NoError(t, err)
	require.Equal(t, "1", filtered.Map["rows"].List[0].Map["coverage"].Map["get"].Int)
	require.Equal(t, rbacStringList([]string{"RoleBinding/team/shared"}), filtered.Map["roleSources"].Map["ClusterRole//shared"])

	delete(f.request.Input.Map, "source")
	delete(f.request.Input.Map, "namespaces")
	f.request.Input.Map["scope"] = workloadRBACString(string(workloadRBACAllNamespaces))
	all, err := f.read(t.Context())
	require.NoError(t, err)
	require.Equal(t, rbacStringList(nil), all.Map["namespaces"])
	coverage := all.Map["rows"].List[0].Map["coverage"].Map
	require.Equal(t, "2", coverage["delete"].Int, "a global named grant is not made unrestricted in every namespace")
	require.Equal(t, "1", coverage["get"].Int, "a ClusterRole used by local bindings alone does not cover every namespace")
}

func TestWorkloadRBACNamespaceSetLimitedFilterMatchesEffectiveCoverage(t *testing.T) {
	get := rbacv1.PolicyRule{APIGroups: []string{""}, Resources: []string{"pods"}, Verbs: []string{"get"}}
	wildcard := rbacv1.PolicyRule{APIGroups: []string{""}, Resources: []string{"pods"}, Verbs: []string{"*"}}
	named := rbacv1.PolicyRule{APIGroups: []string{""}, Resources: []string{"pods", "services"}, Verbs: []string{"get"}, ResourceNames: []string{"one"}}
	team, teamBinding := workloadRBACFixtureRole("team", get, named)
	other, otherBinding := workloadRBACFixtureRole("other", wildcard, named)
	f := newWorkloadRBACFixture(t, team, teamBinding, other, otherBinding)
	f.request.Input.Map["scope"] = workloadRBACString(string(workloadRBACNamespaces))
	f.request.Input.Map["namespaces"] = rbacStringList([]string{"team", "other"})
	f.request.Input.Map["filter"] = workloadRBACString("limited")
	window, err := f.read(t.Context())
	require.NoError(t, err)
	require.Len(t, window.Map["rows"].List, 1)
	row := window.Map["rows"].List[0].Map
	require.Equal(t, "services", row["resource"].String, "the name-limited calls on pods are dominated in each namespace")
	require.Equal(t, "2", row["coverage"].Map["get"].Int)
	require.Empty(t, window.Map["nextCursor"].String)
}

func TestWorkloadRBACNamespaceSetKeepsEvidenceWhenAnotherNamespaceIsUnreadable(t *testing.T) {
	role, binding := workloadRBACFixtureRole("team", rbacv1.PolicyRule{APIGroups: []string{""}, Resources: []string{"pods"}, Verbs: []string{"get"}})
	f := newWorkloadRBACFixture(t, role, binding)
	f.kube.PrependReactor("list", "rolebindings", func(action ktesting.Action) (bool, runtime.Object, error) {
		if action.GetNamespace() == "other" {
			return true, nil, apierrors.NewForbidden(rbacv1.Resource("rolebindings"), "", nil)
		}
		return false, nil, nil
	})
	f.request.Input.Map["scope"] = workloadRBACString(string(workloadRBACNamespaces))
	f.request.Input.Map["namespaces"] = rbacStringList([]string{"team", "other"})
	window, err := f.read(t.Context())
	require.NoError(t, err)
	require.Len(t, window.Map["issues"].List, 1)
	issue := window.Map["issues"].List[0].Map
	require.Equal(t, "other", issue["namespace"].String)
	require.Equal(t, "forbidden", issue["reason"].String)
	require.Len(t, window.Map["rows"].List, 1)
	row := window.Map["rows"].List[0].Map
	require.Equal(t, "1", row["coverage"].Map["get"].Int)
	require.Equal(t, "null", row["evidence"].Map["get"].Map["Role/team/read"].Kind)
}

func TestWorkloadRBACNamelessRequestsMatchEmptyResourceName(t *testing.T) {
	rule := rbacv1.PolicyRule{APIGroups: []string{""}, Resources: []string{"pods"}, ResourceNames: []string{""},
		Verbs: []string{"create", "deletecollection", "get", "list", "watch"}}
	role, binding := workloadRBACFixtureRole("team", rule)
	f := newWorkloadRBACFixture(t, role, binding)
	window, err := f.read(t.Context())
	require.NoError(t, err)
	cells := window.Map["rows"].List[0].Map["cells"].Map
	require.Equal(t, "null", cells["create"].Kind)
	require.Equal(t, "null", cells["deletecollection"].Kind)
	require.NotContains(t, cells, "get")
	require.Equal(t, "0", cells["list"].Int)
	require.Equal(t, "0", cells["watch"].Int)
	require.Equal(t, []resourcev2.Value{rbacStringList([]string{""})}, window.Map["nameSets"].List)
}

func TestWorkloadRBACEvidenceSharesNamesAcrossBindingsAndCells(t *testing.T) {
	names := make([]string, 5_000)
	for i := range names {
		names[i] = "example-" + strconv.Itoa(i)
	}
	role, binding := workloadRBACFixtureRole("team", rbacv1.PolicyRule{
		APIGroups: []string{""}, Resources: []string{"pods"}, Verbs: []string{"get", "list"}, ResourceNames: names,
	})
	objects := []runtime.Object{role}
	for i := range 64 {
		alias := binding.DeepCopy()
		alias.Name = "binding-" + strconv.Itoa(i)
		objects = append(objects, alias)
	}
	f := newWorkloadRBACFixture(t, objects...)
	window, err := f.read(t.Context())
	require.NoError(t, err)
	require.NoError(t, resourcev2.ValidateActionOutput(workloadRBACDescriptor(), window))
	require.Len(t, window.Map["nameSets"].List, 1)
	require.Len(t, window.Map["nameSets"].List[0].List, len(names))
	require.Len(t, window.Map["roleSources"].Map["Role/team/read"].List, 64)
	row := window.Map["rows"].List[0].Map
	for _, verb := range []string{"get", "list"} {
		require.Equal(t, "0", row["cells"].Map[verb].Int)
		require.Equal(t, "0", row["evidence"].Map[verb].Map["Role/team/read"].Int)
	}
}

func startWorkloadRBACWatchController(t *testing.T, provider *kubernetesProvider, client *clients.ClientSet, connectionID string) *resourcev2.Controller[clients.ClientSet] {
	t.Helper()
	provider.catalogs[connectionID].generation.metadata.observed = true
	connection := sdktypes.Connection{ID: connectionID, Name: "Fixture"}
	controller, err := resourcev2.NewController(resourcev2.Config[clients.ClientSet]{
		Catalog: provider.catalog, ConnectionMetadata: provider.connectionMetadataFacts,
		Lifecycle: &resourcev2.Lifecycle[clients.ClientSet]{
			LoadConnections: func(context.Context) ([]sdktypes.Connection, error) { return []sdktypes.Connection{connection}, nil },
			CreateClient:    func(context.Context, sdktypes.Connection) (*clients.ClientSet, error) { return client, nil },
			DestroyClient:   func(context.Context, *clients.ClientSet) error { return nil },
		},
	})
	require.NoError(t, err)
	provider.Controller = controller
	t.Cleanup(func() { require.NoError(t, controller.Close()) })
	_, err = controller.LoadConnections(t.Context())
	require.NoError(t, err)
	_, err = controller.StartConnection(t.Context(), connection.ID)
	require.NoError(t, err)
	return controller
}

func TestWorkloadRBACWatchActionFencesStartupAndRevocation(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx := t.Context()
		role, binding := workloadRBACFixtureRole("team", rbacv1.PolicyRule{APIGroups: []string{""}, Resources: []string{"pods"}, Verbs: []string{"get"}})
		f := newWorkloadRBACFixture(t, role, binding)
		meta := metadatafake.NewSimpleMetadataClient(runtime.NewScheme())
		bindingWatch := watch.NewRaceFreeFake()
		firstBindingWatch := watch.NewRaceFreeFake()
		reopened := false
		meta.PrependWatchReactor("*", func(action ktesting.Action) (bool, watch.Interface, error) {
			if action.GetNamespace() == "team" && action.GetResource().Resource == "rolebindings" {
				if !reopened {
					reopened = true
					return true, firstBindingWatch, nil
				}
				return true, bindingWatch, nil
			}
			return true, watch.NewRaceFreeFake(), nil
		})
		f.client.MetadataClient = meta
		connection := f.request.Route.Connection
		controller := startWorkloadRBACWatchController(t, f.provider, f.client, connection)
		before, err := controller.RefreshConnectionMetadata(ctx, connection)
		require.NoError(t, err)

		started := time.Now()
		cold, err := f.read(ctx)
		require.NoError(t, err)
		require.Equal(t, time.Duration(0), time.Since(started), "first watch must not wait for an optional bookmark")
		require.False(t, cold.Map["watchIncomplete"].Bool)
		require.Contains(t, cold.Map["rows"].List[0].Map["cells"].Map, "get")
		stamp := cold.Map["watchRevision"].String
		require.NotEqual(t, before.Entries[FactWorkloadRBACRevision].Value, stamp)
		time.Sleep(workloadRBACPublishDelay)
		synctest.Wait()
		armed, err := controller.GetConnectionMetadata(ctx, connection)
		require.NoError(t, err)
		require.Equal(t, stamp, armed.Entries[FactWorkloadRBACRevision].Value, "delayed first publication must not invalidate the covered read")

		f.kube.ClearActions()
		f.request.Input.Map["cursor"] = cold.Map["nextCursor"]
		warm, err := f.read(ctx)
		require.NoError(t, err)
		require.Equal(t, stamp, warm.Map["watchRevision"].String)
		require.Empty(t, f.kube.Actions(), "warm continuation must reuse its read")
		require.Len(t, meta.Actions(), 4, "workload continuations must reuse the four existing watches")
		delete(f.request.Input.Map, "cursor")

		firstBindingWatch.Stop() // No event gave this stream a resume version.
		synctest.Wait()
		time.Sleep(nativeCatalogRefreshInterval)
		synctest.Wait()
		afterGap, err := f.read(ctx)
		require.NoError(t, err)
		require.False(t, afterGap.Map["watchIncomplete"].Bool)
		require.Equal(t, cold.Map["rulesRevision"], afterGap.Map["rulesRevision"])
		require.NotEqual(t, stamp, afterGap.Map["watchRevision"].String, "a new empty-version watch still invalidates the gap without a health transition")

		resolving, resume := make(chan struct{}), make(chan struct{})
		f.kube.PrependReactor("get", "roles", func(ktesting.Action) (bool, runtime.Object, error) {
			close(resolving)
			<-resume
			return false, nil, nil
		})
		f.request.Input.Map["refresh"] = resourcev2.Value{Kind: "bool", Bool: true}
		pending := make(chan error, 1)
		go func() { _, err := f.read(ctx); pending <- err }()
		<-resolving
		revokeErr := f.kube.Tracker().Delete(rbacv1.SchemeGroupVersion.WithResource("rolebindings"), binding.Namespace, binding.Name)
		bindingWatch.Delete(&metav1.PartialObjectMetadata{ObjectMeta: metav1.ObjectMeta{Name: binding.Name, ResourceVersion: "12"}})
		synctest.Wait()
		close(resume)
		require.NoError(t, revokeErr)
		require.Equal(t, "RESET_REQUIRED", resourcev2.ErrorCode(<-pending), "a revocation racing the read must invalidate it")

		delete(f.request.Input.Map, "refresh")
		revoked, err := f.read(ctx)
		require.NoError(t, err)
		require.Empty(t, revoked.Map["rows"].List)
		require.NotEqual(t, stamp, revoked.Map["watchRevision"].String)
		bindingWatch.Error(&metav1.Status{Status: metav1.StatusFailure, Reason: metav1.StatusReasonForbidden, Code: 403})
		synctest.Wait()
		unwatched, err := f.read(ctx)
		require.NoError(t, err)
		require.True(t, unwatched.Map["watchIncomplete"].Bool)
		require.NotEqual(t, revoked.Map["watchRevision"], unwatched.Map["watchRevision"], "watch health loss must invalidate the observation")
	})
}

type workloadRBACWatchTestClient struct {
	metadata.ResourceInterface
	resource, namespace string
	open                func(context.Context, string) (watch.Interface, error)
}

func (c workloadRBACWatchTestClient) Resource(resource schema.GroupVersionResource) metadata.Getter {
	c.resource = resource.Resource
	return c
}

func (c workloadRBACWatchTestClient) Namespace(namespace string) metadata.ResourceInterface {
	c.namespace = namespace
	return c
}

func (c workloadRBACWatchTestClient) Watch(ctx context.Context, _ metav1.ListOptions) (watch.Interface, error) {
	return c.open(ctx, c.namespace+"/"+c.resource)
}

func TestWorkloadRBACWatchActionBoundsLateFirstAttempts(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx := t.Context()
		role, binding := workloadRBACFixtureRole("team", rbacv1.PolicyRule{APIGroups: []string{""}, Resources: []string{"pods"}, Verbs: []string{"get"}})
		f := newWorkloadRBACFixture(t, role, binding)
		gate := make(chan struct{})
		attempted := make(chan string, 4)
		f.client.MetadataClient = workloadRBACWatchTestClient{open: func(ctx context.Context, key string) (watch.Interface, error) {
			attempted <- key
			switch key {
			case "team/roles", "/clusterroles":
				select {
				case <-gate:
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			case "team/rolebindings":
				return nil, apierrors.NewForbidden(rbacv1.Resource("rolebindings"), "", nil)
			}
			return watch.NewRaceFreeFake(), nil
		}}
		startWorkloadRBACWatchController(t, f.provider, f.client, f.request.Route.Connection)

		started := time.Now()
		first, err := f.read(ctx)
		require.NoError(t, err)
		require.Equal(t, workloadRBACWatchStartBudget, time.Since(started), "parallel attempts share one startup deadline")
		require.True(t, first.Map["watchIncomplete"].Bool)
		require.Contains(t, first.Map["rows"].List[0].Map["cells"].Map, "get", "a slow or refused watch must not drop readable grants")

		warm, err := f.read(ctx)
		require.NoError(t, err)
		require.Equal(t, workloadRBACWatchStartBudget, time.Since(started), "another read must not wait again")
		require.Equal(t, first.Map["watchRevision"], warm.Map["watchRevision"])

		close(gate)
		synctest.Wait()
		late, err := f.read(ctx)
		require.NoError(t, err)
		require.NotEqual(t, first.Map["watchRevision"], late.Map["watchRevision"], "a watch that opened after the read must invalidate the gap")
		require.True(t, late.Map["watchIncomplete"].Bool, "the forbidden stream still lacks live coverage")
		require.Len(t, attempted, 4)
	})
}

func TestWorkloadRBACWatchActionDoesNotSpeculateOnWideFallback(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx := t.Context()
		role, binding := workloadRBACFixtureRole("team", rbacv1.PolicyRule{APIGroups: []string{""}, Resources: []string{"pods"}, Verbs: []string{"get"}})
		f := newWorkloadRBACFixture(t, role, binding)
		f.request.Input.Map["scope"] = workloadRBACString(string(workloadRBACAllNamespaces))
		f.kube.PrependReactor("list", "rolebindings", func(action ktesting.Action) (bool, runtime.Object, error) {
			if action.GetNamespace() == "" {
				return true, nil, apierrors.NewForbidden(rbacv1.Resource("rolebindings"), "", nil)
			}
			return false, nil, nil
		})
		attempted := make(chan string, 6)
		gate := make(chan struct{})
		f.client.MetadataClient = workloadRBACWatchTestClient{open: func(ctx context.Context, key string) (watch.Interface, error) {
			attempted <- key
			if key == "team/roles" || key == "team/rolebindings" {
				select {
				case <-gate:
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			}
			return watch.NewRaceFreeFake(), nil
		}}
		startWorkloadRBACWatchController(t, f.provider, f.client, f.request.Route.Connection)

		first, err := f.read(ctx)
		require.NoError(t, err)
		require.True(t, first.Map["watchIncomplete"].Bool)
		require.Contains(t, first.Map["rows"].List[0].Map["cells"].Map, "get")
		require.Equal(t, "forbidden", first.Map["issues"].List[0].Map["reason"].String)
		synctest.Wait()
		require.Len(t, attempted, 4)
		names := make([]string, 0, len(attempted))
		for len(attempted) != 0 {
			names = append(names, <-attempted)
		}
		require.ElementsMatch(t, []string{"/clusterroles", "/clusterrolebindings", "team/roles", "team/rolebindings"}, names)
		close(gate)
		synctest.Wait()
		local, err := f.read(ctx)
		require.NoError(t, err)
		require.False(t, local.Map["watchIncomplete"].Bool)
		require.NotEqual(t, first.Map["watchRevision"], local.Map["watchRevision"])
	})
}

func TestWorkloadRBACWatchSharesStreamsAndPublishesChanges(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx := t.Context()
		meta := metadatafake.NewSimpleMetadataClient(runtime.NewScheme())
		type openedWatch struct {
			key    string
			stream *watch.RaceFreeFakeWatcher
		}
		opened := make(chan openedWatch, 2*(workloadRBACNamespaceWatches+1))
		meta.PrependWatchReactor("*", func(action ktesting.Action) (bool, watch.Interface, error) {
			stream := watch.NewRaceFreeFake()
			opened <- openedWatch{key: action.GetNamespace() + "/" + action.GetResource().Resource, stream: stream}
			return true, stream, nil
		})
		client := &clients.ClientSet{MetadataClient: meta}
		generation := &nativeCatalogGeneration{client: client}
		connection := sdktypes.Connection{ID: "fixture", Name: "Fixture"}
		route := resourcev2.AccessRoute{Connection: connection.ID}
		provider := &kubernetesProvider{catalogs: make(map[string]*nativeCatalogSnapshot)}
		provider.installNativeCatalogLocked(connection.ID, &nativeCatalogSnapshot{generation: generation})
		state := provider.catalogs[connection.ID].workloadRBAC
		defer state.retire()
		controller := startWorkloadRBACWatchController(t, provider, client, connection.ID)
		before, err := controller.RefreshConnectionMetadata(ctx, connection.ID)
		require.NoError(t, err)
		namespaces := make([]string, workloadRBACNamespaceWatches+1)
		for i := range namespaces {
			namespaces[i] = "team-" + strconv.Itoa(i)
		}
		scope := workloadRBACSelection{scope: workloadRBACNamespaces, bindings: namespaces}
		subject := workloadServiceAccount{name: "runner", namespace: "team"}
		observation := &workloadRBACSnapshot{}
		incomplete, _ := provider.watchWorkloadRBAC(ctx, route, generation, state, scope, observation, subject)
		require.True(t, incomplete)
		streams := make(map[string]*watch.RaceFreeFakeWatcher)
		for range 2 * (workloadRBACNamespaceWatches + 1) {
			started := <-opened
			streams[started.key] = started.stream
		}
		require.Contains(t, streams, "/clusterroles")
		require.Contains(t, streams, "/clusterrolebindings")
		for _, namespace := range namespaces[:workloadRBACNamespaceWatches] {
			require.Contains(t, streams, namespace+"/roles")
			require.Contains(t, streams, namespace+"/rolebindings")
		}
		require.NotContains(t, streams, "/roles", "an explicit selection cannot open an all-namespace watch")
		synctest.Wait()
		time.Sleep(workloadRBACPublishDelay)
		synctest.Wait()
		armed, err := controller.GetConnectionMetadata(ctx, connection.ID)
		require.NoError(t, err)
		require.NotEqual(t, before.Entries[FactWorkloadRBACRevision].Value, armed.Entries[FactWorkloadRBACRevision].Value)
		incomplete, _ = provider.watchWorkloadRBAC(ctx, route, generation, state, scope, observation, subject)
		require.True(t, incomplete, "unwatched namespaces must report incomplete")
		scope.bindings = scope.bindings[:workloadRBACNamespaceWatches]
		incomplete, _ = provider.watchWorkloadRBAC(ctx, route, generation, state, scope, observation, subject)
		require.False(t, incomplete)
		synctest.Wait()
		require.Empty(t, opened, "another workload in the same scope must reuse watches")

		streams[namespaces[0]+"/roles"].Modify(&metav1.PartialObjectMetadata{ObjectMeta: metav1.ObjectMeta{Name: "read", ResourceVersion: "12"}})
		synctest.Wait()
		time.Sleep(workloadRBACPublishDelay)
		synctest.Wait()
		changed, err := controller.GetConnectionMetadata(ctx, connection.ID)
		require.NoError(t, err)
		require.NotEqual(t, armed.Entries[FactWorkloadRBACRevision].Value, changed.Entries[FactWorkloadRBACRevision].Value)
		names := []string{"other"}
		provider.mu.Lock()
		provider.installNativeCatalogLocked(connection.ID, &nativeCatalogSnapshot{generation: generation,
			watchScope: resourcev2.QueryScope{{Dimension: "namespace", Match: resourcev2.ScopeOneOf, Values: &names}}})
		provider.mu.Unlock()
		synctest.Wait()
		for key, stream := range streams {
			require.True(t, stream.IsStopped(), "watch leaked outside its retired scope: %s", key)
		}
		_, err = controller.StopConnection(ctx, connection.ID)
		require.NoError(t, err)
	})
}

func BenchmarkWorkloadRBACFilterWindows(b *testing.B) {
	const groups, targetsPerGroup = 12, 48
	groupNames := make([]string, groups)
	discovery := make([]*metav1.APIResourceList, 0, groups)
	objects := make([]runtime.Object, 0, 2*groups)
	for i := range groups {
		group := fmt.Sprintf("bench-%02d.example.io", i)
		groupNames[i] = group
		list := &metav1.APIResourceList{GroupVersion: group + "/v1", APIResources: make([]metav1.APIResource, 0, targetsPerGroup)}
		named := rbacv1.PolicyRule{APIGroups: []string{group}, ResourceNames: []string{"blue", "green"}, Verbs: []string{"get", "patch"}}
		full := rbacv1.PolicyRule{APIGroups: []string{group}, Verbs: []string{"get", "list"}}
		for j := range targetsPerGroup {
			resource := fmt.Sprintf("widgets-%02d", j)
			list.APIResources = append(list.APIResources, metav1.APIResource{Name: resource, Kind: "Widget", Namespaced: true, Verbs: metav1.Verbs{"get", "list", "patch"}})
			switch j % 4 {
			case 0:
				named.Resources = append(named.Resources, resource)
			case 1:
				full.Resources = append(full.Resources, resource)
			}
		}
		role, binding := workloadRBACFixtureRole("team", named, full)
		role.Name, binding.Name = fmt.Sprintf("read-%02d", i), fmt.Sprintf("grant-%02d", i)
		binding.RoleRef.Name = role.Name
		objects = append(objects, role, binding)
		discovery = append(discovery, list)
	}
	variant := func(first, second int, search string) map[string]resourcev2.Value {
		return map[string]resourcev2.Value{
			"groups":  rbacStringList([]string{groupNames[first], groupNames[second]}),
			"filters": rbacStringList([]string{"limited", "ungranted"}),
			"search":  workloadRBACString(search),
		}
	}
	narrow := variant(2, 9, "widgets-1")
	sourceOne, sourceTwo := variant(2, 9, "widgets-1"), variant(1, 7, "widgets-2")
	sourceOne["sources"] = rbacStringList([]string{"Role/team/read-02", "RoleBinding/team/grant-09"})
	sourceTwo["sources"] = rbacStringList([]string{"Role/team/read-01", "RoleBinding/team/grant-07"})
	rotating := []map[string]resourcev2.Value{sourceOne, sourceTwo}
	for _, test := range []struct {
		name  string
		query []map[string]resourcev2.Value
		fresh bool
	}{
		{name: "all-targets-cached", query: []map[string]resourcev2.Value{nil}},
		{name: "search-group-state-cached", query: []map[string]resourcev2.Value{narrow}},
		{name: "rotating-role-filters-cached", query: rotating},
		{name: "rotating-role-filters-fresh", query: rotating, fresh: true},
	} {
		b.Run(test.name, func(b *testing.B) {
			f := newWorkloadRBACFixtureWithDiscovery(b, discovery, objects...)
			ctx := b.Context()
			inputs := make([]map[string]resourcev2.Value, len(test.query))
			for i, variant := range test.query {
				input := map[string]resourcev2.Value{
					"resourceVersion": f.request.Input.Map["resourceVersion"],
					"mode":            workloadRBACString("all"),
					"pageSize":        {Kind: "int64", Int: "32"},
				}
				for key, value := range variant {
					input[key] = value
				}
				if test.fresh {
					input["refresh"] = resourcev2.Value{Kind: "bool", Bool: true}
				}
				inputs[i] = input
				f.request.Input.Map = input
				window, err := f.read(ctx)
				require.NoError(b, err)
				require.NotEmpty(b, window.Map["rows"].List)
			}
			f.kube.ClearActions()
			f.dynamic.ClearActions()
			b.ReportAllocs()
			for i := 0; b.Loop(); i++ {
				f.request.Input.Map = inputs[i%len(inputs)]
				if _, err := f.read(ctx); err != nil {
					b.Fatal(err)
				}
			}
			lists, gets := 0, 0
			for _, action := range f.kube.Actions() {
				switch action.GetVerb() {
				case "list":
					lists++
				case "get":
					gets++
				}
			}
			b.ReportMetric(float64(lists)/float64(b.N), "binding-lists/op")
			b.ReportMetric(float64(gets)/float64(b.N), "role-gets/op")
			b.ReportMetric(float64(len(f.dynamic.Actions()))/float64(b.N), "identity-gets/op")
		})
	}
}

func TestWorkloadRBACSourcesSayWhichSubjectReachesTheAccount(t *testing.T) {
	subject := workloadServiceAccount{name: "runner", namespace: "team"}
	client := kubefake.NewSimpleClientset(
		&rbacv1.ClusterRoleBinding{ObjectMeta: metav1.ObjectMeta{Name: "everyone"}, RoleRef: rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: "view"},
			Subjects: []rbacv1.Subject{{Kind: "Group", Name: "system:serviceaccounts"}}},
		&rbacv1.RoleBinding{ObjectMeta: metav1.ObjectMeta{Namespace: "team", Name: "mixed"}, RoleRef: rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "Role", Name: "read"},
			Subjects: []rbacv1.Subject{{Kind: "Group", Name: "system:serviceaccounts:team"}, {Kind: "User", Name: "system:serviceaccount:team:runner"}, {Kind: "ServiceAccount", Name: "runner"}}},
		&rbacv1.RoleBinding{ObjectMeta: metav1.ObjectMeta{Namespace: "team", Name: "user"}, RoleRef: rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "Role", Name: "read"},
			Subjects: []rbacv1.Subject{{Kind: "User", Name: "system:serviceaccount:team:runner"}}},
		&rbacv1.ClusterRole{ObjectMeta: metav1.ObjectMeta{Name: "view"}, Rules: []rbacv1.PolicyRule{{APIGroups: []string{""}, Resources: []string{"pods"}, Verbs: []string{"get"}}}},
		&rbacv1.Role{ObjectMeta: metav1.ObjectMeta{Namespace: "team", Name: "read"}, Rules: []rbacv1.PolicyRule{{APIGroups: []string{""}, Resources: []string{"pods"}, Verbs: []string{"get"}}}},
	)
	result, err := resolveWorkloadRBAC(t.Context(), client.RbacV1(), subject, workloadRBACSelection{scope: workloadRBACNamespace, namespace: "team", key: "team", bindings: []string{"team"}})
	require.NoError(t, err)
	via := map[string]workloadRBACObject{}
	for _, source := range result.sources {
		via[source.id] = source.via
	}
	require.Equal(t, map[string]workloadRBACObject{
		"ClusterRoleBinding//everyone": {kind: "Group", name: "system:serviceaccounts"},
		"RoleBinding/team/mixed":       {kind: "ServiceAccount", namespace: "team", name: "runner"},
		"RoleBinding/team/user":        {kind: "User", name: "system:serviceaccount:team:runner"},
	}, via)
}
