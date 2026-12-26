package kustomize

import (
	"encoding/json"
	"path"
	"path/filepath"
	"time"

	"sigs.k8s.io/kustomize/api/types"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/confined"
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
	Change
}

// How an entry came out.
const (
	stepChanges = "changes"
	stepNothing = "nothing"
	// stepUnknown is an entry that cannot be rendered without a later one, or for which no time was left.
	stepUnknown = "unknown"
	stepFailed  = "failed"
)

// order is the one in which Kustomize applies the fields. What only sets how others work comes after them.
var order = []string{
	"resources", "bases", "configMapGenerator", "secretGenerator", "generators", "generatorOptions", "components",
	"patchesStrategicMerge", "patches", "namespace", "namePrefix", "nameSuffix", "labels", "commonLabels", "commonAnnotations", "patchesJson6902", "replicas", "images", "imageTags", "replacements",
	"transformers", "validators", "vars", "configurations", "crds", "openapi", "sortOptions", "buildMetadata",
}

// brings are the fields that add objects. The others keep the objects and their order.
var brings = map[string]bool{"resources": true, "bases": true, "configMapGenerator": true, "secretGenerator": true, "generators": true, "components": true}

// outOfTime is the word of the process that is ended at its limit too.
const outOfTime refusal = confined.Time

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

// steps renders a kustomization once for each entry, with those before it. until ends the work early.
func (w *work) steps(k *kustomization, until time.Time) ([]Step, refusal) {
	entries, err := entriesOf(k.spec)
	if err != nil {
		return nil, failedBuild
	}
	out := make([]Step, 0, len(entries))
	left := maxFields
	var last []built
	waiting := 0
	var failed refusal
	for _, e := range entries {
		step := Step{Field: e.field, Index: e.index, Name: k.nameOf(e.field, e.index), State: stepUnknown}
		var now []built
		var err error = outOfTime
		if time.Now().Before(until) {
			var undo func()
			if undo, err = w.replace(k, e.until); err == nil {
				now, err = w.build(k.dir)
				undo()
			}
		}
		if err != nil {
			if waiting++; waiting == 1 {
				failed = whyNot(err)
			}
			out = append(out, step)
			continue
		}
		step.Before = waiting != 0
		waiting, failed = 0, ""
		step.Change = compare(last, now, !brings[e.field], &left)
		if step.State = stepChanges; step.empty() {
			step.State = stepNothing
		}
		last = now
		out = append(out, step)
	}
	// The whole kustomization does not render, and the first of the last ones that failed is why.
	if waiting != 0 && failed != outOfTime {
		out[len(out)-waiting].State = stepFailed
	}
	return out, failed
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

// culprit finds the entry that makes a build fail, in the lowest kustomization that fails by itself.
func (w *work) culprit(k *kustomization, why refusal, until time.Time) Problem {
	if why == outOfTime || why == manyObjects || why == largeOutput { // It is no single entry.
		return Problem{Code: why, File: k.file}
	}
	for _, use := range k.uses {
		below := w.open(use.Path)
		if below.kind == types.ComponentKind || use.Field != "resources" && use.Field != "bases" || !time.Now().Before(until) {
			continue
		}
		if _, err := w.build(below.dir); err != nil {
			return w.culprit(below, whyNot(err), until)
		}
	}
	out := Problem{Code: why, File: k.file}
	steps, _ := w.steps(k, until)
	for _, step := range steps {
		if step.State == stepFailed {
			out.Field, out.Index, out.Name = step.Field, step.Index, step.Name
		}
	}
	return out
}
