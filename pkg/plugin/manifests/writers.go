package manifests

import "time"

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
			out = append(out, Writer{Name: name, At: at, Fields: fields})
		}
	}
	return out
}
