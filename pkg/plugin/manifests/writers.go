package manifests

import (
	"slices"
	"time"
)

// appliers are the names under which a folder of Kustomize is applied by the server: kubectl, Flux and Argo CD.
var appliers = []string{"kubectl", "kustomize-controller", "argocd-controller"}

// WritersOf reads who wrote which fields of an object.
func WritersOf(live map[string]any) (out []Writer) {
	metadata, _ := live["metadata"].(map[string]any)
	all, _ := metadata["managedFields"].([]any)
	for _, it := range all {
		entry, _ := it.(map[string]any)
		name, _ := entry["manager"].(string)
		fields, _ := entry["fieldsV1"].(map[string]any)
		text, _ := entry["time"].(string)
		at, _ := time.Parse(time.RFC3339, text)
		if name = Clip(Plain(name), 128); name != "" && fields != nil {
			operation, _ := entry["operation"].(string)
			out = append(out, Writer{Name: name, At: at, Fields: fields, Applies: operation == "Apply" && slices.Contains(appliers, name)})
		}
	}
	return out
}
