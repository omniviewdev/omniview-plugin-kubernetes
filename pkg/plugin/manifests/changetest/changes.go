// Package changetest changes objects at every place, one at a time, for the tests of what compares them. It knows nothing of how that is done.
package changetest

import (
	"bytes"
	"encoding/json"
	"fmt"
	"maps"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/util/intstr"
	"k8s.io/client-go/kubernetes/scheme"
)

// EveryChange calls visit for each single change of live. Something that only live has is not taken out: that brings it nearer to the files.
func EveryChange(stated, live any, place string, visit func(place, what string, value any)) {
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
		for _, name := range sorted(v) {
			if place == "" && (name == "apiVersion" || name == "kind") || place == "metadata" && name == "name" {
				continue // They say which object it is.
			}
			at := strings.TrimPrefix(place+"."+name, ".")
			if asked[name] != nil && v[name] != nil {
				less := maps.Clone(v)
				delete(less, name)
				visit(at, "gone", less)
			}
			EveryChange(asked[name], v[name], at, func(place, what string, value any) {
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
			EveryChange(at(asked, i), v[i], place+"[]", func(place, what string, value any) {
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
		if end := strings.LastIndex(v, "-"); end > 0 { // Such as the digest of a generated name.
			visit(place, "another without its end", v[:end])
			if len(v)-end == 11 {
				visit(place, "another with another end", v[:end]+"-kmtkmtkmtk")
			}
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

// EveryKind has an object of each kind that can be in files, with all its fields.
func EveryKind() map[string]Case {
	out := make(map[string]Case)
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
			panic(err)
		}
		version, kind := gvk.GroupVersion().String(), gvk.Kind
		if gvk.Kind != "Pod" {
			out["full "+gvk.String()] = Case{version, kind, "it", string(body), string(body)}
			continue
		}
		// A Pod with everything has too many places for one walk, so it is taken apart.
		var pod map[string]any
		decoder := json.NewDecoder(bytes.NewReader(body))
		decoder.UseNumber()
		if err := decoder.Decode(&pod); err != nil {
			panic(err)
		}
		spec := pod["spec"].(map[string]any)
		pod["spec"] = map[string]any{}
		for _, field := range sorted(spec) {
			pod["spec"] = map[string]any{field: spec[field]}
			part, _ := json.Marshal(pod)
			out["full Pod "+field] = Case{version, kind, "it", string(part), string(part)}
		}
	}
	return out
}

// Reasons are the changes of a cluster that a comparison passes over, by kind, place and change, each with its reason. There is no other
// one: whatever takes something away before it compares has its line here or below.
var Reasons = map[string]string{
	`ClusterRole rules\S* .*`: "a controller gathers them for a role with an aggregationRule, over whatever anybody writes there",
	`\S+ \S*\b(?:containers|ports|volumeMounts|volumes|imagePullSecrets|matchConditions|subjects|requests|derivedAttributes|forNodes|forZones|devices|sharedCounters|drivers|policies) order`: "the items have names, and the order says nothing",
	`Pod spec\.volumes\[\]\.projected\.sources order`: "each source has a file of its own",
	`PersistentVolumeClaim (?:spec\.(?:storageClassName|volumeName)|metadata\.annotations\.volume\.kubernetes\.io/storage-provisioner) another.*`: "a controller binds the claim, and nobody can change it afterwards",
	`PersistentVolume spec\.claimRef\.name another.*`:                                    "the controller says that it bound the volume",
	`Pod spec\.nodeName another.*`:                                                       "the scheduler picks the node, and nobody can change it afterwards",
	`Pod spec\.priority another.*`:                                                       "the class of the files says it, and the server refuses another one",
	`Service spec\.ports\[\]\.nodePort another.*`:                                        "the files ask for such a port and the server picks it. It is in the YAML",
	`Service spec\.ipFamilies order`:                                                     "the server picks them. They are in the YAML",
	`Secret data\.(?:token|namespace|ca\.crt) another.*`:                                 "the controller of the tokens writes them, and writes them again",
	`HorizontalPodAutoscaler metadata\.annotations\.autoscaling\S+/conditions another.*`: "the controller writes what it found",
	`ConfigMap metadata\.(?:labels|annotations)\.(?:argocd|kustomize)\S+ another.*`:      "a tool marks what is its own. It is said beside the object, and is in the YAML",
}

// ReasonsBefore are what is taken away before anything is compared. A comparison that gets a whole object has these too.
var ReasonsBefore = map[string]string{
	`\S+ status\S* .*`: "it is what happens, and no file asks for it",
	`\S+ metadata\.(?:managedFields|resourceVersion|generation|uid|creationTimestamp|selfLink)\S* .*`: "the server keeps them for itself, and takes them from nobody",
	`\S+ metadata\.annotations\.kubectl\.kubernetes\.io/last-applied-configuration .*`:                "kubectl keeps there what it applied. It is asked for what goes",
	`\S+ metadata\.annotations\.deployment\.kubernetes\.io/revision .*`:                               "the controller of the Deployment counts there",
}

// Deliberate is the reason of a change that is passed over, or nothing.
func Deliberate(places map[string]string, kind, place, what string) string {
	for pattern, why := range places {
		if regexp.MustCompile(`^(?:` + pattern + `)$`).MatchString(kind + " " + place + " " + what) {
			return why
		}
	}
	return ""
}

func sorted(group map[string]any) []string { return slices.Sorted(maps.Keys(group)) }

func at(items []any, i int) any {
	if i < len(items) {
		return items[i]
	}
	return nil
}
