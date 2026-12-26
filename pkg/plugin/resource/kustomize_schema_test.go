package resource

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestOnlyASchemaThatNamesTheFieldsLacksOne(t *testing.T) {
	const thing = `{
		"Thing": {"type": "object", "properties": {
			"spec": {"allOf": [{"$ref": "#/components/schemas/Spec"}], "default": {}},
			"free": {"type": "object"}, "any": {"type": "object", "x-kubernetes-preserve-unknown-fields": true},
			"labels": {"type": "object", "additionalProperties": {"type": "string"}},
			"either": {"oneOf": [{"type": "string"}, {"type": "object", "properties": {"a": {}}}]},
			"loop": {"$ref": "#/components/schemas/Loop"}, "lost": {"$ref": "#/components/schemas/Gone"}
		}},
		"Spec": {"type": "object", "properties": {"replicas": {"type": "integer"}, "containers": {"type": "array", "items": {"allOf": [{"$ref": "#/components/schemas/Container"}]}}}},
		"Container": {"type": "object", "properties": {"image": {"type": "string"}, "limits": {"type": "object", "additionalProperties": {"$ref": "#/components/schemas/Quantity"}}}},
		"Quantity": {"type": "string"},
		"Loop": {"$ref": "#/components/schemas/Loop"}
	}`
	v := &versionSchemas{decoded: map[string]map[string]any{}}
	require.NoError(t, json.Unmarshal([]byte(thing), &v.components))
	for path, want := range map[string]bool{
		"spec": false, "spec.replicas": false, "spec.replica": true, "spce": true, "spec.containers.[].image": false, "spec.containers.[].imge": true, "spec.containers.[].limits.cpu": false,
		"free.x": false, "any.x.y": false, "labels.x": false, "either.b": false, "loop.x": false, "lost.x": false,
	} {
		require.Equal(t, want, v.lacks(map[string]any{"$ref": "#/components/schemas/Thing"}, strings.Split(path, "."), 0), path)
	}
}
