package resource

import (
	"slices"
	"strings"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// Each native type declares how a host that reads type presentation draws it with no screen of its own (resourcev2.TypePresentation; the SDK sends it only to a host that
// announced it). A type of a built-in group says what this file's table says and nothing a cluster says. Any other type is grouped as a custom resource and takes its
// columns, status word and conditions from its CustomResourceDefinition (native_printer_columns.go), when the watch has read one that says them.

// nativeCustomResourcesGroup is the grouping word of a type outside the built-in groups, which the plugin's sidebar reads. A host reads none of it.
const nativeCustomResourcesGroup = "custom-resources"

// What the presentations of all types of one catalog may add to it. The transport refuses a whole catalog of more than 262,144 messages, 1,048,576 fields or 32 MiB, and each
// type's own bounds allow a cluster of many definitions to pass those, so presentations take at most a quarter of the first two and an eighth of the last.
const (
	nativeCatalogHintNodes  = 1 << 16
	nativeCatalogHintFields = 1 << 18
	nativeCatalogHintBytes  = 4 << 20
)

var (
	nativeCreatedField = resourcev2.FieldPath{"metadata", "creationTimestamp"}
	nativePhaseField   = resourcev2.FieldPath{"status", "phase"}
	// The paths the server owns: a person never writes them, and a diff of an edit leaves them out.
	nativeReadOnlyPaths = []resourcev2.FieldPath{
		{"status"}, {"metadata", "uid"}, {"metadata", "resourceVersion"}, {"metadata", "generation"},
		nativeCreatedField, {"metadata", "managedFields"}, {"metadata", "selfLink"},
	}
	nativeConditionsPath    = resourcev2.FieldPath{"status", "conditions"}
	nativeBuiltinConditions = &resourcev2.ConditionsHint{
		Path: nativeConditionsPath, Type: "type", Status: "status", Reason: "reason", Message: "message", Time: "lastTransitionTime",
	}
)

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

// nativeBasePresentation is what a type declares whatever the cluster says of it: where its creation time is, what the server owns and its grouping word.
func nativeBasePresentation(binding nativeType) *resourcev2.TypePresentation {
	presentation := &resourcev2.TypePresentation{CreatedField: nativeCreatedField, ReadOnlyPaths: nativeReadOnlyPaths}
	if !nativeBuiltinGroup(binding.GVR.Group) {
		presentation.Group = nativeCustomResourcesGroup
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
	return presentation
}

// nativeCatalogPresentations is the presentation of each type of a catalog, within the catalog's budget, and how many types went without their hints. The built-in types come
// first and then the others by definition name. Every type takes its base first, so that the grouping word outlasts the hints; then each takes its hints, until the first whose
// hints do not fit, after which none does.
func nativeCatalogPresentations(bindings map[string]nativeType) (map[string]*resourcev2.TypePresentation, int) {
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

	budget := nativePresentationCost{nodes: nativeCatalogHintNodes, fields: nativeCatalogHintFields, bytes: nativeCatalogHintBytes}
	presentations := make(map[string]*resourcev2.TypePresentation, len(order))
	for _, typ := range order {
		base := nativeBasePresentation(bindings[typ.token])
		if !budget.take(nativeCostOf(base)) {
			break
		}
		presentations[typ.token] = base
	}
	left, spent := 0, false
	for _, typ := range order {
		base := presentations[typ.token]
		full := nativeTypePresentation(bindings[typ.token])
		if len(full.Columns) == 0 && len(full.StatusField) == 0 && full.ConditionsField == nil {
			continue
		}
		if base != nil && !spent {
			extra, paid := nativeCostOf(full), nativeCostOf(base)
			extra.nodes, extra.fields, extra.bytes = extra.nodes-paid.nodes, extra.fields-paid.fields, extra.bytes-paid.bytes
			if budget.take(extra) {
				presentations[typ.token] = full
				continue
			}
		}
		spent = true
		left++
	}
	return presentations, left
}

// nativePresentationCost is what a presentation adds to an encoded catalog: protobuf messages, field occurrences and, roughly, bytes.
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
	for _, path := range p.ReadOnlyPaths {
		cost.path(path)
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
