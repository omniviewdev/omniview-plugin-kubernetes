package resource

import (
	"context"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

const (
	rbacPermissionsAction = "kubernetes.rbac-permissions.v1"
	rbacRoleType          = "k8s:rbac.authorization.k8s.io/roles"
	rbacClusterRoleType   = "k8s:rbac.authorization.k8s.io/clusterroles"
)

func rbacPermissionsDescriptor() resourcev2.ActionDescriptor {
	return resourcev2.ActionDescriptor{
		ID:          rbacPermissionsAction,
		Label:       "Declared permissions",
		Description: "Reads this Role or ClusterRole's declared grants without checking a subject's effective access.",
		Scope:       resourcev2.ActionScopeInstance,
		ParamsSchema: &resourcev2.Schema{
			Properties: map[string]resourcev2.SchemaProperty{
				"resourceVersion": {Type: resourcev2.SchemaString, Description: "The resourceVersion of the Role or ClusterRole record."},
			},
			Required: []string{"resourceVersion"},
		},
		OutputSchema: &resourcev2.Schema{
			Properties: map[string]resourcev2.SchemaProperty{
				"resourceVersion": {Type: resourcev2.SchemaString},
				"columns":         {Type: resourcev2.SchemaArray, Description: "Resource verb columns, including any literal wildcard verb declared for resources."},
				"rows":            {Type: resourcev2.SchemaArray, Description: "Declared resource targets and their verb cells: absent is not granted, null is unrestricted, and a name list is restricted."},
				"urlColumns":      {Type: resourcev2.SchemaArray, Description: "Non-resource URL verb columns, including any literal wildcard verb declared for URLs."},
				"urlRows":         {Type: resourcev2.SchemaArray, Description: "Declared non-resource URL targets and their verb cells."},
			},
			Required: []string{"resourceVersion", "columns", "rows", "urlColumns", "urlRows"},
		},
	}
}

func rbacPermissions(ctx context.Context, client *clients.ClientSet, request resourcev2.ActionRequest, namespace string) (resourcev2.Value, error) {
	version := request.Input.Map["resourceVersion"]
	if request.Input.Kind != "map" || len(request.Input.Map) != 1 || version.Kind != "string" || version.String == "" {
		return resourcev2.Value{}, resourcev2.NewError("INVALID_REQUEST", "Declared permissions require the resourceVersion of the Role or ClusterRole record")
	}
	ref := request.Reference
	if ref.Address.ID == "" || ref.Incarnation == nil || *ref.Incarnation == "" {
		return resourcev2.Value{}, resourcev2.NewError("INVALID_REQUEST", "Declared permissions require a Role or ClusterRole name and incarnation")
	}

	metadata, rules, err := readRBACRules(ctx, client, namespace, ref.Address.ID)
	if err != nil {
		if apierrors.IsUnauthorized(err) {
			return resourcev2.Value{}, resourcev2.NewError("UNAUTHORIZED", "The cluster could not authenticate the request")
		}
		return resourcev2.Value{}, err
	}
	if err := ctx.Err(); err != nil {
		return resourcev2.Value{}, err
	}
	if metadata.Name != ref.Address.ID || metadata.Namespace != namespace || metadata.UID == "" || metadata.ResourceVersion == "" {
		return resourcev2.Value{}, invalidRBACRoleRead()
	}
	if string(metadata.UID) != *ref.Incarnation || metadata.ResourceVersion != version.String {
		return resourcev2.Value{}, resourcev2.NewError("CONFLICT", "Role or ClusterRole changed; reload it to read its declared permissions")
	}

	result, err := projectRBACPermissionsV1(ctx, metadata.ResourceVersion, rules)
	if err != nil {
		return resourcev2.Value{}, err
	}
	return result.value(ctx)
}

// Read rules as stored, including the aggregation controller's current ClusterRole rules.
// Never evaluate which subjects or bindings could use them.
func readRBACRules(ctx context.Context, client *clients.ClientSet, namespace, name string) (*metav1.ObjectMeta, []rbacv1.PolicyRule, error) {
	rbac := client.KubeClient.RbacV1()
	if namespace != "" {
		role, err := rbac.Roles(namespace).Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			return nil, nil, err
		}
		if role == nil {
			return nil, nil, invalidRBACRoleRead()
		}
		return &role.ObjectMeta, role.Rules, nil
	}
	role, err := rbac.ClusterRoles().Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		return nil, nil, err
	}
	if role == nil {
		return nil, nil, invalidRBACRoleRead()
	}
	return &role.ObjectMeta, role.Rules, nil
}

func invalidRBACRoleRead() error {
	return resourcev2.NewError("UNAVAILABLE", "Kubernetes returned an incomplete or invalid Role or ClusterRole")
}

type rbacPermissionsV1 struct {
	ResourceVersion string                `json:"resourceVersion"`
	Columns         []string              `json:"columns"`
	Rows            []rbacPermissionRowV1 `json:"rows"`
	URLColumns      []string              `json:"urlColumns"`
	URLRows         []rbacPermissionRowV1 `json:"urlRows"`
}

type rbacPermissionRowV1 struct {
	ID             string              `json:"id"`
	Group          string              `json:"group"`
	Resource       string              `json:"resource"`
	NonResourceURL string              `json:"nonResourceURL"`
	Cells          map[string][]string `json:"cells"` // Absent = not granted; nil = unrestricted.
}

func (r rbacPermissionsV1) value(ctx context.Context) (resourcev2.Value, error) {
	rows, err := rbacRowsValue(ctx, r.Rows)
	if err != nil {
		return resourcev2.Value{}, err
	}
	urlRows, err := rbacRowsValue(ctx, r.URLRows)
	if err != nil {
		return resourcev2.Value{}, err
	}
	return resourcev2.Value{Kind: "map", Map: map[string]resourcev2.Value{
		"resourceVersion": {Kind: "string", String: r.ResourceVersion},
		"columns":         rbacStringList(r.Columns),
		"rows":            rows,
		"urlColumns":      rbacStringList(r.URLColumns),
		"urlRows":         urlRows,
	}}, nil
}

func rbacRowsValue(ctx context.Context, rows []rbacPermissionRowV1) (resourcev2.Value, error) {
	if err := ctx.Err(); err != nil {
		return resourcev2.Value{}, err
	}
	values := make([]resourcev2.Value, len(rows))
	for i := range rows {
		if err := ctx.Err(); err != nil {
			return resourcev2.Value{}, err
		}
		row := &rows[i]
		cells := make(map[string]resourcev2.Value, len(row.Cells))
		for verb, names := range row.Cells {
			if err := ctx.Err(); err != nil {
				return resourcev2.Value{}, err
			}
			if names == nil {
				cells[verb] = resourcev2.Value{Kind: "null"}
			} else {
				cells[verb] = rbacStringList(names)
			}
		}
		values[i] = resourcev2.Value{Kind: "map", Map: map[string]resourcev2.Value{
			"id":             {Kind: "string", String: row.ID},
			"group":          {Kind: "string", String: row.Group},
			"resource":       {Kind: "string", String: row.Resource},
			"nonResourceURL": {Kind: "string", String: row.NonResourceURL},
			"cells":          {Kind: "map", Map: cells},
		}}
	}
	return resourcev2.Value{Kind: "list", List: values}, nil
}

func rbacStringList(strings []string) resourcev2.Value {
	values := make([]resourcev2.Value, len(strings))
	for i, text := range strings {
		values[i] = resourcev2.Value{Kind: "string", String: text}
	}
	return resourcev2.Value{Kind: "list", List: values}
}
