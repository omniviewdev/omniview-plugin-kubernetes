package resource

import (
	_ "embed"
	"encoding/json"
	"slices"
	"strings"
	"sync"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
)

// Each native type declares how a host that reads type presentation draws it with no screen of its own (resourcev2.TypePresentation; the SDK sends it only to a host that
// announced it). A type of a built-in group says what this file's table says and nothing a cluster says. Any other type is grouped as a custom resource and takes its
// columns, status word and conditions from its CustomResourceDefinition (native_printer_columns.go), when the watch has read one that says them.

// nativeCustomResourcesGroup is the grouping word of a type outside the built-in groups, which the plugin's sidebar reads. A host reads none of it.
const nativeCustomResourcesGroup = "custom-resources"

// What is kept free of a frame beside the catalog and its presentations: the envelope of the response, and what the SDK's controller adds to the catalog it serves.
const (
	nativeCatalogReserveNodes  = 1 << 14
	nativeCatalogReserveFields = 1 << 16
	nativeCatalogReserveBytes  = 1 << 20
)

var (
	nativeCreatedField = resourcev2.FieldPath{"metadata", "creationTimestamp"}
	// Where an object says when it was asked to go.
	nativeLeavingField = resourcev2.FieldPath{"metadata", "deletionTimestamp"}
	nativePhaseField   = resourcev2.FieldPath{"status", "phase"}
	// The paths the server owns: a person never writes them, and a diff of an edit leaves them out. A status is one of them only
	// where a subresource of its own writes it.
	nativeReadOnlyWithStatus = append([]resourcev2.FieldPath{{"status"}}, nativeReadOnly...)
	// What names a record's own type is the server's too: an update cannot change it.
	nativeReadOnly          = append([]resourcev2.FieldPath{{"apiVersion"}, {"kind"}}, nativeServerMetadata...)
	nativeConditionsPath    = resourcev2.FieldPath{"status", "conditions"}
	nativeBuiltinConditions = &resourcev2.ConditionsHint{
		Path: nativeConditionsPath, Type: "type", Status: "status", Reason: "reason", Message: "message", Time: "lastTransitionTime",
	}
	// The status word of a custom resource with conditions: its Ready condition's, else its Available condition's. With neither
	// its phase stands, where it has one. A built-in type keeps its phase: a Pod that finished is not ready and has succeeded.
	nativeStatusConditions = []resourcev2.StatusCondition{
		{Type: "Ready", True: "Ready", False: "Not ready"},
		{Type: "Available", True: "Available", False: "Unavailable"},
	}
	nativeStatusRoles = map[string]string{
		"Ready": resourcev2.StatusRoleHealthy, "Not ready": resourcev2.StatusRoleAttention,
		"Available": resourcev2.StatusRoleHealthy, "Unavailable": resourcev2.StatusRoleAttention,
	}
)

// pagedTypes are the types that have a page of the plugin's own: ui/src/kinds, whose test (pagedTypes.test.ts) holds the file to its pages.
//
//go:embed paged_types.json
var pagedTypes []byte

var nativePagedTypes = sync.OnceValue(func() map[string]bool {
	var listed []string
	if err := json.Unmarshal(pagedTypes, &listed); err != nil {
		panic(err) // The file is part of the build.
	}
	paged := make(map[string]bool, len(listed))
	for _, one := range listed {
		paged[one] = true
	}
	return paged
})

// nativeBuiltinStatus says what the status of each built-in kind that has one holds: a phase, conditions or both.
var nativeBuiltinStatus = map[[2]string]struct{ phase, conditions bool }{
	{"", "namespaces"}:             {phase: true, conditions: true},
	{"", "nodes"}:                  {conditions: true},
	{"", "persistentvolumeclaims"}: {phase: true, conditions: true},
	{"", "persistentvolumes"}:      {phase: true},
	{"", "pods"}:                   {phase: true, conditions: true},
	{"", "replicationcontrollers"}: {conditions: true},
	{"", "services"}:               {conditions: true},
	{"apiextensions.k8s.io", "customresourcedefinitions"}: {conditions: true},
	{"apiregistration.k8s.io", "apiservices"}:             {conditions: true},
	{"apps", "daemonsets"}:                                {conditions: true},
	{"apps", "deployments"}:                               {conditions: true},
	{"apps", "replicasets"}:                               {conditions: true},
	{"apps", "statefulsets"}:                              {conditions: true},
	{"autoscaling", "horizontalpodautoscalers"}:           {conditions: true},
	{"batch", "jobs"}:                                     {conditions: true},
	{"certificates.k8s.io", "certificatesigningrequests"}: {conditions: true},
	{"policy", "poddisruptionbudgets"}:                    {conditions: true},
}

// nativeBasePresentation is what a type declares whatever its definition says of it: where its creation time is, what the server owns and its grouping word.
func nativeBasePresentation(binding nativeType) *resourcev2.TypePresentation {
	presentation := &resourcev2.TypePresentation{CreatedField: nativeCreatedField, ReadOnlyPaths: nativeReadOnly}
	if nativeStatusSubresource(binding) {
		presentation.ReadOnlyPaths = nativeReadOnlyWithStatus
	}
	if !nativeBuiltinGroup(binding.GVR.Group) {
		presentation.Group = nativeCustomResourcesGroup
	}
	// The host draws the pages of what the plugin has none for, and says Deleting over its conditions while this holds a time. A page of the plugin's own says it by itself.
	if !nativeBuiltinGroup(binding.GVR.Group) || !nativePagedTypes()["k8s:"+binding.GVR.Group+"/"+binding.GVR.Resource] {
		presentation.LeavingField = nativeLeavingField
	}
	return presentation
}

// nativeTypePresentation is a type's base presentation with its hints.
func nativeTypePresentation(binding nativeType) *resourcev2.TypePresentation {
	presentation := nativeBasePresentation(binding)
	var phase, conditions bool
	if !nativeBuiltinGroup(binding.GVR.Group) {
		if definition := binding.Definition; definition != nil {
			presentation.Columns = definition.Columns
			presentation.ConditionsField = definition.Conditions
			phase = definition.Phase
			// Conditions with no status give no word of the type's.
			if definition.Conditions != nil && !definition.Conditions.WithoutStatus {
				presentation.StatusConditions, presentation.StatusRoles = nativeStatusConditions, nativeStatusRoles
			}
		}
	} else {
		status := nativeBuiltinStatus[[2]string{binding.GVR.Group, binding.GVR.Resource}]
		phase, conditions = status.phase, status.conditions
	}
	if phase {
		presentation.StatusField = nativePhaseField
	}
	if conditions {
		presentation.ConditionsField = nativeBuiltinConditions
	}
	if binding.GVR.Group == "argoproj.io" && binding.GVR.Resource == "applications" {
		nativeArgoStatus(presentation)
	}
	return presentation
}

// Argo CD's applications say how they are in two words of their status: whether they are as their source says (sync), and
// whether what they made works (health). The roles are of those words; the health is the application's status.
var (
	nativeArgoSync   = resourcev2.FieldPath{"status", "sync", "status"}
	nativeArgoHealth = resourcev2.FieldPath{"status", "health", "status"}
	nativeArgoRoles  = map[string]string{
		"Synced": resourcev2.StatusRoleHealthy, "OutOfSync": resourcev2.StatusRoleAttention,
		"Healthy": resourcev2.StatusRoleHealthy, "Progressing": resourcev2.StatusRoleProgress, "Degraded": resourcev2.StatusRoleError,
		"Missing": resourcev2.StatusRoleError, "Suspended": resourcev2.StatusRoleStopped, "Unknown": resourcev2.StatusRoleAttention,
	}
)

// nativeArgoStatus draws the two words as statuses, where the definition has a column of them.
func nativeArgoStatus(presentation *resourcev2.TypePresentation) {
	// The columns are the definition's, which other catalogs read.
	presentation.Columns = slices.Clone(presentation.Columns)
	for i := range presentation.Columns {
		column := &presentation.Columns[i]
		health := slices.Equal(column.Path, nativeArgoHealth)
		if !health && !slices.Equal(column.Path, nativeArgoSync) {
			continue
		}
		column.Cell = resourcev2.CellKindStatus
		presentation.StatusRoles = nativeArgoRoles
		if health {
			presentation.StatusField = nativeArgoHealth
		}
	}
}

// nativeCatalogRoom is what a catalog that declares no presentation leaves of the frame that carries it. The transport refuses a whole catalog of more than
// resourcev2.MaxValueNodes messages, resourcev2.MaxWireFields fields or resourcev2.MaxMessageBytes, and each type's own bounds allow a cluster of many definitions to pass
// those, so presentations take only what is left. A catalog that is over a bound without any leaves none.
func nativeCatalogRoom(catalog resourcev2.Catalog) nativePresentationCost {
	encoded, err := resourcev2.ToProtoCatalog(catalog)
	if err != nil {
		return nativePresentationCost{}
	}
	var used nativePresentationCost
	used.count(encoded.ProtoReflect())
	return nativePresentationCost{
		nodes:  resourcev2.MaxValueNodes - nativeCatalogReserveNodes - used.nodes,
		fields: resourcev2.MaxWireFields - nativeCatalogReserveFields - used.fields,
		bytes:  resourcev2.MaxMessageBytes - nativeCatalogReserveBytes - proto.Size(encoded),
	}
}

// count adds a message and everything in it, as the transport counts a frame: every message, and every occurrence of a field.
func (c *nativePresentationCost) count(message protoreflect.Message) {
	c.nodes++
	message.Range(func(field protoreflect.FieldDescriptor, value protoreflect.Value) bool {
		switch {
		case field.IsMap():
			entries := value.Map()
			// Each entry is a message of a key and a value.
			c.nodes += entries.Len()
			c.fields += 3 * entries.Len()
			if field.MapValue().Kind() == protoreflect.MessageKind {
				entries.Range(func(_ protoreflect.MapKey, entry protoreflect.Value) bool {
					c.count(entry.Message())
					return true
				})
			}
		case field.IsList():
			list := value.List()
			c.fields += list.Len()
			if field.Kind() == protoreflect.MessageKind {
				for i := range list.Len() {
					c.count(list.Get(i).Message())
				}
			}
		default:
			c.fields++
			if field.Kind() == protoreflect.MessageKind {
				c.count(value.Message())
			}
		}
		return true
	})
}

// nativeCatalogPresentations is the presentation of each type that fits in room, and how many types went without the whole of theirs. Room is taken in three passes, each in
// the order of the types: the built-in ones, then the others by definition name. First what every type that can be edited keeps the server's own places by; then the word
// every custom resource that can be listed is grouped by; then, only when all of that was taken, the whole presentation of each type, its hints among it. The first that
// does not fit ends its pass.
func nativeCatalogPresentations(bindings map[string]nativeType, room nativePresentationCost) (map[string]*resourcev2.TypePresentation, int) {
	type named struct {
		token, name string
		custom      bool
	}
	order := make([]named, 0, len(bindings))
	for token, binding := range bindings {
		order = append(order, named{token: token, name: binding.GVR.Resource + "." + binding.GVR.Group, custom: !nativeBuiltinGroup(binding.GVR.Group)})
	}
	slices.SortFunc(order, func(a, b named) int {
		if a.custom != b.custom {
			if b.custom {
				return -1
			}
			return 1
		}
		return strings.Compare(a.name, b.name)
	})

	presentations := make(map[string]*resourcev2.TypePresentation, len(order))
	// pass gives each type what more says of it in place of what it holds, nil for nothing, and takes of room what that adds. It says how many types it gave something, and
	// whether all of it fitted.
	pass := func(more func(binding nativeType, held *resourcev2.TypePresentation) *resourcev2.TypePresentation) (given int, all bool) {
		for _, typ := range order {
			held := presentations[typ.token]
			next := more(bindings[typ.token], held)
			if next == nil {
				continue
			}
			cost := nativeCostOf(next)
			if held != nil {
				paid := nativeCostOf(held)
				cost.nodes, cost.fields, cost.bytes = cost.nodes-paid.nodes, cost.fields-paid.fields, cost.bytes-paid.bytes
			}
			if !room.take(cost) {
				return given, false
			}
			presentations[typ.token] = next
			given++
		}
		return given, true
	}
	_, protected := pass(func(binding nativeType, _ *resourcev2.TypePresentation) *resourcev2.TypePresentation {
		if !verbSliceContains(binding.API.Verbs, "update") {
			return nil
		}
		return &resourcev2.TypePresentation{ReadOnlyPaths: nativeBasePresentation(binding).ReadOnlyPaths}
	})
	_, grouped := pass(func(binding nativeType, held *resourcev2.TypePresentation) *resourcev2.TypePresentation {
		if nativeBuiltinGroup(binding.GVR.Group) || !verbSliceContains(binding.API.Verbs, "list") {
			return nil
		}
		next := &resourcev2.TypePresentation{Group: nativeCustomResourcesGroup}
		if held != nil {
			next.ReadOnlyPaths = held.ReadOnlyPaths
		}
		return next
	})
	whole := 0
	if protected && grouped {
		whole, _ = pass(func(binding nativeType, _ *resourcev2.TypePresentation) *resourcev2.TypePresentation {
			return nativeTypePresentation(binding)
		})
	}
	return presentations, len(order) - whole
}

// nativePresentationCost is what something takes of an encoded frame: protobuf messages, field occurrences and bytes.
type nativePresentationCost struct{ nodes, fields, bytes int }

func (c *nativePresentationCost) take(cost nativePresentationCost) bool {
	if cost.nodes > c.nodes || cost.fields > c.fields || cost.bytes > c.bytes {
		return false
	}
	c.nodes, c.fields, c.bytes = c.nodes-cost.nodes, c.fields-cost.fields, c.bytes-cost.bytes
	return true
}

func (c *nativePresentationCost) path(path resourcev2.FieldPath) {
	if len(path) == 0 {
		return
	}
	c.nodes++
	c.fields += 1 + len(path)
	for _, segment := range path {
		c.bytes += len(segment) + 2
	}
}

// Each member of a message is one field and a tag and a length of at most a few bytes beside its text.
const (
	nativeMessageMembers = 6
	nativeMessageBytes   = 24
)

func nativeCostOf(p *resourcev2.TypePresentation) nativePresentationCost {
	cost := nativePresentationCost{nodes: 1, fields: nativeMessageMembers, bytes: len(p.Group) + nativeMessageBytes}
	cost.path(p.CreatedField)
	cost.path(p.StatusField)
	cost.path(p.LeavingField)
	for _, path := range p.ReadOnlyPaths {
		cost.path(path)
	}
	// Each entry of a map is a message of a key and a value.
	for word, role := range p.StatusRoles {
		cost.nodes++
		cost.fields += 3
		cost.bytes += len(word) + len(role) + nativeMessageBytes
	}
	for i := range p.StatusConditions {
		condition := &p.StatusConditions[i]
		cost.nodes++
		cost.fields += nativeMessageMembers
		cost.bytes += len(condition.Type) + len(condition.True) + len(condition.False) + nativeMessageBytes
	}
	for i := range p.Columns {
		column := &p.Columns[i]
		cost.nodes++
		cost.fields += nativeMessageMembers
		cost.bytes += len(column.ID) + len(column.Title) + len(column.Description) + len(column.Cell) + nativeMessageBytes
		cost.path(column.Path)
	}
	if c := p.ConditionsField; c != nil {
		cost.nodes++
		cost.fields += nativeMessageMembers
		cost.bytes += len(c.Type) + len(c.Status) + len(c.Reason) + len(c.Message) + len(c.Time) + nativeMessageBytes
		cost.path(c.Path)
	}
	return cost
}
