package manifests

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"testing"
)

// sampleOf makes a value for a rule, with every field that the rule names. What has no fields of its own is a group, so that nothing
// inside of it can be told one by one.
func sampleOf(r *rule, depth int) any {
	switch {
	case r != nil && r.fields != nil && depth < maxDepth:
		out := make(map[string]any)
		for name, inner := range r.fields {
			out[name] = sampleOf(inner, depth+1)
		}
		return out
	case r != nil && r.items != nil && r.items.show == nil:
		return []any{sampleOf(r.items, depth+1)}
	case r != nil && r.items != nil:
		return []any{"x"}
	case r != nil && r.show != nil:
		return "x"
	case r != nil && r.free:
		return map[string]any{"a": "x"}
	}
	return map[string]any{"group": map[string]any{"deep": "x"}, "list": []any{map[string]any{"name": "x"}}}
}

// changesOf calls visit with a copy of value for each single change of it: a value that is another one, a field that goes, one that
// comes, and an item that comes.
func changesOf(value any, path string, visit func(what string, changed any)) {
	switch v := value.(type) {
	case map[string]any:
		more := maps.Clone(v)
		more["added"] = map[string]any{"x": "y"}
		visit(path+" + field", more)
		for _, name := range SortedNames(v) {
			less := maps.Clone(v)
			delete(less, name)
			visit(path+"."+name+" goes", less)
			changesOf(v[name], path+"."+name, func(what string, changed any) {
				out := maps.Clone(v)
				out[name] = changed
				visit(what, out)
			})
		}
	case []any:
		visit(path+" + item", append(slices.Clone(v), map[string]any{"name": "added", "port": json.Number("9"), "containerPort": json.Number("9"), "mountPath": "/added", "configMapRef": map[string]any{"name": "added"}}))
		for i := range v {
			changesOf(v[i], fmt.Sprintf("%s[%d]", path, i), func(what string, changed any) {
				out := slices.Clone(v)
				out[i] = changed
				visit(what, out)
			})
		}
	default:
		visit(path+" is another", "other")
	}
}

// No change of any place of any kind counts as the same, whether storing the object again would put it right or leave it. A kind that
// is new to the rules is walked here by itself, and one without rules stands for all custom objects.
func TestEachChangeOfEachKindIsTold(t *testing.T) {
	all := map[Object]fields{
		{APIVersion: "example.test/v1", Kind: "Widget", Name: "x"}:                                         {"spec": nil, "data": nil},
		{APIVersion: "v1", Kind: "ResourceQuota", Name: "x"}:                                               {"spec": nil},
		{APIVersion: "admissionregistration.k8s.io/v1", Kind: "ValidatingWebhookConfiguration", Name: "x"}: {"webhooks": nil},
		{APIVersion: "rbac.authorization.k8s.io/v1", Kind: "Role", Name: "x"}:                              {"rules": nil},
	}
	walked := make(map[*rule]bool) // Kinds that share a rule differ in nothing here.
	for kind, known := range kinds {
		if spec := known["spec"]; spec != nil && walked[spec] {
			continue
		} else {
			walked[spec] = true
		}
		all[Object{APIVersion: kind[0] + "/v1", Kind: kind[1], Name: "x"}] = known
	}
	tried := 0
	for object, known := range all {
		stored := map[string]any{"metadata": map[string]any{"name": "x", "labels": map[string]any{"a": "x"}, "annotations": map[string]any{"a": "x"}}}
		for name, r := range known {
			stored[name] = sampleOf(r, 1)
		}
		changesOf(stored, object.Kind, func(what string, changed any) {
			tried++
			is := changed.(map[string]any)
			for how, will := range map[string]map[string]any{"put right": stored, "left": is} {
				left := 1000
				list := NewThreeList(1000, &left)
				Masker{}.CompareLive(&list, object, stored, is, will, nil, func(string) bool { return false })
				Masker{}.CompareAdded(&list, &list, object, stored, is, stored, nil, func(string) bool { return false })
				if len(list.Fields) == 0 {
					t.Errorf("%s, %s: the same", what, how)
				}
				blind := NewThreeList(1000, &left)
				Masker{}.CompareLive(&blind, object, stored, is, will, nil, func(string) bool { return false })
				Masker{}.CompareAdded(&blind, &blind, object, stored, is, nil, nil, func(string) bool { return false })
				if len(blind.Fields) == 0 && !blind.Unexplained {
					t.Errorf("%s, %s, without the word of the server: the same", what, how)
				}
			}
		})
	}
	if tried < 500 {
		t.Errorf("only %d changes", tried)
	}
}
