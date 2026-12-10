package resource

import (
	"bytes"
	"context"
	"encoding/json"
	"math"
	"reflect"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/util/managedfields"
	kubeyaml "k8s.io/apimachinery/pkg/util/yaml"
	"k8s.io/client-go/rest"
	"k8s.io/kube-openapi/pkg/validation/spec"
	"sigs.k8s.io/structured-merge-diff/v6/fieldpath"
	smdschema "sigs.k8s.io/structured-merge-diff/v6/schema"
	smdtyped "sigs.k8s.io/structured-merge-diff/v6/typed"
	smdvalue "sigs.k8s.io/structured-merge-diff/v6/value"
)

func nativeApplyDraft(request resourcev2.ApplyRequest, gvk schema.GroupVersionKind, namespace string) (*unstructured.Unstructured, error) {
	body, err := resourcev2.NativeFromValue(request.Input)
	if err != nil {
		return nil, resourcev2.NewError("INVALID_REQUEST", "The Kubernetes draft is not a valid native value")
	}
	object, ok := body.(map[string]any)
	if !ok {
		return nil, resourcev2.NewError("INVALID_REQUEST", "The Kubernetes draft must be an object")
	}
	draft := &unstructured.Unstructured{Object: object}
	metadata, _ := object["metadata"].(map[string]any)
	if draft.GroupVersionKind() != gvk || metadata["name"] != request.Reference.Address.ID ||
		(namespace != "" && metadata["namespace"] != namespace) {
		return nil, resourcev2.NewError("INVALID_REQUEST", "The Kubernetes draft does not match the reviewed API version, kind, name, and namespace")
	}
	for key, expected := range map[string]string{"namespace": namespace, "uid": *request.Reference.Incarnation, "resourceVersion": request.ExpectedRevision} {
		if value, ok := metadata[key]; ok && value != expected {
			return nil, resourcev2.NewError("INVALID_REQUEST", "The Kubernetes draft changes reviewed identity or revision metadata")
		}
	}
	if nativeApplyHasProtectedAnnotations(object) {
		return nil, nativeApplyProtectedAnnotationsUnsupported()
	}
	editable := nativeApplyEditable(draft)
	if _, err := nativeMutationJSON(editable.Object); err != nil {
		return nil, err
	}
	return editable, nil
}

type nativeApplyPlan struct {
	patch    []byte
	topology string
	draft    *smdtyped.TypedValue
	presence *fieldpath.Set
}

func (p *kubernetesProvider) nativeApplyIntent(ctx context.Context, client rest.Interface, live, draft *unstructured.Unstructured, gvk schema.GroupVersionKind) (nativeApplyPlan, error) {
	// Read the server's SSA topology for the exact served version. This does
	// not depend on the editor obtaining or understanding an auxiliary schema.
	document, lease, err := fetchNativeSchema(ctx, client, gvk.GroupVersion(), &p.schemaBudget)
	if err != nil || document.roots[gvk] == "" {
		lease.Release()
		return nativeApplyPlan{}, nativeApplyPreparationError(ctx, err, "The Kubernetes server did not provide the exact apply topology")
	}
	defer lease.Release()
	var openapi struct {
		Components struct {
			Schemas map[string]*spec.Schema `json:"schemas"`
		} `json:"components"`
	}
	if err := json.Unmarshal(document.Document, &openapi); err != nil {
		return nativeApplyPlan{}, resourcev2.NewError("UNSUPPORTED", "The Kubernetes server provided an invalid apply topology")
	}
	converter, err := managedfields.NewTypeConverter(openapi.Components.Schemas, false)
	if err != nil {
		return nativeApplyPlan{}, resourcev2.NewError("UNSUPPORTED", "The Kubernetes server apply topology is not supported")
	}
	plan, err := nativeApplyFields(converter, live, draft)
	plan.topology = document.Revision
	return plan, err
}

func nativeApplyFields(converter managedfields.TypeConverter, live, draft *unstructured.Unstructured) (nativeApplyPlan, error) {
	baseline := nativeApplyEditable(live)
	var numbers nativeApplyNumberFlags
	numbers.normalize(baseline.Object)
	numbers.normalize(draft.Object)
	const intBoundary = nativeApplyFloatAtIntLimit | nativeApplyIntRoundedToLimit
	if numbers&intBoundary == intBoundary {
		return nativeApplyPlan{}, resourcev2.NewError("UNSUPPORTED", "Kubernetes apply cannot safely compare the integer and double at the signed 64-bit boundary")
	}
	before, err := converter.ObjectToTyped(baseline)
	if err != nil {
		return nativeApplyPlan{}, resourcev2.NewError("UNSUPPORTED", "The live Kubernetes object does not match the server apply topology")
	}
	after, err := converter.ObjectToTyped(draft)
	if err != nil {
		return nativeApplyPlan{}, resourcev2.NewError("INVALID_REQUEST", "The Kubernetes draft does not match the server apply topology")
	}
	liveFields, err := before.ToFieldSet()
	if err != nil || !nativeApplySelectorsSafe(liveFields) {
		return nativeApplyPlan{}, nativeApplySelectorUnsupported()
	}
	available, err := after.ToFieldSet()
	if err != nil || !nativeApplySelectorsSafe(available) {
		return nativeApplyPlan{}, nativeApplySelectorUnsupported()
	}
	if numbers&nativeApplyHasNegativeZero != 0 &&
		!nativeApplyCompareDraft(after.Schema(), after.TypeRef(), draft.Object, baseline.Object, nativeApplyCheckZero) {
		return nativeApplyPlan{}, resourcev2.NewError("UNSUPPORTED", "Kubernetes apply cannot preserve a change to the sign of zero")
	}
	changed, err := before.Compare(after)
	if err != nil {
		return nativeApplyPlan{}, resourcev2.NewError("INVALID_REQUEST", "The Kubernetes draft cannot be compared using the server apply topology")
	}
	if changed.IsSame() {
		if !nativeApplyOrderPreserved(after, baseline.Object) {
			return nativeApplyPlan{}, nativeApplyOrderUnsupported()
		}
		return nativeApplyPlan{}, resourcev2.NewError("INVALID_REQUEST", "The Kubernetes draft does not change any apply fields")
	}
	owned, err := nativeApplyOwned(live)
	if err != nil {
		return nativeApplyPlan{}, err
	}
	if !nativeApplyRetainPresence(owned, liveFields, available, before, after) {
		return nativeApplyPlan{}, nativeApplyOwnershipUnsupported()
	}
	// Omitting a previously owned field relinquishes it. Omitting another
	// manager's field leaves it alone; the dry-run result exposes that outcome.
	retained := owned.Intersection(available)
	selection := changed.Added.Union(changed.Modified).Intersection(available).Union(retained)
	presence, ok := nativeApplySelectPresence(after, changed, available, selection)
	if !ok {
		return nativeApplyPlan{}, nativeApplyPresenceUnsupported()
	}
	intent, err := nativeApplyExtract(after, selection, available)
	if err != nil {
		return nativeApplyPlan{}, err
	}
	plan := nativeApplyPlan{draft: after, presence: presence}
	if !plan.preservesPresence(intent) {
		return nativeApplyPlan{}, nativeApplyPresenceUnsupported()
	}
	intent["apiVersion"] = live.GetAPIVersion()
	intent["kind"] = live.GetKind()
	metadata, _ := intent["metadata"].(map[string]any)
	if metadata == nil {
		metadata = map[string]any{}
		intent["metadata"] = metadata
	}
	metadata["name"] = live.GetName()
	if namespace := live.GetNamespace(); namespace != "" {
		metadata["namespace"] = namespace
	}
	// These are storage guards on the actual PATCH, not just checks on the
	// earlier GET. An SSA request without the UID could create a missing object.
	metadata["uid"] = string(live.GetUID())
	metadata["resourceVersion"] = live.GetResourceVersion()
	plan.patch, err = nativeApplyMarshal(intent)
	return plan, err
}

// SMD compares a mixed integer/double through float64. Canonicalize integral
// doubles where the signed integer is exact, without rounding either operand.
// The only remaining out-of-range double that aliases an int64 is +2^63.
type nativeApplyNumberFlags uint8

const (
	nativeApplyFloatAtIntLimit nativeApplyNumberFlags = 1 << iota
	nativeApplyIntRoundedToLimit
	nativeApplyHasNegativeZero
)

func (f *nativeApplyNumberFlags) normalize(input any) (any, bool) {
	switch input := input.(type) {
	case map[string]any:
		for key, child := range input {
			if value, changed := f.normalize(child); changed {
				input[key] = value
			}
		}
	case []any:
		for i, child := range input {
			if value, changed := f.normalize(child); changed {
				input[i] = value
			}
		}
	case int64:
		if float64(input) == 0x1p63 {
			*f |= nativeApplyIntRoundedToLimit
		}
	case float64:
		switch {
		case input == 0x1p63:
			*f |= nativeApplyFloatAtIntLimit
		case input == 0 && math.Signbit(input):
			*f |= nativeApplyHasNegativeZero
		case input >= -0x1p63 && input < 0x1p63 && math.Trunc(input) == input:
			return int64(input), true
		}
	}
	return input, false
}

func nativeApplyMarshal(intent map[string]any) ([]byte, error) {
	patch, err := json.Marshal(intent)
	if err != nil {
		return nil, resourcev2.NewError("INVALID_REQUEST", "The Kubernetes apply intent cannot be serialized")
	}
	// Go's JSON encoder leaves NEL literal; the apply YAML decoder treats
	// literal NEL as a line break even in a double-quoted string.
	if nel := []byte("\u0085"); bytes.Contains(patch, nel) {
		patch = bytes.ReplaceAll(patch, nel, []byte(`\u0085`))
	}
	var decoded map[string]any
	if err := kubeyaml.UnmarshalStrict(patch, &decoded); err != nil || !reflect.DeepEqual(intent, decoded) {
		return nil, resourcev2.NewError("UNSUPPORTED", "The Kubernetes apply decoder cannot preserve the exact intent values")
	}
	return patch, nil
}

func nativeApplySelectorsSafe(fields *fieldpath.Set) bool {
	safe := true
	fields.Iterate(func(path fieldpath.Path) {
		if !safe {
			return
		}
		for _, element := range path {
			if element.Value != nil && !nativeApplySelectorValueSafe((*element.Value).Unstructured()) {
				safe = false
				return
			}
			if element.Key != nil {
				for _, key := range *element.Key {
					if !nativeApplySelectorValueSafe(key.Value.Unstructured()) {
						safe = false
						return
					}
				}
			}
		}
	})
	return safe
}

// FieldsV1 k:/v: paths round numeric selectors through float64. An integer at
// or outside this boundary can alias an adjacent peer-owned list member.
// Signed zero is likewise not distinct in a Kubernetes list selector.
func nativeApplySelectorValueSafe(value any) bool {
	switch value := value.(type) {
	case int64:
		return value > -(1<<53) && value < 1<<53
	case float64:
		return value > -0x1p53 && value < 0x1p53 && !(value == 0 && math.Signbit(value))
	case map[string]any:
		for _, child := range value {
			if !nativeApplySelectorValueSafe(child) {
				return false
			}
		}
	case []any:
		for _, child := range value {
			if !nativeApplySelectorValueSafe(child) {
				return false
			}
		}
	}
	return true
}

func nativeApplySelectorUnsupported() error {
	return resourcev2.NewError("UNSUPPORTED", "Kubernetes apply cannot safely resolve the list field identities")
}

// SMD omits a named nonempty granular map from ToFieldSet. An editor that
// applied it as {} can still own its presence after a peer adds a child.
func nativeApplyRetainPresence(owned, liveFields, available *fieldpath.Set, before, after *smdtyped.TypedValue) bool {
	valid := true
	owned.Iterate(func(path fieldpath.Path) {
		if !valid {
			return
		}
		if !liveFields.Has(path) {
			if parent, _ := nativeApplyShellAt(before, path); parent == nil {
				valid = false
				return
			}
		}
		if !available.Has(path) {
			if parent, _ := nativeApplyShellAt(after, path); parent != nil {
				available.Insert(path)
			}
		}
	})
	return valid
}

// SMD can compare a populated granular container with an explicit empty or
// null value as only removals of descendants. Select the new membership itself.
func nativeApplySelectPresence(draft *smdtyped.TypedValue, changed *smdtyped.Comparison, available, selection *fieldpath.Set) (*fieldpath.Set, bool) {
	topology, ref := draft.Schema(), draft.TypeRef()
	object := draft.AsValue().Unstructured()
	var presence *fieldpath.Set
	safe := true
	consider := func(path fieldpath.Path) bool {
		if !safe || (presence != nil && presence.Has(path)) {
			return true
		}
		field := nativeApplyFieldAt(topology, ref, object, path)
		if field.parent == nil {
			return false
		}
		atom, _ := topology.Resolve(field.ref)
		granular := atom.Map != nil && atom.Map.ElementRelationship != smdschema.Atomic
		associative := atom.List != nil && atom.List.ElementRelationship == smdschema.Associative
		explicit := false
		switch value := field.parent[field.key].(type) {
		case map[string]any:
			explicit = granular && len(value) == 0
		case []any:
			explicit = associative && len(value) == 0
		case nil:
			explicit = granular || associative
		}
		if !explicit {
			return false
		}
		// An empty named associative list has no SSA membership field.
		if !available.Has(path) {
			safe = false
			return true
		}
		if presence == nil {
			presence = fieldpath.NewSet()
		}
		presence.Insert(path)
		selection.Insert(path)
		return true
	}
	changed.Added.Iterate(func(path fieldpath.Path) { consider(path) })
	changed.Modified.Iterate(func(path fieldpath.Path) { consider(path) })
	changed.Removed.Iterate(func(path fieldpath.Path) {
		for i := len(path) - 1; i > 0; i-- {
			if consider(path[:i]) {
				break
			}
		}
	})
	return presence, safe
}

func nativeApplyPresenceUnsupported() error {
	return resourcev2.NewError("UNSUPPORTED", "Kubernetes apply cannot preserve the requested container presence")
}

func (p nativeApplyPlan) preservesPresence(observed map[string]any) bool {
	if p.presence == nil {
		return true
	}
	topology, ref := p.draft.Schema(), p.draft.TypeRef()
	draft := p.draft.AsValue().Unstructured()
	preserved := true
	p.presence.Iterate(func(path fieldpath.Path) {
		if !preserved {
			return
		}
		requested := nativeApplyFieldAt(topology, ref, draft, path)
		actual := nativeApplyFieldAt(topology, ref, observed, path)
		// Peers can keep their descendants, but omission and explicit null
		// cannot stand in for an authored map or list.
		preserved = actual.parent != nil &&
			reflect.TypeOf(actual.parent[actual.key]) == reflect.TypeOf(requested.parent[requested.key])
	})
	return preserved
}

func nativeApplyExtract(after *smdtyped.TypedValue, selection, available *fieldpath.Set) (map[string]any, error) {
	if selection.Empty() {
		return map[string]any{}, nil
	}
	// Extract a typed empty shell for selected container presence, not its
	// unselected children. Restore the full draft for order comparison.
	var restore []func()
	defer func() {
		for _, undo := range restore {
			undo()
		}
	}()
	selection.Leaves().Iterate(func(path fieldpath.Path) {
		parent, key := nativeApplyShellAt(after, path)
		if parent == nil {
			return
		}
		original := parent[key]
		switch value := original.(type) {
		case map[string]any:
			if len(value) == 0 {
				return
			}
			parent[key] = map[string]any{}
		case []any:
			if len(value) == 0 {
				return
			}
			parent[key] = []any{}
		}
		restore = append(restore, func() { parent[key] = original })
	})
	// The only additional ownership in the patch can be a required list key
	// or container/item membership implied by the path to a selected field.
	allowed := fieldpath.NewSet()
	selection.Iterate(func(path fieldpath.Path) {
		for i, element := range path {
			prefix := path[: i+1 : i+1]
			if available.Has(prefix) {
				allowed.Insert(prefix)
			}
			if element.Key != nil {
				for _, key := range *element.Key {
					keyPath := append(prefix, fieldpath.FieldNameElement(key.Name))
					if available.Has(keyPath) {
						allowed.Insert(keyPath)
					}
				}
			}
		}
	})
	extracted := after.ExtractItems(allowed.Leaves())
	fields, err := extracted.ToFieldSet()
	if err != nil || !fields.Difference(allowed).Empty() {
		return nil, nativeApplyOwnershipUnsupported()
	}
	// A selected child also carries its named parent's presence. SSA omits
	// the parent from the patch fieldset when the map is nonempty.
	if missing := selection.Difference(fields); !missing.Empty() &&
		!missing.Difference(fields.EnsureNamedFieldsAreMembers(after.Schema(), after.TypeRef())).Empty() {
		return nil, nativeApplyOwnershipUnsupported()
	}
	intent, ok := extracted.AsValue().Unstructured().(map[string]any)
	if !ok {
		return nil, nativeApplyOwnershipUnsupported()
	}
	return intent, nil
}

// Locate a container-presence path without treating a missing field or a
// descendant of an atomic field as live ownership.
func nativeApplyShellAt(object *smdtyped.TypedValue, path fieldpath.Path) (map[string]any, string) {
	topology := object.Schema()
	field := nativeApplyFieldAt(topology, object.TypeRef(), object.AsValue().Unstructured(), path)
	child, _ := topology.Resolve(field.ref)
	switch field.parent[field.key].(type) {
	case map[string]any:
		if child.Map != nil && child.Map.ElementRelationship != smdschema.Atomic {
			return field.parent, field.key
		}
	case []any:
		// A dynamic map entry owns presence even for an associative list.
		if !field.declared && child.List != nil && child.List.ElementRelationship == smdschema.Associative {
			return field.parent, field.key
		}
	}
	return nil, ""
}

type nativeApplyFieldLocation struct {
	parent   map[string]any
	key      string
	ref      smdschema.TypeRef
	declared bool
}

// Resolve only actual paths, never descendants of an atomic field.
func nativeApplyFieldAt(topology *smdschema.Schema, ref smdschema.TypeRef, current any, path fieldpath.Path) nativeApplyFieldLocation {
	if len(path) == 0 || path[len(path)-1].FieldName == nil {
		return nativeApplyFieldLocation{}
	}
	for i, element := range path {
		atom, _ := topology.Resolve(ref)
		switch {
		case element.FieldName != nil && atom.Map != nil && atom.Map.ElementRelationship != smdschema.Atomic:
			fields, _ := current.(map[string]any)
			name := *element.FieldName
			value, present := fields[name]
			if !present {
				return nativeApplyFieldLocation{}
			}
			field, declared := atom.Map.FindField(name)
			ref = atom.Map.ElementType
			if declared {
				ref = field.Type
			}
			if i == len(path)-1 {
				return nativeApplyFieldLocation{parent: fields, key: name, ref: ref, declared: declared}
			}
			current = value
		case element.Key != nil && atom.List != nil && atom.List.ElementRelationship == smdschema.Associative:
			items, _ := current.([]any)
			ref = atom.List.ElementType
			itemType, _ := topology.Resolve(ref)
			if itemType.Map == nil {
				return nativeApplyFieldLocation{}
			}
			current = nil
			for _, item := range items {
				fields, _ := item.(map[string]any)
				if nativeApplyMatchesListKey(itemType.Map, atom.List.Keys, fields, *element.Key) {
					current = fields
					break
				}
			}
		default:
			return nativeApplyFieldLocation{}
		}
	}
	return nativeApplyFieldLocation{}
}

func nativeApplyMatchesListKey(itemType *smdschema.Map, keys []string, item map[string]any, want smdvalue.FieldList) bool {
	present := 0
	for _, name := range keys {
		actual, ok := nativeApplyKeyField(itemType, item, name)
		if !ok {
			continue
		}
		present++
		matched := false
		for _, key := range want {
			if key.Name == name && smdvalue.Equals(smdvalue.NewValueInterface(actual), key.Value) {
				matched = true
				break
			}
		}
		if !matched {
			return false
		}
	}
	return present == len(want)
}

func nativeApplyEditable(object *unstructured.Unstructured) *unstructured.Unstructured {
	editable := make(map[string]any, len(object.Object))
	for key, value := range object.Object {
		if key != "status" && key != "metadata" {
			editable[key] = value
		}
	}
	// Only user-managed root metadata is eligible for SSA. The identity and
	// revision guards are added to the result independently of this projection.
	metadata, _ := object.Object["metadata"].(map[string]any)
	fields := make(map[string]any, 4)
	for _, key := range [...]string{"annotations", "labels", "ownerReferences", "finalizers"} {
		if value, ok := metadata[key]; ok {
			fields[key] = value
		}
	}
	if len(fields) != 0 {
		editable["metadata"] = fields
	}
	return &unstructured.Unstructured{Object: editable}
}

func nativeApplyOwned(live *unstructured.Unstructured) (*fieldpath.Set, error) {
	owned := fieldpath.NewSet()
	value, _, err := unstructured.NestedFieldNoCopy(live.Object, "metadata", "managedFields")
	if err != nil {
		return nil, nativeApplyOwnershipUnsupported()
	}
	if value == nil {
		return owned, nil
	}
	entries, ok := value.([]any)
	if !ok {
		return nil, nativeApplyOwnershipUnsupported()
	}
	for _, value := range entries {
		entry, ok := value.(map[string]any)
		if !ok {
			return nil, nativeApplyOwnershipUnsupported()
		}
		if entry["manager"] != nativeApplyManager || entry["operation"] != string(metav1.ManagedFieldsOperationApply) ||
			(entry["subresource"] != nil && entry["subresource"] != "") {
			continue
		}
		// Another version can name different paths for the same field. Applying
		// without translating that ownership could prune an unchanged field.
		fields, ok := entry["fieldsV1"].(map[string]any)
		if entry["apiVersion"] != live.GetAPIVersion() || entry["fieldsType"] != "FieldsV1" || !ok {
			return nil, nativeApplyOwnershipUnsupported()
		}
		data, err := json.Marshal(fields)
		if err != nil {
			return nil, nativeApplyOwnershipUnsupported()
		}
		var fieldSet fieldpath.Set
		if err := fieldSet.FromJSON(bytes.NewReader(data)); err != nil || !nativeApplySelectorsSafe(&fieldSet) {
			return nil, nativeApplyOwnershipUnsupported()
		}
		owned = owned.Union(&fieldSet)
	}
	return owned, nil
}

func nativeApplyOwnershipUnsupported() error {
	return resourcev2.NewError("UNSUPPORTED", "Kubernetes apply cannot safely retain the editor's existing field ownership for this topology and API version")
}
