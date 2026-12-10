package resource

import (
	"encoding/json"
	"math"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"sigs.k8s.io/structured-merge-diff/v6/schema"
	smdtyped "sigs.k8s.io/structured-merge-diff/v6/typed"
)

func nativeApplyOrderUnsupported() error {
	return resourcev2.NewError("UNSUPPORTED", "Kubernetes apply did not preserve the requested items or order of a keyed list")
}

func nativeApplyOrderPreserved(draft *smdtyped.TypedValue, observed map[string]any) bool {
	return nativeApplyCompareDraft(draft.Schema(), draft.TypeRef(), draft.AsValue().Unstructured(), observed, nativeApplyCheckOrder)
}

type nativeApplyCheck uint8

const (
	nativeApplyCheckOrder nativeApplyCheck = iota
	nativeApplyCheckZero
)

func nativeApplyCompareDraft(topology *schema.Schema, ref schema.TypeRef, draft, observed any, check nativeApplyCheck) bool {
	if check == nativeApplyCheckZero {
		if observed == nil {
			return true
		}
		if sign := nativeApplyZeroSign(draft); sign != 0 {
			actual := nativeApplyZeroSign(observed)
			return actual == 0 || sign == actual
		}
	}
	atom, _ := topology.Resolve(ref)
	switch draft := draft.(type) {
	case map[string]any:
		actual, _ := observed.(map[string]any)
		if atom.Map == nil && check == nativeApplyCheckOrder {
			return true
		}
		for name, child := range draft {
			if !nativeApplyCompareDraft(topology, nativeApplyMapField(atom.Map, name), child, actual[name], check) {
				return false
			}
		}
	case []any:
		actual, _ := observed.([]any)
		if len(draft) == 0 {
			return true
		}
		var itemRef schema.TypeRef
		if atom.List != nil {
			itemRef = atom.List.ElementType
			if atom.List.ElementRelationship == schema.Associative && len(atom.List.Keys) != 0 {
				return nativeApplyCompareKeyedList(topology, atom.List, draft, actual, check)
			}
		}
		// Atomic lists compare by position. Sets have only scalar members, and
		// the fieldset check rejects signed zero in their selectors.
		if check == nativeApplyCheckZero {
			for i := range min(len(draft), len(actual)) {
				if !nativeApplyCompareDraft(topology, itemRef, draft[i], actual[i], check) {
					return false
				}
			}
		}
	}
	return true
}

func nativeApplyCompareKeyedList(topology *schema.Schema, list *schema.List, draft, actual []any, check nativeApplyCheck) bool {
	if len(actual) == 0 {
		return check == nativeApplyCheckZero
	}
	itemType, _ := topology.Resolve(list.ElementType)
	if itemType.Map == nil {
		return false
	}
	indexes := make(map[string]int, len(actual))
	for index, item := range actual {
		key, ok := nativeApplyListKey(itemType.Map, list.Keys, item)
		if !ok {
			return false
		}
		if _, duplicate := indexes[key]; duplicate {
			return false
		}
		indexes[key] = index
	}
	previous := -1
	for _, item := range draft {
		key, ok := nativeApplyListKey(itemType.Map, list.Keys, item)
		if !ok {
			return false
		}
		index, exists := indexes[key]
		if !exists {
			if check == nativeApplyCheckOrder {
				return false
			}
			continue
		}
		// The server may retain a peer-owned item omitted by the draft. What
		// matters here is relative order among the items the person specified.
		if (check == nativeApplyCheckOrder && index <= previous) || !nativeApplyCompareDraft(topology, list.ElementType, item, actual[index], check) {
			return false
		}
		previous = index
	}
	return true
}

func nativeApplyListKey(itemType *schema.Map, keys []string, item any) (string, bool) {
	object, ok := item.(map[string]any)
	if !ok {
		return "", false
	}
	values := make(map[string]any, len(keys))
	for _, key := range keys {
		if value, ok := nativeApplyKeyField(itemType, object, key); ok {
			values[key] = value
		}
	}
	if len(values) == 0 {
		return "", false
	}
	encoded, err := json.Marshal(values)
	return string(encoded), err == nil
}

func nativeApplyMapField(object *schema.Map, name string) schema.TypeRef {
	if object == nil {
		return schema.TypeRef{}
	}
	if field, ok := object.FindField(name); ok {
		return field.Type
	}
	return object.ElementType
}

func nativeApplyKeyField(itemType *schema.Map, item map[string]any, name string) (any, bool) {
	if value, ok := item[name]; ok {
		return value, true
	}
	field, _ := itemType.FindField(name)
	return field.Default, field.Default != nil
}

// Zero has a sign even though SMD compares its numeric values as equal.
func nativeApplyZeroSign(value any) int {
	switch value := value.(type) {
	case int64:
		if value == 0 {
			return 1
		}
	case float64:
		if value == 0 {
			if math.Signbit(value) {
				return -1
			}
			return 1
		}
	}
	return 0
}
