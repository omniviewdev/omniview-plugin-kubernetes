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

// markOf reads the marks that Flux and Argo CD write. It copies nothing: every object of a page passes here.
func markOf(object *unstructured.Unstructured) Mark {
	labels, annotations := fieldsAt(object.Object, "metadata", "labels"), fieldsAt(object.Object, "metadata", "annotations")
	text := func(from map[string]any, name string) string {
		value, _ := from[name].(string)
		return Clip(Plain(value), MaxText)
	}
	if name := text(labels, fluxHelm+"name"); name != "" {
		return Mark{"flux", "HelmRelease", text(labels, fluxHelm+"namespace"), name}
	}
	if name := text(labels, fluxKustomize+"name"); name != "" {
		return Mark{"flux", "Kustomization", text(labels, fluxKustomize+"namespace"), name}
	}
	// `app:group/Kind:namespace/name`
	app, _, _ := strings.Cut(text(annotations, argoTracking), ":")
	if app = cmp.Or(app, text(labels, argoInstance)); app != "" {
		return Mark{Tool: "argo", Kind: "Application", Name: app}
	}
	return Mark{}
}

// managed answers who the objects say manages them, the one that most name first. looked is false while no object of
// the owner was seen, and then nobody can say that there is no manager.
func (l *State) managed() (marks []Mark, looked bool) {
	counts := make(map[Mark]int)
	for i := range l.Objects {
		o := &l.Objects[i]
		if o.State != Observed || o.Owner == Other || o.Owner == Unmarked {
			continue
		}
		looked = true
		if o.mark == (Mark{}) {
			continue
		}
		if counts[o.mark]++; counts[o.mark] == 1 {
			marks = append(marks, o.mark)
		}
	}
	slices.SortStableFunc(marks, func(a, b Mark) int { return counts[b] - counts[a] })
	return marks, looked
}

// managerFields answers nil while nobody can say anything.
func (l *State) managerFields() map[string]any {
	marks, looked := l.managed()
	if !looked {
		return nil
	}
	items := make([]any, min(len(marks), maxMarks))
	for i := range items {
		item := map[string]any{"tool": marks[i].Tool, "kind": marks[i].Kind, "name": marks[i].Name}
		if marks[i].Namespace != "" {
			item["namespace"] = marks[i].Namespace
		}
		items[i] = item
	}
	return map[string]any{"items": items, "more": len(marks) - len(items)}
}
