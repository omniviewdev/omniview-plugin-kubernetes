package resource

import (
	"fmt"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/dynamic/fake"
	kubefake "k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"
)

type roleBindingsFixture struct {
	provider *kubernetesProvider
	kube     *kubefake.Clientset
	client   *clients.ClientSet
	binding  nativeType
	request  resourcev2.ActionRequest
}

// A Role "read" of namespace team (uid "role-uid", version "7") or a ClusterRole "view" (uid "cluster-uid", version "9"), read through the action as a page reads it.
func newRoleBindingsFixture(t testing.TB, cluster bool, objects ...runtime.Object) roleBindingsFixture {
	t.Helper()
	role := &rbacv1.Role{ObjectMeta: metav1.ObjectMeta{Namespace: "team", Name: "read", UID: "role-uid", ResourceVersion: "7"}}
	clusterRole := &rbacv1.ClusterRole{ObjectMeta: metav1.ObjectMeta{Name: "view", UID: "cluster-uid", ResourceVersion: "9"}}
	scheme := runtime.NewScheme()
	require.NoError(t, rbacv1.AddToScheme(scheme))
	kube, dynamic := kubefake.NewSimpleClientset(objects...), fake.NewSimpleDynamicClient(scheme, role, clusterRole)
	client := &clients.ClientSet{KubeClient: kube, DynamicClient: dynamic}
	discovery := nativeDiscovery{lists: []*metav1.APIResourceList{{GroupVersion: "rbac.authorization.k8s.io/v1", APIResources: []metav1.APIResource{
		{Name: "roles", Kind: "Role", Namespaced: true, Verbs: metav1.Verbs{"get", "list"}},
		{Name: "clusterroles", Kind: "ClusterRole", Verbs: metav1.Verbs{"get", "list"}},
	}}}}
	bindings, err := buildNativeTypes(t.Context(), discovery)
	require.NoError(t, err)
	targets, err := buildRBACTargetCatalog(t.Context(), discovery, nil, nil)
	require.NoError(t, err)
	provider := &kubernetesProvider{catalogs: make(map[string]*nativeCatalogSnapshot)}
	provider.installNativeCatalogLocked("fixture", &nativeCatalogSnapshot{generation: &nativeCatalogGeneration{client: client}, rbacTargets: targets})
	t.Cleanup(func() { provider.retireNativeCatalog("fixture", client) })

	native, uid, name, version := bindings[rbacRoleType], "role-uid", "read", "7"
	scope := []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "team"}}
	if cluster {
		native, uid, name, version, scope = bindings[rbacClusterRoleType], "cluster-uid", "view", "9", nil
	}
	request := resourcev2.ActionRequest{
		Route: resourcev2.AccessRoute{Connection: "fixture"}, Action: roleBindingsAction,
		Reference: resourcev2.ResourceReference{Incarnation: &uid, Address: resourcev2.ResourceAddress{
			Provider: "kubernetes", Authority: "fixture", Type: native.Descriptor.Type, ID: name, Scope: scope,
		}},
		Input: resourcev2.Value{Kind: "map", Map: map[string]resourcev2.Value{"resourceVersion": workloadRBACString(version)}},
	}
	return roleBindingsFixture{provider, kube, client, native, request}
}

func (f roleBindingsFixture) read(t testing.TB) (resourcev2.Value, error) {
	t.Helper()
	return f.provider.roleBindingsAction(t.Context(), f.client, f.binding, f.request)
}

func roleBindingOf(namespace, name, kind, role string, subjects ...rbacv1.Subject) *rbacv1.RoleBinding {
	return &rbacv1.RoleBinding{ObjectMeta: metav1.ObjectMeta{Namespace: namespace, Name: name},
		RoleRef: rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: kind, Name: role}, Subjects: subjects}
}

func clusterRoleBindingOf(name, role string, subjects ...rbacv1.Subject) *rbacv1.ClusterRoleBinding {
	return &rbacv1.ClusterRoleBinding{ObjectMeta: metav1.ObjectMeta{Name: name},
		RoleRef: rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: role}, Subjects: subjects}
}

func boundNames(value resourcev2.Value) []string {
	names := make([]string, 0, len(value.Map["bindings"].List))
	for _, binding := range value.Map["bindings"].List {
		names = append(names, binding.Map["kind"].String+"/"+binding.Map["namespace"].String+"/"+binding.Map["name"].String)
	}
	return names
}

func TestRoleBindingsOfARoleAreThoseOfItsOwnNamespaceThatNameIt(t *testing.T) {
	f := newRoleBindingsFixture(t, false,
		roleBindingOf("team", "readers", "Role", "read", rbacv1.Subject{Kind: "User", Name: "ada"}, rbacv1.Subject{Kind: "ServiceAccount", Namespace: "team", Name: "runner"}),
		roleBindingOf("team", "other-role", "Role", "write", rbacv1.Subject{Kind: "User", Name: "bob"}),
		// A Role of the same name in another namespace is another Role.
		roleBindingOf("other", "readers", "Role", "read", rbacv1.Subject{Kind: "User", Name: "eve"}),
		// A ClusterRole of the same name is not this Role.
		roleBindingOf("team", "cluster-read", "ClusterRole", "read", rbacv1.Subject{Kind: "User", Name: "mallory"}),
		clusterRoleBindingOf("cluster-read", "read", rbacv1.Subject{Kind: "User", Name: "mallory"}),
	)
	value, err := f.read(t)
	require.NoError(t, err)
	require.Equal(t, []string{"RoleBinding/team/readers"}, boundNames(value))
	subjects := value.Map["bindings"].List[0].Map["subjects"].List
	require.Len(t, subjects, 2)
	require.Equal(t, "ada", subjects[0].Map["name"].String)
	require.Equal(t, "ServiceAccount", subjects[1].Map["kind"].String)
	require.Equal(t, "team", subjects[1].Map["namespace"].String)
	require.Equal(t, "2", value.Map["bindings"].List[0].Map["subjectCount"].Int)
	require.Empty(t, value.Map["issues"].List)
	require.Equal(t, "Role", value.Map["role"].Map["kind"].String)
	require.NotEmpty(t, value.Map["watchRevision"].String)
}

func TestRoleBindingsOfAClusterRoleSpanTheClusterAndEveryNamespace(t *testing.T) {
	f := newRoleBindingsFixture(t, true,
		clusterRoleBindingOf("everyone", "view", rbacv1.Subject{Kind: "Group", Name: "system:authenticated"}),
		clusterRoleBindingOf("else", "edit", rbacv1.Subject{Kind: "User", Name: "bob"}),
		roleBindingOf("team", "local", "ClusterRole", "view", rbacv1.Subject{Kind: "ServiceAccount", Namespace: "team", Name: "runner"}),
		roleBindingOf("other", "local", "ClusterRole", "view", rbacv1.Subject{Kind: "User", Name: "eve"}),
		// A Role named like the ClusterRole is not it.
		roleBindingOf("team", "role", "Role", "view", rbacv1.Subject{Kind: "User", Name: "mallory"}),
	)
	value, err := f.read(t)
	require.NoError(t, err)
	require.Equal(t, []string{"ClusterRoleBinding//everyone", "RoleBinding/other/local", "RoleBinding/team/local"}, boundNames(value))
	require.Equal(t, "ClusterRole", value.Map["role"].Map["kind"].String)
}

func TestRoleBindingsKeepTheFirstSubjectsAndCountAll(t *testing.T) {
	subjects := make([]rbacv1.Subject, 40)
	for i := range subjects {
		subjects[i] = rbacv1.Subject{Kind: "User", Name: fmt.Sprintf("user-%02d", i)}
	}
	f := newRoleBindingsFixture(t, false, roleBindingOf("team", "crowd", "Role", "read", subjects...))
	value, err := f.read(t)
	require.NoError(t, err)
	binding := value.Map["bindings"].List[0].Map
	require.Len(t, binding["subjects"].List, roleBindingsMaxSubjects)
	require.Equal(t, "40", binding["subjectCount"].Int)
	require.Equal(t, "user-00", binding["subjects"].List[0].Map["name"].String)
}

func TestRoleBindingsNameWhatTheViewerMayNotListAndNeverAnEmptyAnswer(t *testing.T) {
	f := newRoleBindingsFixture(t, true, clusterRoleBindingOf("everyone", "view", rbacv1.Subject{Kind: "Group", Name: "g"}))
	f.kube.PrependReactor("list", "rolebindings", func(ktesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(rbacv1.Resource("rolebindings"), "", nil)
	})
	value, err := f.read(t)
	require.NoError(t, err)
	require.Equal(t, []string{"ClusterRoleBinding//everyone"}, boundNames(value))
	require.Len(t, value.Map["issues"].List, 1)
	issue := value.Map["issues"].List[0].Map
	require.Equal(t, "RoleBinding", issue["kind"].String)
	require.Equal(t, "forbidden", issue["reason"].String)
}

func TestRoleBindingsRefuseAStaleRecord(t *testing.T) {
	for name, change := range map[string]func(*roleBindingsFixture){
		"version":     func(f *roleBindingsFixture) { f.request.Input.Map["resourceVersion"] = workloadRBACString("6") },
		"incarnation": func(f *roleBindingsFixture) { other := "old"; f.request.Reference.Incarnation = &other },
	} {
		t.Run(name, func(t *testing.T) {
			f := newRoleBindingsFixture(t, false, roleBindingOf("team", "readers", "Role", "read", rbacv1.Subject{Kind: "User", Name: "ada"}))
			change(&f)
			f.kube.ClearActions()
			_, err := f.read(t)
			require.Equal(t, "CONFLICT", resourcev2.ErrorCode(err))
			require.Empty(t, f.kube.Actions(), "a stale record reads no bindings")
		})
	}
}

func TestRoleBindingsReadAgainWhenABindingChangesWhileTheyAreRead(t *testing.T) {
	f := newRoleBindingsFixture(t, false, roleBindingOf("team", "readers", "Role", "read", rbacv1.Subject{Kind: "User", Name: "ada"}))
	state := f.provider.catalogs["fixture"].workloadRBAC
	changes := 0
	f.kube.PrependReactor("list", "rolebindings", func(ktesting.Action) (bool, runtime.Object, error) {
		if changes < roleBindingsAttempts-1 {
			changes++
			state.revision.Add(1)
		}
		return false, nil, nil
	})
	value, err := f.read(t)
	require.NoError(t, err)
	require.Equal(t, roleBindingsAttempts-1, changes)
	require.Equal(t, []string{"RoleBinding/team/readers"}, boundNames(value))
	require.Equal(t, state.factRevisionAt(state.revision.Load()), value.Map["watchRevision"].String)
}

func TestRoleBindingsAskToStartAgainWhenBindingsKeepChanging(t *testing.T) {
	f := newRoleBindingsFixture(t, false, roleBindingOf("team", "readers", "Role", "read", rbacv1.Subject{Kind: "User", Name: "ada"}))
	state := f.provider.catalogs["fixture"].workloadRBAC
	f.kube.PrependReactor("list", "rolebindings", func(ktesting.Action) (bool, runtime.Object, error) {
		state.revision.Add(1)
		return false, nil, nil
	})
	_, err := f.read(t)
	require.Equal(t, "RESET_REQUIRED", resourcev2.ErrorCode(err))
}

func TestRoleBindingsNeverWidenTheConfiguredScope(t *testing.T) {
	names := []string{"team", "other"}
	configured := resourcev2.QueryScope{{Dimension: "namespace", Match: resourcev2.ScopeOneOf, Values: &names}}
	selection, err := selectRoleBindingsScope(configured, workloadRBACObject{kind: "ClusterRole", name: "view"})
	require.NoError(t, err)
	require.True(t, selection.restricted)
	require.Equal(t, []string{"other", "team"}, selection.bindings)
	_, err = selectRoleBindingsScope(configured, workloadRBACObject{kind: "Role", namespace: "foreign", name: "read"})
	require.Equal(t, "FORBIDDEN", resourcev2.ErrorCode(err))
}

func TestRoleBindingsDescriptorIsAQuietHiddenRead(t *testing.T) {
	d := roleBindingsDescriptor()
	require.True(t, d.Hidden)
	require.Nil(t, d.Confirmation)
	require.False(t, d.Streaming)
}
