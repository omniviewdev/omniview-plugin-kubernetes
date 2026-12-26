package manifests

import (
	"encoding/json"
	"testing"
)

// The empty forms of a value. None of them is the same as nothing: an empty selector selects everything.
var empties = map[string]any{"{}": map[string]any{}, "[]": []any{}, `""`: "", "0": json.Number("0"), "false": false, "null": nil}

// An empty value that comes or goes is a change, in a kind whose fields are told and in one that is told as a whole, in a map, in an
// item of a list and in a group that a person named, for each comparison that there is.
func TestAnEmptyValueIsNotNothing(t *testing.T) {
	none := func(string) bool { return false }
	places := map[string]struct {
		object Object
		in     func(inner map[string]any) map[string]any
	}{
		"a custom object": {Object{APIVersion: "db.test/v1", Kind: "Database", Name: "x"}, func(inner map[string]any) map[string]any { return map[string]any{"spec": inner} }},
		"an item in it": {Object{APIVersion: "networking.k8s.io/v1", Kind: "NetworkPolicy", Name: "x"}, func(inner map[string]any) map[string]any {
			return map[string]any{"spec": map[string]any{"ingress": []any{map[string]any{"from": []any{inner}}}}}
		}},
		"a Pod": {Object{APIVersion: "v1", Kind: "Pod", Name: "x"}, func(inner map[string]any) map[string]any { return map[string]any{"spec": inner} }},
		"a container": {Object{APIVersion: "v1", Kind: "Pod", Name: "x"}, func(inner map[string]any) map[string]any {
			return map[string]any{"spec": map[string]any{"containers": []any{inner}}}
		}},
		"a ConfigMap":      {Object{APIVersion: "v1", Kind: "ConfigMap", Name: "x"}, func(inner map[string]any) map[string]any { return map[string]any{"data": inner} }},
		"the whole object": {Object{APIVersion: "v1", Kind: "ServiceAccount", Name: "x"}, func(inner map[string]any) map[string]any { return inner }},
	}
	for place, at := range places {
		for form, value := range empties {
			for _, field := range []string{"securityContext", "command", "anything"} {
				without, with := at.in(map[string]any{"name": "a"}), at.in(map[string]any{"name": "a", field: value})
				for what, sides := range map[string][2]map[string]any{"comes": {without, with}, "goes": {with, without}} {
					stored, is, where := sides[0], sides[1], place+": "+field+" "+form+" "+what
					left := 1000
					texts := NewFieldList(100, &left)
					Masker{}.Compare(&texts, at.object, []Entry{{Object: at.object, Fields: stored}}, []Entry{{Object: at.object, Fields: is}})
					if len(texts.Fields) == 0 || Same([]Entry{{Fields: stored, Body: Digest{1}}}, []Entry{{Fields: is, Body: Digest{2}}}) {
						t.Errorf("%s: the same in two manifests", where)
					}
					three := NewThreeList(100, &left)
					Masker{}.CompareThree(&three, at.object, stored, is, stored)
					if len(three.Fields) == 0 {
						t.Errorf("%s: a plan that puts it right says nothing", where)
					}
					for how, will := range map[string]map[string]any{"put right": stored, "left": is} {
						list := NewThreeList(100, &left)
						Masker{}.CompareLive(&list, at.object, stored, is, will, nil, none)
						Masker{}.CompareAdded(&list, &list, at.object, stored, is, stored, nil, none)
						if len(list.Fields) == 0 {
							t.Errorf("%s, %s: the same as stored", where, how)
						}
						blind := NewThreeList(100, &left)
						Masker{}.CompareLive(&blind, at.object, stored, is, will, nil, none)
						Masker{}.CompareAdded(&blind, &blind, at.object, stored, is, nil, nil, none)
						if len(blind.Fields) == 0 && !blind.Unexplained {
							t.Errorf("%s, %s: the same without the word of the server", where, how)
						}
					}
				}
			}
		}
	}
}
