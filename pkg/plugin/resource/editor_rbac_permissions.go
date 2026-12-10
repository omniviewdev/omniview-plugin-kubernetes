package resource

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"maps"
	"slices"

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
				"rows":            {Type: resourcev2.SchemaArray, Description: "Exact resource target patterns and their explicitly granted verbs."},
				"urlColumns":      {Type: resourcev2.SchemaArray, Description: "Non-resource URL verb columns, including any literal wildcard verb declared for URLs."},
				"urlRows":         {Type: resourcev2.SchemaArray, Description: "Exact non-resource URL patterns and their explicitly granted verbs."},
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
	ID             string   `json:"id"`
	Group          string   `json:"group"`
	Resource       string   `json:"resource"`
	ResourceNames  []string `json:"resourceNames"`
	NonResourceURL string   `json:"nonResourceURL"`
	Verbs          []string `json:"verbs"`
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
		values[i] = resourcev2.Value{Kind: "map", Map: map[string]resourcev2.Value{
			"id":             {Kind: "string", String: row.ID},
			"group":          {Kind: "string", String: row.Group},
			"resource":       {Kind: "string", String: row.Resource},
			"resourceNames":  rbacStringList(row.ResourceNames),
			"nonResourceURL": {Kind: "string", String: row.NonResourceURL},
			"verbs":          rbacStringList(row.Verbs),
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

type rbacPermissionTarget struct {
	group, resource, namesKey, url string
	nonResource                    bool
}

func appendRBACKeyPart(key []byte, part string) []byte {
	return append(binary.AppendUvarint(key, uint64(len(part))), part...)
}

// Row IDs identify only the target, not the verbs, source version, or input order.
func (t rbacPermissionTarget) id() string {
	var buffer [128]byte
	var key []byte
	if t.nonResource {
		key = append(append(buffer[:0], 'u'), t.url...)
	} else {
		key = appendRBACKeyPart(append(buffer[:0], 'r'), t.group)
		key = appendRBACKeyPart(key, t.resource)
		key = append(key, t.namesKey...)
	}
	digest := sha256.Sum256(key)
	return hex.EncodeToString(digest[:])
}

type rbacPermissionGrant struct {
	names []string
	verbs map[string]struct{}
}

// The output limit cannot bound repeated work on grants that collapse into the
// same rows. Allow overlap, but bound attempted target/verb visits and text hashed.
const (
	rbacPermissionsWorkLimit     = 4 * resourcev2.MaxValueNodes
	rbacPermissionsWorkTextLimit = 4 * resourcev2.MaxDocumentBytes
)

type rbacPermissionsProjection struct {
	grants, urlGrants map[rbacPermissionTarget]rbacPermissionGrant
	nodes, textBytes  int
	work, workText    int
}

// Bound the expanded target set and repeated strings before materializing Values.
// The SDK additionally checks the complete encoded size, including wire overhead.
func (p *rbacPermissionsProjection) charge(nodes, textBytes int) error {
	p.nodes += nodes
	p.textBytes += textBytes
	if p.nodes > resourcev2.MaxValueNodes || p.textBytes > resourcev2.MaxDocumentBytes {
		return resourcev2.NewError("RESOURCE_LIMIT", "Declared permissions exceed the action result limit")
	}
	return nil
}

func (p *rbacPermissionsProjection) add(ctx context.Context, target rbacPermissionTarget, names, verbs []string, nameBytes, verbBytes int) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	targetBytes := len(target.group) + len(target.resource) + len(target.url)
	p.work += 1 + len(verbs)
	p.workText += targetBytes + len(target.namesKey) + verbBytes
	if p.work > rbacPermissionsWorkLimit || p.workText > rbacPermissionsWorkTextLimit {
		return resourcev2.NewError("RESOURCE_LIMIT", "Declared permissions exceed the rule expansion limit")
	}
	grants := p.grants
	if target.nonResource {
		grants = p.urlGrants
	}
	grant, found := grants[target]
	if !found {
		// One map and six field Values, then the names within the list.
		if err := p.charge(7+len(names), 2*sha256.Size+targetBytes+nameBytes); err != nil {
			return err
		}
		grant = rbacPermissionGrant{names: names, verbs: make(map[string]struct{})}
		grants[target] = grant
	}
	for _, verb := range verbs {
		if _, found := grant.verbs[verb]; found {
			continue
		}
		if err := p.charge(1, len(verb)); err != nil {
			return err
		}
		grant.verbs[verb] = struct{}{}
	}
	return nil
}

func projectRBACPermissionsV1(ctx context.Context, version string, rules []rbacv1.PolicyRule) (rbacPermissionsV1, error) {
	projection := rbacPermissionsProjection{
		grants:    make(map[rbacPermissionTarget]rbacPermissionGrant),
		urlGrants: make(map[rbacPermissionTarget]rbacPermissionGrant),
		nodes:     6, // Root map and its five fields.
		textBytes: len(version),
	}
	resourceVerbs, urlVerbs := make(map[string]struct{}), make(map[string]struct{})
	for _, rule := range rules {
		if err := ctx.Err(); err != nil {
			return rbacPermissionsV1{}, err
		}
		if len(rule.Verbs) == 0 {
			return rbacPermissionsV1{}, invalidRBACRoleRead()
		}
		verbs := sortedRBACSet(rule.Verbs)
		verbBytes := rbacTextBytes(verbs)
		declared := resourceVerbs
		switch {
		case len(rule.NonResourceURLs) != 0:
			if len(rule.APIGroups) != 0 || len(rule.Resources) != 0 || len(rule.ResourceNames) != 0 {
				return rbacPermissionsV1{}, invalidRBACRoleRead()
			}
			declared = urlVerbs
			for _, url := range sortedRBACSet(rule.NonResourceURLs) {
				if err := projection.add(ctx, rbacPermissionTarget{url: url, nonResource: true}, nil, verbs, 0, verbBytes); err != nil {
					return rbacPermissionsV1{}, err
				}
			}
		case len(rule.APIGroups) != 0 && len(rule.Resources) != 0:
			names := sortedRBACSet(rule.ResourceNames)
			var namesBuffer [128]byte
			namesKey := namesBuffer[:0]
			nameBytes := 0
			for _, name := range names {
				namesKey = appendRBACKeyPart(namesKey, name)
				nameBytes += len(name)
			}
			key := rbacPermissionTarget{namesKey: string(namesKey)}
			resources := sortedRBACSet(rule.Resources)
			for _, group := range sortedRBACSet(rule.APIGroups) {
				key.group = group
				for _, resource := range resources {
					key.resource = resource
					if err := projection.add(ctx, key, names, verbs, nameBytes, verbBytes); err != nil {
						return rbacPermissionsV1{}, err
					}
				}
			}
		default:
			return rbacPermissionsV1{}, invalidRBACRoleRead()
		}
		for _, verb := range verbs {
			declared[verb] = struct{}{}
		}
	}

	columns := rbacPermissionColumns(resourceVerbs, []string{"get", "list", "watch", "create", "update", "patch", "delete", "deletecollection"})
	urlColumns := rbacPermissionColumns(urlVerbs, []string{"get", "head", "post", "put", "patch", "delete", "options", "connect", "trace"})
	if err := projection.charge(len(columns)+len(urlColumns), rbacTextBytes(columns)+rbacTextBytes(urlColumns)); err != nil {
		return rbacPermissionsV1{}, err
	}
	rows, err := rbacPermissionRows(ctx, projection.grants)
	if err != nil {
		return rbacPermissionsV1{}, err
	}
	urlRows, err := rbacPermissionRows(ctx, projection.urlGrants)
	if err != nil {
		return rbacPermissionsV1{}, err
	}
	return rbacPermissionsV1{ResourceVersion: version, Columns: columns, Rows: rows, URLColumns: urlColumns, URLRows: urlRows}, nil
}

func rbacPermissionRows(ctx context.Context, grants map[rbacPermissionTarget]rbacPermissionGrant) ([]rbacPermissionRowV1, error) {
	rows := make([]rbacPermissionRowV1, 0, len(grants))
	for key, grant := range grants {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		names := grant.names
		if len(names) == 0 {
			names = []string{}
		}
		verbs := slices.AppendSeq(make([]string, 0, len(grant.verbs)), maps.Keys(grant.verbs))
		slices.Sort(verbs)
		rows = append(rows, rbacPermissionRowV1{
			ID:             key.id(),
			Group:          key.group,
			Resource:       key.resource,
			ResourceNames:  names,
			NonResourceURL: key.url,
			Verbs:          verbs,
		})
	}
	slices.SortFunc(rows, compareRBACPermissionRows)
	return rows, ctx.Err()
}

// A rule's terms are sets. Copy only if the caller's slice needs normalization.
func sortedRBACSet(values []string) []string {
	for i := 1; i < len(values); i++ {
		if values[i-1] >= values[i] {
			ordered := slices.Clone(values)
			slices.Sort(ordered)
			return slices.Compact(ordered)
		}
	}
	return values
}

func rbacPermissionColumns(declared map[string]struct{}, defaults []string) []string {
	if len(declared) == 0 {
		return []string{}
	}
	for _, verb := range defaults {
		delete(declared, verb)
	}
	columns := append(make([]string, 0, len(defaults)+len(declared)), defaults...)
	columns = slices.AppendSeq(columns, maps.Keys(declared))
	slices.Sort(columns[len(defaults):])
	return columns
}

func rbacTextBytes(terms []string) int {
	total := 0
	for _, term := range terms {
		total += len(term)
	}
	return total
}

func compareRBACPermissionRows(a, b rbacPermissionRowV1) int {
	if order := cmp.Compare(a.NonResourceURL, b.NonResourceURL); order != 0 {
		return order
	}
	if order := cmp.Compare(a.Group, b.Group); order != 0 {
		return order
	}
	if order := cmp.Compare(a.Resource, b.Resource); order != 0 {
		return order
	}
	if order := slices.Compare(a.ResourceNames, b.ResourceNames); order != 0 {
		return order
	}
	return cmp.Compare(a.ID, b.ID)
}
