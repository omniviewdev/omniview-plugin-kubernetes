package manifests

import (
	"cmp"
	"slices"
	"strings"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// Mark is what an object says of the tool that manages it, beside the owner of the Set. Anybody can write one, so it
// is a claim of the object and proves nothing.
type Mark struct {
	// Tool is "flux" or "argo", and Kind the object of the tool: a HelmRelease, a Kustomization or an Application.
	Tool, Kind      string
	Namespace, Name string
}

// maxMarks is how many managers an answer names. Hardly any set has a second one.
const maxMarks = 3

const (
	fluxHelm      = "helm.toolkit.fluxcd.io/"
	fluxKustomize = "kustomize.toolkit.fluxcd.io/"
	argoTracking  = "argocd.argoproj.io/tracking-id"
	argoInstance  = "argocd.argoproj.io/instance"
)

// marks are what one object says: of Flux, then of Argo CD.
type marks [2]Mark

// marksOf reads the marks that Flux and Argo CD write. It copies nothing: every object of a page passes here.
func marksOf(object *unstructured.Unstructured) (out marks) {
	labels, annotations := fieldsAt(object.Object, "metadata", "labels"), fieldsAt(object.Object, "metadata", "annotations")
	text := func(from map[string]any, name string) string {
		value, _ := from[name].(string)
		// An annotation can be 256 KB, and is cleaned rune by rune.
		return Clip(Plain(value[:min(len(value), 4*MaxText)]), MaxText)
	}
	if name := text(labels, fluxHelm+"name"); name != "" {
		out[0] = Mark{"flux", "HelmRelease", text(labels, fluxHelm+"namespace"), name}
	} else if name := text(labels, fluxKustomize+"name"); name != "" {
		out[0] = Mark{"flux", "Kustomization", text(labels, fluxKustomize+"namespace"), name}
	}
	// `app:group/Kind:namespace/name`
	app, _, _ := strings.Cut(text(annotations, argoTracking), ":")
	if app = cmp.Or(app, text(labels, argoInstance)); app != "" {
		out[1] = Mark{Tool: "argo", Kind: "Application", Name: app}
	}
	return out
}

// MarksOf answers who of Flux and Argo CD says that an object is theirs.
func MarksOf(object *unstructured.Unstructured) []Mark {
	found := marksOf(object)
	return slices.DeleteFunc(found[:], func(m Mark) bool { return m == Mark{} })
}

// managed counts the marks of the objects of the owner, the most frequent first, and the objects that it looked at:
// its workloads and Services, or all of them where it has none. Nobody can say that there is no manager while it saw none.
func (l *State) managed() (found []Mark, counts map[Mark]int, looked int) {
	own := func(o *LiveObject) bool { return o.State == Observed && o.Owner != Other && o.Owner != Unmarked }
	runs := func(o *LiveObject) bool { return o.Health != nil || o.served.Kind == serviceKind }
	some := false
	for i := range l.Objects {
		some = some || own(&l.Objects[i]) && runs(&l.Objects[i])
	}
	counts = make(map[Mark]int)
	for i := range l.Objects {
		o := &l.Objects[i]
		if !own(o) || some && !runs(o) {
			continue
		}
		looked++
		for _, mark := range o.marks {
			if mark == (Mark{}) {
				continue
			}
			if counts[mark]++; counts[mark] == 1 {
				found = append(found, mark)
			}
		}
	}
	slices.SortStableFunc(found, func(a, b Mark) int { return counts[b] - counts[a] })
	return found, counts, looked
}

// managerFields answers nil while nobody can say anything. objects is how many of the `of` objects have a mark: a page
// must not take one stray label for a manager.
func (l *State) managerFields() map[string]any {
	found, counts, looked := l.managed()
	if looked == 0 {
		return nil
	}
	items := make([]any, min(len(found), maxMarks))
	for i := range items {
		item := map[string]any{"tool": found[i].Tool, "kind": found[i].Kind, "name": found[i].Name, "objects": counts[found[i]]}
		if found[i].Namespace != "" {
			item["namespace"] = found[i].Namespace
		}
		items[i] = item
	}
	return map[string]any{"items": items, "more": len(found) - len(items), "of": looked}
}
