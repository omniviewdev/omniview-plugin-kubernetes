package kustomize

import (
	"encoding/json"
	"maps"
	"path"
	"path/filepath"
	"slices"

	"sigs.k8s.io/kustomize/api/types"
)

// Step is one entry of a kustomization and what the result gets from it.
type Step struct {
	Field string `json:"field"`
	Index int    `json:"index"`
	// Name is what the entry names: a file, an image, an object. An entry with its text in place has none.
	Name  string `json:"name,omitempty"`
	State string `json:"state"`
	// Before says that the change has a part of the entries before it, which gave no result alone.
	Before bool `json:"before,omitempty"`
	// With is the entry without which this one changes nothing.
	With *Entry `json:"with,omitempty"`
	Change
}

// Entry names an entry of a kustomization.
type Entry struct {
	Field string `json:"field"`
	Index int    `json:"index"`
	Name  string `json:"name,omitempty"`
}

// How an entry came out.
const (
	stepChanges = "changes"
	// stepNothing is only said when the whole kustomization renders the same without the entry.
	stepNothing = "nothing"
	// stepWith is an entry that changes nothing by itself, and something with a later one.
	stepWith = "with"
	// stepAlone is an entry that changes nothing by itself, and nobody looked yet whether it does with a later one.
	stepAlone = "alone"
	// stepUnknown is an entry that cannot be rendered without a later one, for which no time was left, or of which nobody
	// knows what it changed.
	stepUnknown = "unknown"
	stepFailed  = "failed"
)

// order is the one in which Kustomize uses the fields: first what sets how it reads and changes objects.
var order = []string{
	"openapi", "buildMetadata", "resources", "bases", "configurations", "crds", "generatorOptions", "configMapGenerator", "secretGenerator", "generators", "components",
	"patchesStrategicMerge", "patches", "namespace", "namePrefix", "nameSuffix", "labels", "commonLabels", "commonAnnotations", "patchesJson6902", "replicas", "images", "imageTags", "replacements",
	"transformers", "validators", "vars", "sortOptions",
}

type entry struct {
	field string
	index int
	// until is the kustomization with everything up to this entry.
	until map[string]any
}

// entriesOf takes a kustomization apart, each time with one entry more.
func entriesOf(spec types.Kustomization) ([]entry, error) {
	body, err := json.Marshal(spec)
	if err != nil {
		return nil, err
	}
	var whole map[string]any
	if err := json.Unmarshal(body, &whole); err != nil {
		return nil, err
	}
	base := map[string]any{}
	for _, field := range []string{"apiVersion", "kind", "metadata"} {
		if value, ok := whole[field]; ok {
			base[field] = value
		}
	}
	var out []entry
	add := func(field string, index int, value any) {
		until := make(map[string]any, len(base)+1)
		for name, held := range base {
			until[name] = held
		}
		until[field] = value
		base = until
		out = append(out, entry{field, index, until})
	}
	for _, field := range order {
		switch value := whole[field].(type) {
		case nil:
		case []any:
			for i := range value {
				add(field, i, value[:i+1])
			}
		default:
			add(field, 0, value)
		}
	}
	return out, nil
}

// without is a part of a kustomization that lacks one entry. It answers nothing when no other is left.
func without(until map[string]any, e entry) map[string]any {
	out := maps.Clone(until)
	delete(out, e.field)
	if list, ok := until[e.field].([]any); ok && len(list) > 1 {
		out[e.field] = slices.Concat(list[:e.index], list[e.index+1:])
	}
	for _, field := range order {
		if _, ok := out[field]; ok {
			return out
		}
	}
	return nil
}

// nameOf is what an entry names, when that can be told.
//
//nolint:staticcheck // Folders have the fields that Kustomize calls deprecated, and it still renders them.
func (k *kustomization) nameOf(field string, index int) string {
	s := &k.spec
	file := func(text string) string {
		if inline(text) {
			return ""
		}
		return named(text)
	}
	target := func(p types.Patch) string {
		if p.Path != "" || p.Target == nil {
			return named(p.Path)
		}
		return named(path.Join(p.Target.Kind, p.Target.Name))
	}
	switch field {
	case "resources":
		return named(filepath.ToSlash(s.Resources[index]))
	case "bases":
		return named(filepath.ToSlash(s.Bases[index]))
	case "components":
		return named(filepath.ToSlash(s.Components[index]))
	case "crds":
		return named(s.Crds[index])
	case "configurations":
		return named(s.Configurations[index])
	case "configMapGenerator":
		return named(s.ConfigMapGenerator[index].Name)
	case "secretGenerator":
		return named(s.SecretGenerator[index].Name)
	case "generators":
		return file(s.Generators[index])
	case "transformers":
		return file(s.Transformers[index])
	case "validators":
		return file(s.Validators[index])
	case "patchesStrategicMerge":
		return file(string(s.PatchesStrategicMerge[index]))
	case "patches":
		return target(s.Patches[index])
	case "patchesJson6902":
		return target(s.PatchesJson6902[index])
	case "namespace":
		return named(s.Namespace)
	case "namePrefix":
		return named(s.NamePrefix)
	case "nameSuffix":
		return named(s.NameSuffix)
	case "replicas":
		return named(s.Replicas[index].Name)
	case "images":
		return address(s.Images[index].Name)
	case "imageTags":
		return address(s.ImageTags[index].Name)
	case "replacements":
		return named(s.Replacements[index].Path)
	case "vars":
		return named(s.Vars[index].Name)
	}
	return ""
}
