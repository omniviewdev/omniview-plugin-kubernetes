package resource

import (
	"context"
	"crypto/sha256"
	"reflect"
	"slices"
	"strings"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/util/validation"
)

const workloadRBACAction = "kubernetes.workload-rbac-permissions.v1"

type workloadRBACScope string

const (
	workloadRBACNamespace     workloadRBACScope = "namespace"
	workloadRBACNamespaces    workloadRBACScope = "namespaces"
	workloadRBACCluster       workloadRBACScope = "cluster"
	workloadRBACAllNamespaces workloadRBACScope = "all-namespaces"
)

type workloadRBACParams struct {
	rbacPermissionsParams
	scope               workloadRBACScope
	namespace           string
	namespaces, sources []string
}

type workloadRBACSelection struct {
	scope           workloadRBACScope
	namespace       string
	key             string
	bindings        []string // Empty namespace entry requests an all-namespace RoleBinding list.
	namespaceBounds []string // Nil if the connection's scope is unrestricted.
	restricted      bool
}

// boundsKey names the namespaces the connection is configured to admit (`*` for all of them), so that a cursor cut under one scope is refused under another whatever the rules say.
func (s workloadRBACSelection) boundsKey() string {
	if s.namespaceBounds == nil {
		return "*"
	}
	return "=" + strings.Join(s.namespaceBounds, "\x00")
}

func (s workloadRBACSelection) namespaces() []string {
	if s.scope == workloadRBACNamespace || s.scope == workloadRBACNamespaces {
		return s.bindings
	}
	return nil
}

var (
	workloadPodSpec      = []string{"spec"}
	workloadTemplateSpec = []string{"spec", "template", "spec"}
	workloadCronJobSpec  = []string{"spec", "jobTemplate", "spec", "template", "spec"}
)

func workloadPodSpecPath(gvr schema.GroupVersionResource) []string {
	switch gvr.GroupResource() {
	case schema.GroupResource{Group: "", Resource: "pods"}:
		return workloadPodSpec
	case schema.GroupResource{Group: "apps", Resource: "deployments"},
		schema.GroupResource{Group: "apps", Resource: "daemonsets"},
		schema.GroupResource{Group: "apps", Resource: "replicasets"},
		schema.GroupResource{Group: "apps", Resource: "statefulsets"},
		schema.GroupResource{Group: "", Resource: "replicationcontrollers"},
		schema.GroupResource{Group: "batch", Resource: "jobs"}:
		return workloadTemplateSpec
	case schema.GroupResource{Group: "batch", Resource: "cronjobs"}:
		return workloadCronJobSpec
	default:
		return nil
	}
}

func isWorkloadRBACServiceAccount(gvr schema.GroupVersionResource) bool {
	return gvr.GroupResource() == (schema.GroupResource{Resource: "serviceaccounts"})
}

func supportsWorkloadRBAC(binding nativeType) bool {
	return binding.API.Namespaced && verbSliceContains(binding.API.Verbs, "get") &&
		(isWorkloadRBACServiceAccount(binding.GVR) || workloadPodSpecPath(binding.GVR) != nil)
}

// workloadRBACIntervalMs is the least time between two runs of the review that a change causes (`Descriptor.MinIntervalMs`): each run reads the bindings and the roles they name, and a busy
// cluster changes them rarely but in bursts (a rollout of an operator applies many at once).
const workloadRBACIntervalMs = 1000

// workloadRBACMaxReviews is how many reviews of one connection read its RBAC at once. A review reads up to 64 pages of bindings and 128 roles, a follow runs it twice, and a page may hold many: without a bound,
// reviews that start together take the API server's capacity from everything else the connection does. The next review waits for one to end.
const workloadRBACMaxReviews = 4

// workloadRBACFollowed are the kinds of object the review's answer is made of, in a fixed order.
var workloadRBACFollowed = [...]string{
	rbacRoleType, "k8s:rbac.authorization.k8s.io/rolebindings", rbacClusterRoleType, "k8s:rbac.authorization.k8s.io/clusterrolebindings",
}

// followWorkloadRBAC declares what the review of a workload's or an account's permissions follows, for the connection whose types are served: the Roles, RoleBindings, ClusterRoles and
// ClusterRoleBindings, wherever they are, so that a host runs it again when one is added, changed or removed, and never on a timer. The declaration is the connection's because a host refuses to
// open a binding whose action follows a type the connection does not serve. The review is not declared to follow its own object: it is bound to one version of it, and a new version is a new read.
func followWorkloadRBAC(descriptors []sdkaction.Descriptor, served map[string]nativeType) {
	types := workloadRBACFollowedTypes(served)
	if len(types) == 0 {
		return
	}
	for i := range descriptors {
		if descriptors[i].ID == workloadRBACAction {
			descriptors[i].Follows = &sdkaction.Follows{Types: types, Where: sdkaction.FollowEverywhere}
			descriptors[i].MinIntervalMs = workloadRBACIntervalMs
		}
	}
}

// workloadRBACFollowedTypes are the kinds of `workloadRBACFollowed` that the connection serves: the ones its declaration follows. The review reads all four whatever discovery found.
func workloadRBACFollowedTypes(served map[string]nativeType) []string {
	types := make([]string, 0, len(workloadRBACFollowed))
	for _, typ := range workloadRBACFollowed {
		if _, ok := served[typ]; ok {
			types = append(types, typ)
		}
	}
	return types
}

func workloadRBACDescriptor() sdkaction.Descriptor {
	d := rbacPermissionsDescriptor()
	d.ID = workloadRBACAction
	d.Label = "Service account RBAC permissions"
	d.Description = "Resolves readable Kubernetes RBAC grants for a ServiceAccount or the service account selected by a workload, with role and binding evidence. Does not impersonate the service account or check other authorizers."
	d.Order = 20
	params := d.ParamsSchema.Properties
	params["resourceVersion"] = sdkaction.SchemaProperty{Type: sdkaction.SchemaString, Description: "The resourceVersion of the target record."}
	params["scope"] = sdkaction.SchemaProperty{Type: sdkaction.SchemaString, Enum: []string{string(workloadRBACNamespace), string(workloadRBACNamespaces), string(workloadRBACCluster), string(workloadRBACAllNamespaces)}}
	params["namespace"] = sdkaction.SchemaProperty{Type: sdkaction.SchemaString, Description: "Selected namespace; defaults to the target namespace in namespace scope."}
	params["namespaces"] = sdkaction.SchemaProperty{Type: sdkaction.SchemaArray, Description: "Nonempty set of selected namespaces in namespaces scope."}
	params["source"] = sdkaction.SchemaProperty{Type: sdkaction.SchemaString, Description: "An exact role or binding source ID from the scoped source directory."}
	params["sources"] = sdkaction.SchemaProperty{Type: sdkaction.SchemaArray, Description: "Match any of these exact role or binding source IDs from the scoped source directory."}
	output := d.OutputSchema
	for key, kind := range map[string]sdkaction.SchemaType{
		"serviceAccount": sdkaction.SchemaObject, "scope": sdkaction.SchemaString, "namespace": sdkaction.SchemaString,
		"namespaces": sdkaction.SchemaArray,
		"sources":    sdkaction.SchemaArray, "issues": sdkaction.SchemaArray, "rulesRevision": sdkaction.SchemaString,
		"nameSets": sdkaction.SchemaArray, "roleSources": sdkaction.SchemaObject, "followsAll": sdkaction.SchemaBoolean,
	} {
		output.Properties[key] = sdkaction.SchemaProperty{Type: kind}
	}
	output.Required = append(output.Required, "serviceAccount", "scope", "namespace", "namespaces", "sources", "issues", "rulesRevision", "nameSets", "roleSources", "namespaceBounds", "followsAll")
	return d
}

func parseWorkloadRBACParams(input resourcev2.Value) (workloadRBACParams, error) {
	params := workloadRBACParams{scope: workloadRBACNamespace}
	var source string
	var err error
	params.rbacPermissionsParams, err = parseRBACPermissionsParams(input, "workload", func(key string, value resourcev2.Value) bool {
		switch key {
		case "scope":
			if value.Kind != "string" {
				return false
			}
			params.scope = workloadRBACScope(value.String)
			return params.scope == workloadRBACNamespace || params.scope == workloadRBACNamespaces || params.scope == workloadRBACCluster || params.scope == workloadRBACAllNamespaces
		case "namespace":
			params.namespace = value.String
			return value.Kind == "string" && (value.String == "" || len(validation.IsDNS1123Label(value.String)) == 0)
		case "namespaces":
			if value.Kind != "list" || len(value.List) == 0 {
				return false
			}
			params.namespaces = make([]string, 0, len(value.List))
			for _, item := range value.List {
				if item.Kind != "string" || len(validation.IsDNS1123Label(item.String)) != 0 {
					return false
				}
				params.namespaces = append(params.namespaces, item.String)
			}
			slices.Sort(params.namespaces)
			params.namespaces = slices.Compact(params.namespaces)
			return true
		case "source":
			source = value.String
			return value.Kind == "string" && len(value.String) <= 1024
		case "sources":
			var ok bool
			params.sources, ok = parseRBACStringList(value, 2*workloadRBACMaxSources, 1024, 128<<10)
			return ok && !slices.Contains(params.sources, "")
		default:
			return false
		}
	})
	if err != nil {
		return workloadRBACParams{}, err
	}
	if source != "" {
		params.sources = append(params.sources, source)
	}
	slices.Sort(params.sources)
	params.sources = slices.Compact(params.sources)
	_, hasNamespace := input.Map["namespace"]
	if (params.scope == workloadRBACNamespaces) != (params.namespaces != nil) ||
		params.scope == workloadRBACNamespaces && hasNamespace ||
		params.scope != workloadRBACNamespace && params.namespace != "" {
		return workloadRBACParams{}, invalidRBACWindow()
	}
	return params, nil
}

func selectWorkloadRBACScope(configured resourcev2.QueryScope, params workloadRBACParams, workloadNamespace string) (workloadRBACSelection, error) {
	allowed, err := nativeQuerySelection(configured, true)
	if err != nil {
		return workloadRBACSelection{}, err
	}
	all := len(allowed.namespaces) == 1 && allowed.namespaces[0] == ""
	if _, found := slices.BinarySearch(allowed.namespaces, workloadNamespace); !all && !found {
		return workloadRBACSelection{}, resourcev2.NewError("FORBIDDEN", "The target namespace is outside this connection's configured scope")
	}
	selection := workloadRBACSelection{scope: params.scope}
	if !all {
		selection.namespaceBounds = allowed.namespaces
	}
	switch params.scope {
	case workloadRBACNamespace:
		selection.namespace = params.namespace
		if params.namespace == "" {
			selection.namespace = workloadNamespace
		}
		selection.key = selection.namespace
		selection.bindings = []string{selection.namespace}
	case workloadRBACNamespaces:
		selection.bindings = params.namespaces
	case workloadRBACAllNamespaces:
		selection.restricted = !all
		selection.bindings = allowed.namespaces
	}
	if !all {
		for _, namespace := range selection.namespaces() {
			if _, found := slices.BinarySearch(allowed.namespaces, namespace); !found {
				return workloadRBACSelection{}, resourcev2.NewError("FORBIDDEN", "The selected namespace is outside this connection's configured scope")
			}
		}
	}
	if selection.scope == workloadRBACNamespaces {
		// DNS labels cannot contain the separator.
		hash := sha256.New()
		var label [validation.DNS1123LabelMaxLength + 1]byte
		for _, namespace := range selection.bindings {
			n := copy(label[:], namespace)
			label[n] = 0
			_, _ = hash.Write(label[:n+1])
		}
		selection.key = string(hash.Sum(nil))
	}
	return selection, nil
}

func (p *kubernetesProvider) workloadRBACAction(ctx context.Context, client *clients.ClientSet, binding nativeType, request resourcev2.ActionRequest) (result resourcev2.Value, err error) {
	defer func() { err = editorSafeError(err) }()
	if !supportsWorkloadRBAC(binding) || request.TypeTarget != nil {
		return resourcev2.Value{}, resourcev2.NewError("INVALID_REQUEST", "Service account RBAC permissions require an exact native workload or ServiceAccount record")
	}
	ref := request.Reference
	if ref.Address.ID == "" || ref.Incarnation == nil || *ref.Incarnation == "" {
		return resourcev2.Value{}, resourcev2.NewError("INVALID_REQUEST", "Service account RBAC permissions require a name and incarnation")
	}
	workloadNamespace, err := nativeIdentityNamespace(ref.Address.Scope, true)
	if err != nil {
		return resourcev2.Value{}, err
	}
	params, err := parseWorkloadRBACParams(request.Input)
	if err != nil {
		return resourcev2.Value{}, err
	}
	snapshot, err := p.snapshot(request.Route)
	if err != nil {
		return resourcev2.Value{}, err
	}
	if client == nil || client != snapshot.generation.client || client.DynamicClient == nil || client.KubeClient == nil || snapshot.rbacTargets.revision == "" {
		return resourcev2.Value{}, resourcev2.NewError("UNAVAILABLE", "The Kubernetes client or discovery snapshot is unavailable")
	}
	selection, err := selectWorkloadRBACScope(snapshot.watchScope, params, workloadNamespace)
	if err != nil {
		return resourcev2.Value{}, err
	}
	subject, err := readWorkloadRBACIdentity(ctx, client, binding.GVR, ref, workloadNamespace, params.version)
	if err != nil {
		return resourcev2.Value{}, err
	}
	generation := snapshot.generation
	// Every call reads the rules as they are: a host that follows the RBAC kinds runs this action again when one changes, and nothing here may answer for it from an earlier read. A cursor names the
	// rules its window was cut from (`resolved.revision`), so a window asked for after they changed is refused as a reset.
	release, err := generation.admitReview(ctx)
	if err != nil {
		return resourcev2.Value{}, err
	}
	resolved, err := resolveWorkloadRBAC(ctx, client.KubeClient.RbacV1(), subject, selection)
	release()
	if err != nil {
		return resourcev2.Value{}, err
	}
	scope := rbacTargetsNamespace
	if selection.scope == workloadRBACCluster {
		scope = rbacTargetsCluster
	}
	view, err := rbacView(&snapshot.rbacTargets, request, params.rbacPermissionsParams, scope, workloadNamespace, params.sources,
		string(selection.scope), selection.key, selection.boundsKey(), resolved.revision)
	if err != nil {
		return resourcev2.Value{}, err
	}
	view.scoped = true
	rules, evidence := resolved.projection(params.sources, selection)
	grid, err := projectRBACPermissionWindow(ctx, params.version, rules, view, evidence)
	if err != nil {
		return resourcev2.Value{}, err
	}
	value, err := grid.value(ctx)
	if err != nil {
		return resourcev2.Value{}, err
	}
	current, err := p.snapshot(request.Route)
	if err != nil || current.generation != generation || current.rbacTargets.revision != snapshot.rbacTargets.revision {
		return resourcev2.Value{}, resourcev2.NewError("RESET_REQUIRED", "The permission target inventory changed; start again")
	}
	if !reflect.DeepEqual(current.watchScope, snapshot.watchScope) {
		return resourcev2.Value{}, resourcev2.NewError("RESET_REQUIRED", "The connection's namespace scope changed; start again")
	}
	if err := ctx.Err(); err != nil {
		return resourcev2.Value{}, err
	}
	value.Map["followsAll"] = resourcev2.Value{Kind: "bool", Bool: len(workloadRBACFollowedTypes(snapshot.bindings)) == len(workloadRBACFollowed)}
	return resolved.value(value, subject, selection, evidence), nil
}

func readWorkloadRBACIdentity(ctx context.Context, client *clients.ClientSet, gvr schema.GroupVersionResource, ref resourcev2.ResourceReference, namespace, version string) (workloadServiceAccount, error) {
	object, err := nativeResourceClient(client.DynamicClient, gvr, true, namespace).Get(ctx, ref.Address.ID, metav1.GetOptions{})
	if apierrors.IsUnauthorized(err) {
		return workloadServiceAccount{}, resourcev2.NewError("UNAUTHORIZED", "The cluster could not authenticate the request")
	}
	if err != nil {
		return workloadServiceAccount{}, err
	}
	if object.GetName() != ref.Address.ID || object.GetNamespace() != namespace || object.GetUID() == "" || object.GetResourceVersion() == "" {
		return workloadServiceAccount{}, resourcev2.NewError("UNAVAILABLE", "Kubernetes returned an incomplete target record")
	}
	if string(object.GetUID()) != *ref.Incarnation || object.GetResourceVersion() != version {
		return workloadServiceAccount{}, resourcev2.NewError("CONFLICT", "The target changed; reload it to read its RBAC permissions")
	}
	if isWorkloadRBACServiceAccount(gvr) {
		return workloadServiceAccount{name: ref.Address.ID, namespace: namespace}, nil
	}
	path := workloadPodSpecPath(gvr)
	field, _, readErr := unstructured.NestedFieldNoCopy(object.Object, path...)
	spec, ok := field.(map[string]any)
	if !ok || readErr != nil {
		return workloadServiceAccount{}, resourcev2.NewError("UNAVAILABLE", "The workload has no readable pod specification")
	}
	name, _, err := unstructured.NestedString(spec, "serviceAccountName")
	if err == nil && name == "" {
		name, _, err = unstructured.NestedString(spec, "serviceAccount")
	}
	if name == "" {
		name = "default"
	}
	if err != nil || len(validation.IsDNS1123Subdomain(name)) != 0 {
		return workloadServiceAccount{}, resourcev2.NewError("UNAVAILABLE", "The workload has an invalid service account name")
	}
	return workloadServiceAccount{name: name, namespace: namespace}, nil
}

func workloadRBACString(value string) resourcev2.Value {
	return resourcev2.Value{Kind: "string", String: value}
}

func (o workloadRBACObject) fields() map[string]resourcev2.Value {
	return map[string]resourcev2.Value{"kind": workloadRBACString(o.kind), "namespace": workloadRBACString(o.namespace), "name": workloadRBACString(o.name)}
}

func (s *workloadRBACSnapshot) value(grid resourcev2.Value, subject workloadServiceAccount, selection workloadRBACSelection, evidence *rbacProjectionEvidence) resourcev2.Value {
	grid.Map["serviceAccount"] = resourcev2.Value{Kind: "map", Map: map[string]resourcev2.Value{
		"name": workloadRBACString(subject.name), "namespace": workloadRBACString(subject.namespace),
	}}
	grid.Map["scope"] = workloadRBACString(string(selection.scope))
	grid.Map["namespace"] = workloadRBACString(selection.namespace)
	grid.Map["namespaces"] = rbacStringList(selection.namespaces())
	grid.Map["namespaceBounds"] = rbacGrantValue(selection.namespaceBounds)
	grid.Map["rulesRevision"] = workloadRBACString(s.revision)
	nameSets := make([]resourcev2.Value, len(evidence.nameSets))
	for i, names := range evidence.nameSets {
		nameSets[i] = rbacStringList(names)
	}
	grid.Map["nameSets"] = resourcev2.Value{Kind: "list", List: nameSets}
	roleSources := make(map[string]resourcev2.Value, len(evidence.roles))
	for _, role := range evidence.roles {
		roleSources[role.id] = rbacStringList(role.sourceIDs)
	}
	grid.Map["roleSources"] = resourcev2.Value{Kind: "map", Map: roleSources}
	sources := make([]resourcev2.Value, len(s.sources))
	for i, source := range s.sources {
		sources[i] = resourcev2.Value{Kind: "map", Map: map[string]resourcev2.Value{
			"id": workloadRBACString(source.id), "roleID": workloadRBACString(source.roleID),
			"binding": {Kind: "map", Map: source.binding.fields()}, "role": {Kind: "map", Map: source.role.fields()},
			"via": {Kind: "map", Map: source.via.fields()},
		}}
	}
	grid.Map["sources"] = resourcev2.Value{Kind: "list", List: sources}
	issues := make([]resourcev2.Value, len(s.issues))
	for i, issue := range s.issues {
		fields := issue.object.fields()
		fields["reason"] = workloadRBACString(issue.reason)
		issues[i] = resourcev2.Value{Kind: "map", Map: fields}
	}
	grid.Map["issues"] = resourcev2.Value{Kind: "list", List: issues}
	return grid
}
