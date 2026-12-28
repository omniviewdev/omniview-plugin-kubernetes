package releases

import (
	"encoding/json"
	"reflect"
	"strings"

	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/scheme"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// To Kubernetes a field with null is one that is not there. An entry of a map with null is there: it becomes "" or 0. So the types
// of Kubernetes say which of them a name is, and in a kind that is not compiled in null stays what is written.

// typeOf is the type of an object. Nothing: it is not one of Kubernetes itself.
func typeOf(o manifests.Object) reflect.Type {
	object, err := scheme.Scheme.New(schema.FromAPIVersionAndKind(o.APIVersion, o.Kind))
	if err != nil {
		return nil
	}
	return reflect.TypeOf(object)
}

var reads = reflect.TypeFor[json.Unmarshaler]()

// withoutNulls leaves out the fields of a value that have null where the other one has nothing. Null beside a value stays.
func withoutNulls(t reflect.Type, value, other any) any {
	for t != nil && t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	if t == nil || reflect.PointerTo(t).Implements(reads) {
		return value
	}
	switch v := value.(type) {
	case map[string]any:
		with, ok := other.(map[string]any)
		if !ok || t.Kind() != reflect.Struct && t.Kind() != reflect.Map {
			return value
		}
		out := make(map[string]any, len(v))
		for name, inner := range v {
			theirs, there := with[name]
			if t.Kind() == reflect.Map {
				out[name] = withoutNulls(t.Elem(), inner, theirs)
			} else if field := fieldOf(t, name); field == nil || inner != nil || there {
				out[name] = withoutNulls(field, inner, theirs)
			}
		}
		return out
	case []any:
		with, ok := other.([]any)
		if !ok || t.Kind() != reflect.Slice {
			return value
		}
		out := make([]any, len(v))
		for i, item := range v {
			theirs, _ := (*counterparts)(nil).partner(nil, item, with, i)
			out[i] = withoutNulls(t.Elem(), item, theirs)
		}
		return out
	}
	return value
}

// fieldOf is the type of a field by its name in a manifest.
func fieldOf(t reflect.Type, name string) reflect.Type {
	for i := range t.NumField() {
		field := t.Field(i)
		tag, _, _ := strings.Cut(field.Tag.Get("json"), ",")
		if tag == name {
			return field.Type
		}
		if tag == "" && field.Anonymous && field.Type.Kind() == reflect.Struct {
			if inner := fieldOf(field.Type, name); inner != nil {
				return inner
			}
		}
	}
	return nil
}

// hasNull says that null stands somewhere in a value.
func hasNull(value any) bool {
	switch v := value.(type) {
	case nil:
		return true
	case map[string]any:
		for _, inner := range v {
			if hasNull(inner) {
				return true
			}
		}
	case []any:
		for _, inner := range v {
			if hasNull(inner) {
				return true
			}
		}
	}
	return false
}
