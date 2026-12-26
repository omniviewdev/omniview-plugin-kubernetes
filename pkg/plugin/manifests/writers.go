package manifests

import "time"

// appliers are the names under which a folder of Kustomize is applied by the server, and what the page calls them.
var appliers = map[string]string{kubectl: kubectl, "kustomize-controller": "flux", "argocd-controller": "argocd"}

const kubectl = "kubectl"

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
			by := Writer{Name: name, At: at, Fields: fields}
			if entry["operation"] == "Apply" {
				by.Applies = appliers[name]
			}
			out = append(out, by)
		}
	}
	return out
}
