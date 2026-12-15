package resource

import (
	"context"
	"slices"
	"strconv"
	"strings"
	"sync"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	rbacv1 "k8s.io/api/rbac/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	rbacclient "k8s.io/client-go/kubernetes/typed/rbac/v1"
	"k8s.io/utils/ptr"
)

// The bindings that grant a Role or a ClusterRole, and the subjects each binds. The page of a role says "Bound to" from this; the answer is the cluster's own
// RoleBindings and ClusterRoleBindings, read under the viewer's own credentials, and the revision it carries is the one of the RBAC watches the Permissions
// tab of a ServiceAccount shares (`kubernetes.rbac.workload_revision`): a page asks again when that fact changes.
const (
	roleBindingsAction = "kubernetes.rbac-role-bindings.v1"
	// A binding may name many subjects (every account of a namespace); the answer keeps the first of them and says how many there are.
	roleBindingsMaxSubjects = 25
	// A read that crosses a change of RBAC is made again before it is reported as changed.
	roleBindingsAttempts = 3
)

func roleBindingsDescriptor() sdkaction.Descriptor {
	return sdkaction.Descriptor{
		ID:          roleBindingsAction,
		Label:       "Role bindings",
		Description: "Lists the RoleBindings and ClusterRoleBindings that grant this Role or ClusterRole, with the subjects each binds, as far as the connection may read them.",
		Icon:        "link",
		Group:       "access",
		Order:       20,
		Scope:       sdkaction.ScopeInstance,
		Effect:      sdkaction.EffectRead,
		Hidden:      true,
		ParamsSchema: &sdkaction.Schema{
			Properties: map[string]sdkaction.SchemaProperty{
				"resourceVersion": {Type: sdkaction.SchemaString, Description: "The resourceVersion of the Role or ClusterRole record."},
			},
			Required:             []string{"resourceVersion"},
			AdditionalProperties: ptr.To(false),
		},
		OutputSchema: &sdkaction.Schema{
			Properties: map[string]sdkaction.SchemaProperty{
				"role":            {Type: sdkaction.SchemaObject, Description: "The Role or ClusterRole read."},
				"bindings":        {Type: sdkaction.SchemaArray, Description: "The bindings that name it, each with its subjects."},
				"issues":          {Type: sdkaction.SchemaArray, Description: "Bindings that could not be read, and why: the list is then not whole."},
				"watchRevision":   {Type: sdkaction.SchemaString, Description: "The revision of the RBAC watches this answer covers."},
				"watchIncomplete": {Type: sdkaction.SchemaBoolean, Description: "The RBAC watches do not cover every list read, so a change may not be announced."},
			},
			Required:             []string{"role", "bindings", "issues", "watchRevision", "watchIncomplete"},
			AdditionalProperties: ptr.To(false),
		},
	}
}

type roleBinding struct {
	object       workloadRBACObject
	subjects     []rbacv1.Subject
	subjectCount int
}

type roleBindingsSnapshot struct {
	bindings []roleBinding
	issues   []workloadRBACIssue
}

func (s *roleBindingsSnapshot) note(object workloadRBACObject, reason string) {
	if reason != "" {
		s.issues = append(s.issues, workloadRBACIssue{object: object, reason: reason})
	}
}

func (s *roleBindingsSnapshot) add(binding workloadRBACObject, ref rbacv1.RoleRef, subjects []rbacv1.Subject, role workloadRBACObject) string {
	if ref.Kind != role.kind || ref.Name != role.name || ref.APIGroup != rbacv1.GroupName {
		return ""
	}
	if len(s.bindings) == workloadRBACMaxSources {
		return "limit"
	}
	kept := subjects[:min(len(subjects), roleBindingsMaxSubjects)]
	s.bindings = append(s.bindings, roleBinding{object: binding, subjects: slices.Clone(kept), subjectCount: len(subjects)})
	return ""
}

// resolveRoleBindings lists the bindings of the selection and keeps those whose roleRef names the role. A Role is granted only by the RoleBindings of its own
// namespace; a ClusterRole by every ClusterRoleBinding and by the RoleBindings of every namespace the connection may read. Like the account's read, a scope
// the viewer may not list is an issue, never an empty answer.
func resolveRoleBindings(ctx context.Context, client rbacclient.RbacV1Interface, role workloadRBACObject, selection workloadRBACSelection) (*roleBindingsSnapshot, error) {
	read, cancel := context.WithTimeout(ctx, workloadRBACReadTimeout)
	defer cancel()
	result := &roleBindingsSnapshot{}
	if selection.restricted {
		result.note(workloadRBACObject{kind: "RoleBinding"}, "scope-restricted")
	}
	listCtx, endLists := context.WithTimeout(read, workloadRBACBindingTime)
	defer endLists()
	var cluster, local roleBindingsSnapshot
	var lists sync.WaitGroup
	if role.kind == "ClusterRole" {
		lists.Go(func() {
			budget := newWorkloadRBACBindingBudget()
			reason := scanWorkloadBindingPages(listCtx, &budget, func(ctx context.Context, options metav1.ListOptions) ([]rbacv1.ClusterRoleBinding, string, error) {
				page, err := client.ClusterRoleBindings().List(ctx, options)
				if err != nil {
					return nil, "", err
				}
				return page.Items, page.Continue, nil
			}, func(binding *rbacv1.ClusterRoleBinding) ([]rbacv1.Subject, string) {
				return binding.Subjects, cluster.add(workloadRBACObject{kind: "ClusterRoleBinding", name: binding.Name}, binding.RoleRef, binding.Subjects, role)
			})
			cluster.note(workloadRBACObject{kind: "ClusterRoleBinding"}, reason)
		})
	}
	lists.Go(func() {
		budget := newWorkloadRBACBindingBudget()
		for _, namespace := range selection.bindings {
			if listCtx.Err() != nil {
				local.note(workloadRBACObject{kind: "RoleBinding"}, "unavailable")
				break
			}
			if budget.exhausted() || len(local.bindings) == workloadRBACMaxSources {
				local.note(workloadRBACObject{kind: "RoleBinding"}, "limit")
				break
			}
			reason := scanWorkloadBindingPages(listCtx, &budget, func(ctx context.Context, options metav1.ListOptions) ([]rbacv1.RoleBinding, string, error) {
				page, err := client.RoleBindings(namespace).List(ctx, options)
				if err != nil {
					return nil, "", err
				}
				return page.Items, page.Continue, nil
			}, func(binding *rbacv1.RoleBinding) ([]rbacv1.Subject, string) {
				if binding.Namespace == "" || namespace != "" && binding.Namespace != namespace {
					return nil, "unavailable"
				}
				return binding.Subjects, local.add(workloadRBACObject{kind: "RoleBinding", namespace: binding.Namespace, name: binding.Name}, binding.RoleRef, binding.Subjects, role)
			})
			local.note(workloadRBACObject{kind: "RoleBinding", namespace: namespace}, reason)
		}
	})
	lists.Wait()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	result.issues = append(result.issues, cluster.issues...)
	result.issues = append(result.issues, local.issues...)
	result.bindings = append(cluster.bindings, local.bindings...)
	if len(result.bindings) > workloadRBACMaxSources {
		result.bindings = result.bindings[:workloadRBACMaxSources]
		result.note(workloadRBACObject{kind: "RoleBinding"}, "limit")
	}
	slices.SortFunc(result.bindings, func(a, b roleBinding) int { return strings.Compare(a.object.id(), b.object.id()) })
	return result, nil
}

func (p *kubernetesProvider) roleBindingsAction(ctx context.Context, client *clients.ClientSet, binding nativeType, request resourcev2.ActionRequest) (result resourcev2.Value, err error) {
	defer func() { err = editorSafeError(err) }()
	if request.TypeTarget != nil || binding.GVR.Group != rbacv1.GroupName || binding.GVR.Resource != "roles" && binding.GVR.Resource != "clusterroles" {
		return resourcev2.Value{}, resourcev2.NewError("INVALID_REQUEST", "Role bindings require an exact Role or ClusterRole record")
	}
	ref := request.Reference
	if ref.Address.ID == "" || ref.Incarnation == nil || *ref.Incarnation == "" {
		return resourcev2.Value{}, resourcev2.NewError("INVALID_REQUEST", "Role bindings require a name and incarnation")
	}
	namespace, err := nativeIdentityNamespace(ref.Address.Scope, binding.API.Namespaced)
	if err != nil {
		return resourcev2.Value{}, err
	}
	version, err := parseRoleBindingsParams(request.Input)
	if err != nil {
		return resourcev2.Value{}, err
	}
	snapshot, err := p.snapshot(request.Route)
	if err != nil {
		return resourcev2.Value{}, err
	}
	if client == nil || client != snapshot.generation.client || client.DynamicClient == nil || client.KubeClient == nil || snapshot.workloadRBAC == nil {
		return resourcev2.Value{}, resourcev2.NewError("UNAVAILABLE", "The Kubernetes client is unavailable")
	}
	role := workloadRBACObject{kind: "ClusterRole", name: ref.Address.ID}
	if binding.API.Namespaced {
		role = workloadRBACObject{kind: "Role", namespace: namespace, name: ref.Address.ID}
	}
	selection, err := selectRoleBindingsScope(snapshot.watchScope, role)
	if err != nil {
		return resourcev2.Value{}, err
	}
	state := snapshot.workloadRBAC
	if state.ctx.Err() != nil {
		return resourcev2.Value{}, changedWorkloadRBAC()
	}
	caller := ctx
	ctx, cancel := context.WithCancel(ctx)
	stop := context.AfterFunc(state.ctx, cancel)
	defer func() {
		stop()
		cancel()
		if state.ctx.Err() != nil && caller.Err() == nil {
			result, err = resourcev2.Value{}, changedWorkloadRBAC()
		}
	}()
	object, err := nativeResourceClient(client.DynamicClient, binding.GVR, binding.API.Namespaced, namespace).Get(ctx, ref.Address.ID, metav1.GetOptions{})
	if err != nil {
		return resourcev2.Value{}, workloadRBACReadError(err)
	}
	if object.GetName() != ref.Address.ID || object.GetNamespace() != namespace || object.GetUID() == "" || object.GetResourceVersion() == "" {
		return resourcev2.Value{}, resourcev2.NewError("UNAVAILABLE", "Kubernetes returned an incomplete role record")
	}
	if string(object.GetUID()) != *ref.Incarnation || object.GetResourceVersion() != version {
		return resourcev2.Value{}, resourcev2.NewError("CONFLICT", "The role changed; reload it to read its bindings")
	}
	// Account whose namespace stands in for a forbidden all-namespace list of RoleBindings, as the account's read does.
	stand := workloadServiceAccount{namespace: role.namespace}
	generation := snapshot.generation
	p.watchWorkloadRBAC(ctx, request.Route, generation, state, selection, nil, stand)
	for range roleBindingsAttempts {
		revision := state.revision.Load()
		resolved, err := resolveRoleBindings(ctx, client.KubeClient.RbacV1(), role, selection)
		if err != nil {
			return resourcev2.Value{}, err
		}
		current, err := p.snapshot(request.Route)
		if err != nil || current.generation != generation || current.workloadRBAC != state {
			return resourcev2.Value{}, changedWorkloadRBAC()
		}
		watchIncomplete, watchRevision := p.watchWorkloadRBAC(ctx, request.Route, generation, state, selection, &workloadRBACSnapshot{issues: resolved.issues}, stand)
		if watchRevision != revision {
			// A binding changed while it was read: the answer may mix two states of the cluster.
			continue
		}
		if err := ctx.Err(); err != nil {
			return resourcev2.Value{}, err
		}
		return resolved.value(role, state.factRevisionAt(revision), watchIncomplete), nil
	}
	return resourcev2.Value{}, changedWorkloadRBAC()
}

func workloadRBACReadError(err error) error {
	switch workloadRBACErrorReason(err) {
	case "forbidden":
		return resourcev2.NewError("FORBIDDEN", "The viewer may not read this role")
	case "not-found":
		return resourcev2.NewError("NOT_FOUND", "The role no longer exists")
	default:
		return err
	}
}

func parseRoleBindingsParams(input resourcev2.Value) (string, error) {
	if input.Kind != "map" || len(input.Map) != 1 {
		return "", resourcev2.NewError("INVALID_REQUEST", "Role bindings take only the resourceVersion of the role record")
	}
	version := input.Map["resourceVersion"]
	if version.Kind != "string" || version.String == "" {
		return "", resourcev2.NewError("INVALID_REQUEST", "Role bindings require the resourceVersion of the role record")
	}
	return version.String, nil
}

// A Role is read in its own namespace, which the connection must admit. A ClusterRole is read across every namespace the connection admits.
func selectRoleBindingsScope(configured resourcev2.QueryScope, role workloadRBACObject) (workloadRBACSelection, error) {
	if role.kind == "Role" {
		return selectWorkloadRBACScope(configured, workloadRBACParams{scope: workloadRBACNamespace}, role.namespace)
	}
	allowed, err := nativeQuerySelection(configured, true)
	if err != nil {
		return workloadRBACSelection{}, err
	}
	selection := workloadRBACSelection{scope: workloadRBACAllNamespaces, bindings: allowed.namespaces}
	if len(allowed.namespaces) != 1 || allowed.namespaces[0] != "" {
		selection.restricted = true
		selection.namespaceBounds = allowed.namespaces
	}
	return selection, nil
}

func (s *roleBindingsSnapshot) value(role workloadRBACObject, watchRevision string, watchIncomplete bool) resourcev2.Value {
	bindings := make([]resourcev2.Value, len(s.bindings))
	for i, binding := range s.bindings {
		subjects := make([]resourcev2.Value, len(binding.subjects))
		for j, subject := range binding.subjects {
			subjects[j] = resourcev2.Value{Kind: "map", Map: map[string]resourcev2.Value{
				"kind": workloadRBACString(subject.Kind), "namespace": workloadRBACString(subject.Namespace),
				"name": workloadRBACString(subject.Name), "apiGroup": workloadRBACString(subject.APIGroup),
			}}
		}
		fields := binding.object.fields()
		fields["subjects"] = resourcev2.Value{Kind: "list", List: subjects}
		fields["subjectCount"] = resourcev2.Value{Kind: "int64", Int: strconv.Itoa(binding.subjectCount)}
		bindings[i] = resourcev2.Value{Kind: "map", Map: fields}
	}
	issues := make([]resourcev2.Value, len(s.issues))
	for i, issue := range s.issues {
		fields := issue.object.fields()
		fields["reason"] = workloadRBACString(issue.reason)
		issues[i] = resourcev2.Value{Kind: "map", Map: fields}
	}
	return resourcev2.Value{Kind: "map", Map: map[string]resourcev2.Value{
		"role":            {Kind: "map", Map: role.fields()},
		"bindings":        {Kind: "list", List: bindings},
		"issues":          {Kind: "list", List: issues},
		"watchRevision":   workloadRBACString(watchRevision),
		"watchIncomplete": {Kind: "bool", Bool: watchIncomplete},
	}}
}
