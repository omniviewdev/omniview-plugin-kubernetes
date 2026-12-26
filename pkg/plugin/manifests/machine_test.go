package manifests

import (
	"encoding/json"
	"fmt"
	"maps"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/util/intstr"
	"k8s.io/client-go/kubernetes/scheme"
)

// Whether a comparison says each change is not shown by examples here: a machine changes one place after the other of every kind that
// Kubernetes has, and of each object of the table of defaults.

// everyChange calls visit for each single change of live. Something that only live has is not taken out: that brings it nearer to the files.
func everyChange(stated, live any, place string, visit func(place, what string, value any)) {
	switch v := live.(type) {
	case map[string]any:
		asked, _ := stated.(map[string]any)
		keys := map[string]any{"a key": map[string]any{"x": "y"}, "an empty key": map[string]any{}}
		if !reflect.DeepEqual(stated, live) { // Where there are defaults, more of them are tried.
			maps.Copy(keys, map[string]any{"a text": "x", "an empty text": "", "an empty list": []any{}})
		}
		for what, value := range keys {
			more := maps.Clone(v)
			more["added"] = value
			visit(place, what, more)
		}
		for _, name := range SortedNames(v) {
			if place == "" && (name == "apiVersion" || name == "kind") || place == "metadata" && name == "name" {
				continue // They say which object it is.
			}
			at := strings.TrimPrefix(place+"."+name, ".")
			if asked[name] != nil {
				less := maps.Clone(v)
				delete(less, name)
				visit(at, "gone", less)
			}
			everyChange(asked[name], v[name], at, func(place, what string, value any) {
				out := maps.Clone(v)
				out[name] = value
				visit(place, what, out)
			})
		}
	case []any:
		items := map[string]any{"an empty item": map[string]any{}, "another item": map[string]any{"name": "added", "port": json.Number("9"), "containerPort": json.Number("9"), "mountPath": "/added"}}
		if len(v) != 0 {
			items["a copy"] = v[0]
			if text, ok := v[0].(string); ok {
				items = map[string]any{"a copy": text, "another item": "added", "an empty item": ""}
			}
		}
		for what, item := range items {
			for _, at := range slices.Compact([]int{0, len(v) / 2, len(v)}) {
				visit(place, fmt.Sprintf("%s at %d", what, at), slices.Insert(slices.Clone(v), at, item))
			}
		}
		if len(v) > 1 && !reflect.DeepEqual(v[0], v[1]) {
			out := slices.Clone(v)
			out[0], out[1] = out[1], out[0]
			visit(place, "order", out)
		}
		asked, _ := stated.([]any)
		for i := range v {
			if len(asked) == len(v) {
				visit(place, "an item gone", slices.Delete(slices.Clone(v), i, i+1))
			}
			everyChange(itemAt(asked, i), v[i], place+"[]", func(place, what string, value any) {
				out := slices.Clone(v)
				out[i] = value
				visit(place, what, out)
			})
		}
	case string:
		visit(place, "another", v+"x")
		if v != "" {
			visit(place, "emptied", "")
		}
	case json.Number:
		n, _ := strconv.Atoi(v.String())
		visit(place, "another", json.Number(strconv.Itoa(n+1)))
	case bool:
		visit(place, "another", !v)
	}
}

// full makes a value of a type with something in every field, and two items in every list.
type full struct{ n int }

func (f *full) of(t reflect.Type, depth int, bare bool) reflect.Value {
	f.n++
	out := reflect.New(t).Elem()
	switch v := out.Addr().Interface().(type) {
	case *resource.Quantity:
		*v = *resource.NewQuantity(int64(f.n), resource.DecimalSI)
		_ = v.String()
		return out
	case *intstr.IntOrString:
		*v = intstr.FromInt32(int32(f.n))
		return out
	case *metav1.Time, *metav1.MicroTime, *runtime.RawExtension, *metav1.FieldsV1, *metav1.ObjectMeta:
		return out
	}
	switch t.Kind() {
	case reflect.Pointer:
		if depth > 0 {
			out.Set(reflect.New(t.Elem()))
			out.Elem().Set(f.of(t.Elem(), depth, bare))
		}
	case reflect.Struct:
		for i := range t.NumField() {
			field := t.Field(i)
			inner := field.Type
			for inner.Kind() == reflect.Pointer {
				inner = inner.Elem()
			}
			if field.Name == "Status" || field.Name == "TypeMeta" || !field.IsExported() || bare && (inner.Kind() == reflect.Struct || inner.Kind() == reflect.Slice || inner.Kind() == reflect.Map) {
				continue
			}
			out.Field(i).Set(f.of(field.Type, depth-1, bare))
		}
	case reflect.Slice:
		if t.Elem().Kind() == reflect.Uint8 {
			out.SetBytes([]byte(strconv.Itoa(f.n)))
		} else if depth > 0 {
			// The second item has no groups of its own, or a Pod would have a million places.
			out.Set(reflect.Append(out, f.of(t.Elem(), depth, bare), f.of(t.Elem(), depth, true)))
		}
	case reflect.Map:
		if depth > 0 {
			out.Set(reflect.MakeMap(t))
			out.SetMapIndex(f.of(t.Key(), depth, bare), f.of(t.Elem(), depth, bare))
		}
	case reflect.String:
		out.SetString("s" + strconv.Itoa(f.n))
	case reflect.Bool:
		out.SetBool(true)
	case reflect.Int, reflect.Int32, reflect.Int64:
		out.SetInt(int64(f.n))
	}
	return out
}

// everyKind has an object of each kind that can be in files, with all its fields.
func everyKind(t *testing.T) map[string]serverCase {
	t.Helper()
	out := make(map[string]serverCase)
	for gvk, typed := range scheme.Scheme.AllKnownTypes() {
		_, isObject := typed.FieldByName("ObjectMeta")
		if !isObject || gvk.Version == runtime.APIVersionInternal || strings.HasPrefix(gvk.Version, "v1beta") || strings.HasPrefix(gvk.Version, "v1alpha") || strings.HasSuffix(gvk.Kind, "Review") {
			continue
		}
		value := new(full).of(typed, 12, false)
		// A Pod in a template has the places of a Pod.
		if spec := value.FieldByName("Spec"); spec.IsValid() {
			template := spec.FieldByName("Template")
			if template.IsValid() && template.Kind() == reflect.Pointer {
				template = template.Elem()
			}
			if template.IsValid() && template.Kind() == reflect.Struct && template.FieldByName("Spec").IsValid() {
				template.FieldByName("Spec").SetZero()
			}
			if job := spec.FieldByName("JobTemplate"); job.IsValid() {
				job.FieldByName("Spec").FieldByName("Template").FieldByName("Spec").SetZero()
			}
		}
		if gvk.Kind == "PodTemplate" {
			value.FieldByName("Template").FieldByName("Spec").SetZero()
		}
		body, err := json.Marshal(value.Addr().Interface())
		if err != nil {
			t.Fatal(gvk, err)
		}
		object := Object{APIVersion: gvk.GroupVersion().String(), Kind: gvk.Kind, Name: "it"}
		if gvk.Kind != "Pod" {
			out["full "+gvk.String()] = serverCase{object, string(body), string(body)}
			continue
		}
		// A Pod with everything has too many places for one walk, so it is taken apart.
		pod := yamlOf(t, string(body))
		spec := pod["spec"].(map[string]any)
		pod["spec"] = map[string]any{}
		for _, field := range SortedNames(spec) {
			pod["spec"] = map[string]any{field: spec[field]}
			part, _ := json.Marshal(pod)
			out["full Pod "+field] = serverCase{object, string(part), string(part)}
		}
	}
	return out
}

func deliberate(places map[string]string, kind, place, what string) string {
	for pattern, why := range places {
		if regexp.MustCompile(`^(?:` + pattern + `)$`).MatchString(kind + " " + place + " " + what) {
			return why
		}
	}
	return ""
}

// notSaid are the changes of the cluster that the list passes over, each with its reason.
var notSaid = map[string]string{
	`\S+ \S*\b(?:containers|ports|volumeMounts|volumes|imagePullSecrets|matchConditions|subjects|requests|derivedAttributes|forNodes|forZones|devices|sharedCounters|drivers|policies) order`: "the items have names, and the order says nothing",
	`Pod spec\.volumes\[\]\.projected\.sources order`: "each source has a file of its own",
	`PersistentVolumeClaim (?:spec\.(?:storageClassName|volumeName)|metadata\.annotations\.volume\.kubernetes\.io/storage-provisioner) another`: "a controller binds the claim, and nobody can change it afterwards",
	`PersistentVolume spec\.claimRef\.name another`:                                    "the controller says that it bound the volume",
	`Pod spec\.nodeName another`:                                                       "the scheduler picks the node, and nobody can change it afterwards",
	`Pod spec\.priority another`:                                                       "the class of the files says it, and the server refuses another one",
	`Service spec\.ports\[\]\.nodePort another`:                                        "the files ask for such a port and the server picks it. It is in the YAML",
	`Service spec\.ipFamilies order`:                                                   "the server picks them. They are in the YAML",
	`Secret data\.(?:token|namespace|ca\.crt) another`:                                 "the controller of the tokens writes them, and writes them again",
	`HorizontalPodAutoscaler metadata\.annotations\.autoscaling\S+/conditions another`: "the controller writes what it found",
	`ConfigMap metadata\.(?:labels|annotations)\.(?:argocd|kustomize)\S+ another`:      "a tool marks what is its own. It is said beside the object, and is in the YAML",
}

// withoutPlace are the changes that are no match and have no row of their own.
var withoutPlace = map[string]string{
	`(?:Role|ClusterRole|FlowSchema) \S*[rR]ules an item gone`: "a rule of the files that has nothing in it",
	`\S+ (?:\S+\.)?template(?:\.spec)? gone`:                   "a template of the files that has nothing in it",
}

func TestEachChangeInAClusterIsSaid(t *testing.T) {
	cases := everyKind(t)
	if len(cases) < 40 {
		t.Fatalf("only %d kinds", len(cases))
	}
	maps.Copy(cases, serverCases())
	const own = "spec: {a: 1, b: text, c: true, d: {e: f}, g: [a, b], h: [{name: a, i: 1}, {name: b, i: 2}], j: [{k: 1}, {k: 2}], l: {}, m: []}"
	cases["an own kind"] = serverCase{Object{APIVersion: "x.test/v1", Kind: "Thing", Name: "it"}, own, own}
	if testing.Short() {
		t.Skip()
	}
	var mu sync.Mutex
	tried, used := 0, make(map[string]bool)
	t.Cleanup(func() {
		t.Logf("%d changes of %d objects", tried, len(cases))
		for place, why := range notSaid {
			if !used[why] {
				t.Errorf("no change is passed over at %s any more", place)
			}
		}
	})
	for _, name := range slices.Sorted(maps.Keys(cases)) {
		c := cases[name]
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			live := Own(named(yamlOf(t, c.live)))
			stated := copied(live).(map[string]any)
			if c.stated != c.live {
				stated = named(yamlOf(t, c.stated))
			}
			if !Explained(c.object, stated, live, nil) {
				t.Fatal("no match before any change")
			}
			before, _ := WithoutDefaults(c.object, stated, live, nil)
			missed, others, began, count := make(map[string]bool), make(map[string]bool), time.Now(), 0
			everyChange(stated, live, "", func(place, what string, value any) {
				count++
				is := value.(map[string]any)
				left := 3000
				if kinds := []string{"a key", "an empty key", "gone", "an item gone", "another", "emptied"}; slices.Contains(kinds, what) || strings.HasSuffix(what, "item at 0") { // Not the order: names decide that there too, and it is said in another way.
					two, helm := NewFieldList(1000, &left), NewThreeList(1000, &left)
					Masker{}.Compare(&two, c.object, []Entry{{Object: c.object, Fields: live}}, []Entry{{Object: c.object, Fields: is}})
					none := func(string) bool { return false }
					Masker{}.CompareLive(&helm, c.object, stated, is, live, nil, none)
					Masker{}.CompareAdded(&helm, &helm, c.object, stated, is, live, nil, none)
					if len(two.Fields) == 0 || len(helm.Fields) == 0 {
						others[fmt.Sprintf("%s: %s (two %v, Helm %v)", place, what, len(two.Fields) != 0, len(helm.Fields) != 0)] = true
					}
				}
				list := NewThreeList(1000, &left)
				Masker{}.CompareThree(&list, c.object, stated, is, is)
				Masker{}.CompareMore(&list, c.object, stated, is, nil, nil, nil)
				said, explained := len(list.Fields) != 0, Explained(c.object, stated, is, nil)
				if !said && !explained { // No match, but only Explained knows it: the page says it without a place.
					if deliberate(withoutPlace, c.object.Kind, place, what) == "" {
						missed[place+": "+what+" has no place"] = true
					}
					return
				}
				text, _ := WithoutDefaults(c.object, stated, is, nil)
				if said && !reflect.DeepEqual(text, before) {
					return
				}
				if why := deliberate(notSaid, c.object.Kind, place, what); why != "" {
					mu.Lock()
					used[why] = true
					mu.Unlock()
					return
				}
				missed[fmt.Sprintf("%s: %s (list %v, text %v)", place, what, said, !reflect.DeepEqual(text, before))] = true
			})
			mu.Lock()
			tried += count
			mu.Unlock()
			if took := time.Since(began); took > 5*time.Second {
				t.Logf("%s: %d in %s", name, count, took)
			}
			if len(others) != 0 {
				all := slices.Sorted(maps.Keys(others))
				t.Errorf("%s, %d not said of two texts or by Helm:\n  %s", name, len(all), strings.Join(all[:min(len(all), 12)], "\n  "))
			}
			if len(missed) != 0 {
				all := slices.Sorted(maps.Keys(missed))
				t.Errorf("%s, %d not said:\n  %s", name, len(all), strings.Join(all[:min(len(all), 12)], "\n  "))
			}
		})
	}
}
