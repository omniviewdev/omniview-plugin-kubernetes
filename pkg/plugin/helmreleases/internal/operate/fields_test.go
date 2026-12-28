package operate

import (
	"slices"
	"testing"
)

// The editor marks only what the schema of a chart forbids itself.
func TestWhatASchemaForbidsAndWhatIsAGuess(t *testing.T) {
	const schema = `{"additionalProperties": false, "definitions": {"port": {"type": "integer"}}, "properties": {
		"replicas": {"type": "integer"}, "image": {"enum": ["a", "b"]}, "port": {"$ref": "#/definitions/port"},
		"auth": {"type": "object", "additionalProperties": false, "properties": {"user": {}}},
		"open": {"type": "object", "properties": {"x": {}}},
		"some": {"additionalProperties": false, "patternProperties": {"^x": {}}, "properties": {"y": {}}},
		"either": {"additionalProperties": false, "oneOf": [{}], "properties": {"z": {}}}}}`
	var fields []Field
	closed, remote := fieldsOfSchema([]byte(schema), func(f Field) { fields = append(fields, f) })
	typed := func(path string) bool {
		return slices.ContainsFunc(fields, func(f Field) bool { return f.Path == path && f.Typed })
	}
	expect(t, []any{closed, remote, typed("replicas"), typed("port"), typed("image"), typed("auth.user")}, []any{[]string{"", "auth"}, false, true, true, false, false})
}
