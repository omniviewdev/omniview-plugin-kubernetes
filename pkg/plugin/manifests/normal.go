package manifests

import (
	"bytes"
	"encoding/json"
	"maps"
	"strings"

	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/scheme"
)

// Own answers an object without what the cluster writes itself, so that two states compare by what somebody asked for.
func Own(fields map[string]any) map[string]any {
	if fields == nil {
		return nil
	}
	out := maps.Clone(fields)
	delete(out, "status")
	if metadata, ok := out["metadata"].(map[string]any); ok {
		metadata = maps.Clone(metadata)
		for _, name := range []string{"managedFields", "resourceVersion", "generation", "uid", "creationTimestamp", "selfLink"} {
			delete(metadata, name)
		}
		if notes, ok := metadata["annotations"].(map[string]any); ok {
			notes = maps.Clone(notes)
			delete(notes, "kubectl.kubernetes.io/last-applied-configuration")
			delete(notes, "deployment.kubernetes.io/revision")
			metadata["annotations"] = notes
		}
		out["metadata"] = metadata
	}
	return out
}

// Normal writes an object of a manifest as the API server would: 1000m is 1 there, and stringData is data. An
// object of a kind that is not built in stays as it is.
func Normal(fields map[string]any) map[string]any {
	body, err := json.Marshal(fields)
	if err != nil {
		return fields
	}
	version, _ := fields["apiVersion"].(string)
	kind, _ := fields["kind"].(string)
	typed, err := scheme.Scheme.New(schema.FromAPIVersionAndKind(version, kind))
	if err != nil || json.Unmarshal(body, typed) != nil {
		return fields
	}
	if body, err = json.Marshal(typed); err != nil {
		return fields
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.UseNumber()
	var out map[string]any
	if decoder.Decode(&out) != nil {
		return fields
	}
	out, _ = Only(out, fields).(map[string]any)
	out["apiVersion"], out["kind"] = fields["apiVersion"], fields["kind"]
	if texts, ok := out["stringData"].(map[string]any); ok && kind == "Secret" {
		data, _ := out["data"].(map[string]any)
		data = maps.Clone(data)
		if data == nil {
			data = make(map[string]any)
		}
		for name, value := range texts {
			text, _ := value.(string)
			encoded, _ := json.Marshal([]byte(text)) // Bytes are base64 in JSON.
			data[name] = strings.Trim(string(encoded), `"`)
		}
		delete(out, "stringData")
		out["data"] = data
	}
	return Own(out)
}

// Only answers a value without the places that another one does not have. A typed object writes some fields that nobody
// stated, such as a target port of 0.
func Only(value, stated any) any {
	switch want := stated.(type) {
	case map[string]any:
		have, ok := value.(map[string]any)
		if !ok {
			return value
		}
		out := make(map[string]any, len(want))
		for name := range want {
			if inner, ok := have[name]; ok {
				out[name] = Only(inner, want[name])
			}
		}
		return out
	case []any:
		have, ok := value.([]any)
		if !ok || len(have) != len(want) {
			return value
		}
		out := make([]any, len(want))
		for i := range want {
			out[i] = Only(have[i], want[i])
		}
		return out
	}
	return value
}
