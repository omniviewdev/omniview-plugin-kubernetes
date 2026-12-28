package manifests

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
)

func threeOf(t *testing.T, object Object, was, is string) (out []string) {
	t.Helper()
	left := 100
	list := NewThreeList(100, &left)
	Masker{}.CompareThree(&list, object, yamlOf(t, was), yamlOf(t, is), yamlOf(t, was))
	for _, f := range list.Fields {
		text := f.Path
		if f.Hidden {
			text += " hidden"
		}
		if f.Live != nil {
			text += " " + *f.Live
		}
		if f.After != nil {
			text += " > " + *f.After
		}
		out = append(out, text)
	}
	return out
}

func TestRightsAreSaidInFull(t *testing.T) {
	const group = "rbac.authorization.k8s.io/v1"
	role := threeOf(t, Object{APIVersion: group, Kind: "Role", Name: "r"}, "rules: [{apiGroups: ['', apps], resources: [secrets], verbs: [get]}]",
		"rules: [{apiGroups: ['', apps], resources: [secrets, pods/log], verbs: ['*'], resourceNames: [token-a1b2c3d4]}]")
	if got := strings.Join(role, "\n"); got != "rules[0].resourceNames token-a1b2c3d4\nrules[0].resources secrets, pods/log > secrets\nrules[0].verbs * > get" {
		t.Error(got)
	}
	const before = "subjects: [{kind: ServiceAccount, name: sa, namespace: shop}]"
	const now = "subjects: [{kind: ServiceAccount, name: sa, namespace: shop}, {kind: Group, name: 'system:masters', apiGroup: rbac.authorization.k8s.io}]"
	binding := threeOf(t, Object{APIVersion: group, Kind: "RoleBinding", Name: "b"}, before, now)
	if got := strings.Join(binding, "\n"); !strings.Contains(got, "subjects[system:masters/Group].name system:masters") {
		t.Error(got)
	}
	if got := moreIn(t, Object{APIVersion: group, Kind: "RoleBinding"}, before, now, "", nil); got != "subjects[system:masters/Group] onlyLive" {
		t.Error(got)
	}
}

func TestAnOwnKindIsSaidWithoutItsSecrets(t *testing.T) {
	thing := Object{APIVersion: "x.test/v1", Kind: "Thing", Name: "x"}
	got := threeOf(t, thing, "spec: {size: 1, live: true, host: a, parts: [{name: a, count: 1}], issuerRef: {kind: Old, name: a}, storeRefs: [{name: x}], open: []}",
		"spec: {size: 2, live: false, host: b, parts: [{name: a, count: 2}], issuerRef: {kind: New, name: b, apiVersion: x.test/v1beta1, namespace: c}, storeRefs: [{name: x, namespace: shop}], open: {}, ratio: 0.5}")
	if want := []string{"spec.host hidden", "spec.issuerRef.apiVersion x.test/v1beta1", "spec.issuerRef.kind New > Old", "spec.issuerRef.name b > a", "spec.issuerRef.namespace c", "spec.live false > true", "spec.open {} > []",
		"spec.parts[*].count 2 > 1", "spec.ratio 0.5", "spec.size 2 > 1", "spec.storeRefs[x].namespace shop"}; !slices.Equal(got, want) {
		t.Errorf("%q", got)
	}
	for _, inner := range []string{
		"password: hunter", "adminPassword: {plain: hunter}", "secretRef: {name: a, key: hunter}", "tokens: [hunter]", "auth: {user: hunter}", "env: [{name: A, value: hunter}]", "envs: [{name: A, value: hunter}]",
		"pairs: [{name: dbPassword, text: hunter}]", "pairs: [{key: api-key, text: {a: hunter}}]", "args: [hunter]", "data: {a: hunter}", "values: {a: hunter}", "url: 'https://me:hunter@x.test'", "url: 'https://x.test/?key=hunter'",
		"text: 'a=hunter'", "text: \"a\\nhunter\"", "text: hunter2", "text: [hunter2]", "labels: {motto: hunter}", "selector: {matchLabels: {motto: hunter}}", "environment: {OTHER: 4711}", "envVars: {OTHER: 4711}", "extraEnv: {OTHER: 4711}", "settings: {unlock: 4711}", "options: {unlock: 4711}", "parameters: {unlock: 4711}", "text: AKIAhunter7EXAMPLE",
	} {
		was, is := "spec: {a: 1}", "spec:\n  a: 1\n  "+inner
		if text := strings.Join(threeOf(t, thing, was, is), "\n"); text == "" || holds(text) {
			t.Errorf("%s: %s", inner, text)
		}
		hidden := 0
		if text := asText(t, Masker{Labels: true}.Mask(thing, yamlOf(t, is), &hidden)); hidden == 0 || holds(text) {
			t.Errorf("%s: %s", inner, text)
		}
		left := 10
		list := NewFieldList(10, &left)
		Masker{}.Compare(&list, thing, []Entry{{Object: thing, Fields: yamlOf(t, was)}}, []Entry{{Object: thing, Fields: yamlOf(t, is)}})
		if text := asText(t, list.Fields); len(list.Fields) == 0 || holds(text) {
			t.Errorf("%s: %s", inner, text)
		}
		three := NewThreeList(10, &left)
		Masker{}.CompareAdded(&three, &three, thing, yamlOf(t, was), yamlOf(t, is), yamlOf(t, was), nil, func(string) bool { return false })
		Masker{}.CompareMore(&three, thing, yamlOf(t, was), yamlOf(t, is), nil, nil, nil)
		if text := asText(t, three.List()); len(three.Fields) == 0 || holds(text) {
			t.Errorf("%s: %s", inner, text)
		}
	}
	if (Masker{Closed: true}).Mask(thing, yamlOf(t, "spec: {a: word}"), new(int)).(map[string]any)["spec"].(map[string]any)["a"] != HiddenText {
		t.Error("a closed one told a value")
	}
}

func TestOnlyTheLabelsOfAnOwnObjectAreSaid(t *testing.T) {
	thing := Object{APIVersion: "x.test/v1", Kind: "Thing", Name: "x"}
	text := asText(t, Masker{Labels: true}.Mask(thing, yamlOf(t, "metadata: {labels: {team: blue}}\nspec: {template: {metadata: {labels: {team: red}}}}"), new(int)))
	if !strings.Contains(text, "blue") || strings.Contains(text, "red") {
		t.Error(text)
	}
}

func TestARareBuiltInKindSaysNoText(t *testing.T) {
	for object, spec := range map[Object]string{
		{APIVersion: "v1", Kind: "PersistentVolume", Name: "x"}:            "spec: {mountOptions: [%s]}",
		{APIVersion: "storage.k8s.io/v1", Kind: "StorageClass", Name: "x"}: "mountOptions: [%s]\nparameters: {a: %s}",
	} {
		text := strings.Join(threeOf(t, object, strings.ReplaceAll(spec, "%s", "a"), strings.ReplaceAll(spec, "%s", "pass hunter")), "\n")
		if !strings.Contains(text, "mountOptions hidden") || holds(text) {
			t.Error(text)
		}
	}
}

func asText(t *testing.T, value any) string {
	t.Helper()
	body, err := jsonText(value)
	if err != nil {
		t.Fatal(err)
	}
	return body
}

func jsonText(value any) (string, error) {
	body, err := json.Marshal(value)
	return string(body), err
}

// holds says that a text has one of the secrets of these tests.
func holds(text string) bool {
	return strings.Contains(text, "hunter") || strings.Contains(text, "4711")
}
