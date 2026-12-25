package resource

import (
	"context"
	"encoding/json"
	"strconv"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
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

func rbacPermissionsDescriptor() sdkaction.Descriptor {
	return sdkaction.Descriptor{
		ID:          rbacPermissionsAction,
		Label:       "Declared permissions",
		Description: "Reads this Role or ClusterRole's declared grants without checking a subject's effective access.",
		Icon:        "shield",
		Group:       "access",
		Order:       10,
		Scope:       sdkaction.ScopeInstance,
		Effect:      sdkaction.EffectRead,
		ParamsSchema: &sdkaction.Schema{
			Properties: map[string]sdkaction.SchemaProperty{
				"resourceVersion": {Type: sdkaction.SchemaString, Description: "The resourceVersion of the Role or ClusterRole record."},
				"mode":            {Type: sdkaction.SchemaString, Enum: []string{"declared", "all"}, Default: json.RawMessage(`"declared"`), Description: "Declared rule targets, or a page of discovered targets."},
				"pageSize":        {Type: sdkaction.SchemaInteger, Minimum: sdkaction.Number("1"), Maximum: sdkaction.Number(strconv.Itoa(rbacPermissionsMaxPage)), Description: "Maximum targets in one window."},
				"cursor":          {Type: sdkaction.SchemaString, Description: "Opaque continuation for the same record, discovery snapshot, and window filters."},
				"domain":          {Type: sdkaction.SchemaString, Enum: []string{"resources", "urls"}},
				"search":          {Type: sdkaction.SchemaString, Description: "Case-insensitive target text."},
				"group":           {Type: sdkaction.SchemaString, Description: "Exact API group; an empty string selects core."},
				"groups":          {Type: sdkaction.SchemaArray, Description: "Match any of these exact API groups, including an empty string for core. Does not filter URL targets."},
				"filter":          {Type: sdkaction.SchemaString, Enum: []string{"all", "granted", "limited", "ungranted", "available"}},
				"filters":         {Type: sdkaction.SchemaArray, Description: "Match any of these states: granted, limited, ungranted, available, or all."},
				"collapsedGroups": {Type: sdkaction.SchemaArray, Description: "API groups shown with only their first matching target."},
				"summary":         {Type: sdkaction.SchemaBoolean, Description: "Return the group directory and axes without rows."},
			},
			Required: []string{"resourceVersion"},
		},
		OutputSchema: &sdkaction.Schema{
			Properties: map[string]sdkaction.SchemaProperty{
				"resourceVersion":     {Type: sdkaction.SchemaString},
				"columns":             {Type: sdkaction.SchemaArray, Description: "Resource verb columns, including any literal wildcard verb declared for resources."},
				"rows":                {Type: sdkaction.SchemaArray, Description: "Resource targets, verb grants, and separately observed operation availability."},
				"urlColumns":          {Type: sdkaction.SchemaArray, Description: "Non-resource URL verb columns, including any literal wildcard verb declared for URLs."},
				"urlRows":             {Type: sdkaction.SchemaArray, Description: "Declared non-resource URL targets and their verb cells."},
				"catalogRevision":     {Type: sdkaction.SchemaString, Description: "Revision of this connection's permission target inventory."},
				"discoveryIncomplete": {Type: sdkaction.SchemaBoolean, Description: "Some discovery data needed for availability is unknown."},
				"nextCursor":          {Type: sdkaction.SchemaString, Description: "Next matching window, or empty when complete."},
				"groups":              {Type: sdkaction.SchemaArray, Description: "Scoped API groups matching the target search."},
				"urlCount":            {Type: sdkaction.SchemaInteger, Description: "Number of matching declared URL targets."},
			},
			Required: []string{"resourceVersion", "columns", "rows", "urlColumns", "urlRows", "catalogRevision", "discoveryIncomplete", "nextCursor", "groups", "urlCount"},
		},
	}
}

func (p *kubernetesProvider) rbacPermissionsAction(ctx context.Context, client *clients.ClientSet, binding nativeType, request resourcev2.ActionRequest) (resourcev2.Value, error) {
	snapshot, err := p.snapshot(request.Route)
	if err != nil {
		return resourcev2.Value{}, err
	}
	result, err := rbacPermissions(ctx, client, binding, request, &snapshot.rbacTargets)
	if err != nil {
		return resourcev2.Value{}, err
	}
	current, err := p.snapshot(request.Route)
	if err != nil || current.rbacTargets.revision != snapshot.rbacTargets.revision {
		return resourcev2.Value{}, resourcev2.NewError("RESET_REQUIRED", "The permission target inventory changed; start again")
	}
	if err := ctx.Err(); err != nil {
		return resourcev2.Value{}, err
	}
	return result, nil
}

func rbacPermissions(ctx context.Context, client *clients.ClientSet, binding nativeType, request resourcev2.ActionRequest, catalog *rbacTargetCatalog) (result resourcev2.Value, err error) {
	defer func() { err = editorSafeError(err) }()
	if err := ctx.Err(); err != nil {
		return resourcev2.Value{}, err
	}
	if client == nil || client.KubeClient == nil || catalog.revision == "" {
		return resourcev2.Value{}, resourcev2.NewError("UNAVAILABLE", "The Kubernetes client or discovery snapshot is unavailable")
	}
	if request.TypeTarget != nil {
		return resourcev2.Value{}, resourcev2.NewError("INVALID_REQUEST", "Declared permissions require an exact Role or ClusterRole record")
	}
	namespace, err := nativeIdentityNamespace(request.Reference.Address.Scope, binding.API.Namespaced)
	if err != nil {
		return resourcev2.Value{}, err
	}
	params, err := parseRBACPermissionsParams(request.Input, "Role or ClusterRole", nil)
	if err != nil {
		return resourcev2.Value{}, err
	}
	ref := request.Reference
	if ref.Address.ID == "" || ref.Incarnation == nil || *ref.Incarnation == "" {
		return resourcev2.Value{}, resourcev2.NewError("INVALID_REQUEST", "Declared permissions require a Role or ClusterRole name and incarnation")
	}
	scope := rbacTargetsAll
	if namespace != "" {
		scope = rbacTargetsNamespace
	}
	view, err := rbacView(catalog, request, params, scope, namespace, nil)
	if err != nil {
		return resourcev2.Value{}, err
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
	if string(metadata.UID) != *ref.Incarnation || metadata.ResourceVersion != params.version {
		return resourcev2.Value{}, resourcev2.NewError("CONFLICT", "Role or ClusterRole changed; reload it to read its declared permissions")
	}

	matrix, err := projectRBACPermissionsV1(ctx, metadata.ResourceVersion, rules, view)
	if err != nil {
		return resourcev2.Value{}, err
	}
	return matrix.value(ctx)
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
	ResourceVersion     string                `json:"resourceVersion"`
	Columns             []string              `json:"columns"`
	Rows                []rbacPermissionRowV1 `json:"rows"`
	URLColumns          []string              `json:"urlColumns"`
	URLRows             []rbacPermissionRowV1 `json:"urlRows"`
	CatalogRevision     string                `json:"catalogRevision"`
	DiscoveryIncomplete bool                  `json:"discoveryIncomplete"`
	NextCursor          string                `json:"nextCursor"`
	Groups              []string              `json:"groups"`
	URLCount            int                   `json:"urlCount"`
}

type rbacPermissionRowV1 struct {
	ID             string              `json:"id"`
	Group          string              `json:"group"`
	Resource       string              `json:"resource"`
	NonResourceURL string              `json:"nonResourceURL"`
	Cells          map[string][]string `json:"cells"`      // Absent = not granted; nil = unrestricted.
	Operations     map[string]string   `json:"operations"` // Absent = not known from discovery.
	workload       *rbacWorkloadRow
}

type rbacWorkloadRow struct {
	cells        map[string]int
	coverage     map[string]rbacCoverageFlags
	evidence     map[string]map[string]int
	scopeUnknown bool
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
		"resourceVersion":     {Kind: "string", String: r.ResourceVersion},
		"columns":             rbacStringList(r.Columns),
		"rows":                rows,
		"urlColumns":          rbacStringList(r.URLColumns),
		"urlRows":             urlRows,
		"catalogRevision":     {Kind: "string", String: r.CatalogRevision},
		"discoveryIncomplete": {Kind: "bool", Bool: r.DiscoveryIncomplete},
		"nextCursor":          {Kind: "string", String: r.NextCursor},
		"groups":              rbacStringList(r.Groups),
		"urlCount":            {Kind: "int64", Int: strconv.Itoa(r.URLCount)},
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
		var cells map[string]resourcev2.Value
		if row.workload != nil {
			var err error
			cells, err = rbacReferencesValue(ctx, row.workload.cells)
			if err != nil {
				return resourcev2.Value{}, err
			}
		} else {
			cells = make(map[string]resourcev2.Value, len(row.Cells))
			for verb, names := range row.Cells {
				if err := ctx.Err(); err != nil {
					return resourcev2.Value{}, err
				}
				cells[verb] = rbacGrantValue(names)
			}
		}
		operations := make(map[string]resourcev2.Value, len(row.Operations))
		for verb, status := range row.Operations {
			operations[verb] = resourcev2.Value{Kind: "string", String: status}
		}
		fields := map[string]resourcev2.Value{
			"id":             {Kind: "string", String: row.ID},
			"group":          {Kind: "string", String: row.Group},
			"resource":       {Kind: "string", String: row.Resource},
			"nonResourceURL": {Kind: "string", String: row.NonResourceURL},
			"cells":          {Kind: "map", Map: cells},
			"operations":     {Kind: "map", Map: operations},
		}
		if row.workload != nil {
			evidence := make(map[string]resourcev2.Value, len(row.workload.evidence))
			for verb, sources := range row.workload.evidence {
				grants, err := rbacReferencesValue(ctx, sources)
				if err != nil {
					return resourcev2.Value{}, err
				}
				evidence[verb] = resourcev2.Value{Kind: "map", Map: grants}
			}
			fields["evidence"] = resourcev2.Value{Kind: "map", Map: evidence}
			coverage := make(map[string]resourcev2.Value, len(row.workload.coverage))
			for verb, flags := range row.workload.coverage {
				coverage[verb] = resourcev2.Value{Kind: "int64", Int: strconv.Itoa(int(flags))}
			}
			fields["coverage"] = resourcev2.Value{Kind: "map", Map: coverage}
			fields["scopeUnknown"] = resourcev2.Value{Kind: "bool", Bool: row.workload.scopeUnknown}
		}
		values[i] = resourcev2.Value{Kind: "map", Map: fields}
	}
	return resourcev2.Value{Kind: "list", List: values}, nil
}

func rbacReferencesValue(ctx context.Context, refs map[string]int) (map[string]resourcev2.Value, error) {
	values := make(map[string]resourcev2.Value, len(refs))
	for key, ref := range refs {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if ref == 0 {
			values[key] = resourcev2.Value{Kind: "null"}
		} else {
			values[key] = resourcev2.Value{Kind: "int64", Int: strconv.Itoa(ref - 1)}
		}
	}
	return values, nil
}

func rbacGrantValue(names []string) resourcev2.Value {
	if names == nil {
		return resourcev2.Value{Kind: "null"}
	}
	return rbacStringList(names)
}

func rbacStringList(strings []string) resourcev2.Value {
	values := make([]resourcev2.Value, len(strings))
	for i, text := range strings {
		values[i] = resourcev2.Value{Kind: "string", String: text}
	}
	return resourcev2.Value{Kind: "list", List: values}
}
