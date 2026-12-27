package resource

import (
	"bytes"
	"encoding/json"
	"slices"
	"strings"
)

// A node class says how a cloud makes a Node: its startup script and instance metadata can hold credentials. Those places are marked sensitive (`x-sensitive`) in the schema the host reads, so that what it lends
// another plugin, previews, keeps or shows an agent holds a mark there and not the value. The person still reads and edits their own.

// nodeClassKind reports a kind that a Karpenter nodeClassRef can name.
func nodeClassKind(group, kind string) bool {
	return group != "" && strings.HasSuffix(kind, "NodeClass")
}

// nodeClassSecretNames are the members that hold a script or metadata of any cloud, written without case or separators.
var nodeClassSecretNames = []string{"userdata", "metadata", "customdata", "startupscript", "script"}

func nodeClassSecretName(name string) bool {
	return slices.Contains(nodeClassSecretNames, strings.ToLower(strings.NewReplacer("-", "", "_", "").Replace(name)))
}

// coverNativeNodeClasses marks the node classes of an OpenAPI document. A document with none is returned as it came.
func coverNativeNodeClasses(data []byte) ([]byte, error) {
	if !bytes.Contains(data, []byte(`NodeClass"`)) {
		return data, nil
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	var document map[string]any
	if err := decoder.Decode(&document); err != nil {
		return nil, err
	}
	components, _ := document["components"].(map[string]any)
	schemas, _ := components["schemas"].(map[string]any)
	cover := nodeClassCover{components: schemas, seen: map[string]bool{}}
	marked := false
	for _, component := range schemas {
		schema, _ := component.(map[string]any)
		kinds, _ := schema["x-kubernetes-group-version-kind"].([]any)
		if slices.ContainsFunc(kinds, func(entry any) bool {
			named, _ := entry.(map[string]any)
			group, _ := named["group"].(string)
			kind, _ := named["kind"].(string)
			return nodeClassKind(group, kind)
		}) {
			cover.object(schema)
			marked = true
		}
	}
	if !marked {
		return data, nil
	}
	return json.Marshal(document)
}

// nodeClassCover walks the schema of a node class. components and seen follow the references of a document; a definition's schema has none.
type nodeClassCover struct {
	components map[string]any
	seen       map[string]bool
}

// object marks the schema of a node class itself, apart from what every object says of itself. One that keeps any member is marked at its root, which leaves the host no body of it to show.
func (c nodeClassCover) object(schema map[string]any) {
	if openSchema(schema) {
		schema["x-sensitive"] = true
		return
	}
	properties, _ := schema["properties"].(map[string]any)
	for name, member := range properties {
		if name != "apiVersion" && name != "kind" && name != "metadata" {
			properties[name] = c.member(name, member)
		}
	}
}

// member is the schema of a member as it is to stand: covered where its name says a script or metadata, or where it keeps members nobody declared, which may be any of them.
func (c nodeClassCover) member(name string, schema any) any {
	declared, ok := schema.(map[string]any)
	if !ok {
		return schema
	}
	if nodeClassSecretName(name) || openSchema(declared) {
		return coveredSchema(declared)
	}
	c.within(declared)
	return declared
}

// within walks what a schema holds.
func (c nodeClassCover) within(schema map[string]any) {
	if reference, ok := schema["$ref"].(string); ok {
		target := strings.TrimPrefix(reference, "#/components/schemas/")
		if referred, ok := c.components[target].(map[string]any); ok && !c.seen[target] {
			c.seen[target] = true
			c.within(referred)
		}
	}
	properties, _ := schema["properties"].(map[string]any)
	for name, member := range properties {
		properties[name] = c.member(name, member)
	}
	for _, keyword := range []string{"items", "additionalProperties"} {
		if held, ok := schema[keyword]; ok {
			schema[keyword] = c.member("", held)
		}
	}
	for _, keyword := range []string{"allOf", "anyOf", "oneOf"} {
		branches, _ := schema[keyword].([]any)
		for _, branch := range branches {
			if declared, ok := branch.(map[string]any); ok {
				c.within(declared)
			}
		}
	}
}

// openSchema reports a schema whose value may hold members it does not declare.
func openSchema(schema map[string]any) bool {
	if schema["x-kubernetes-preserve-unknown-fields"] == true || schema["x-kubernetes-embedded-resource"] == true || schema["additionalProperties"] == true {
		return true
	}
	if held, ok := schema["additionalProperties"].(map[string]any); ok {
		return len(held) == 0
	}
	if schema["type"] != "object" {
		return false
	}
	return !slices.ContainsFunc([]string{"properties", "$ref", "allOf", "anyOf", "oneOf"}, func(keyword string) bool {
		_, has := schema[keyword]
		return has
	})
}

// coveredSchema says what a marked value is and nothing of what it holds: the host replaces the value whole, and a schema that declares nothing inside it leaves it no place it cannot list.
func coveredSchema(schema map[string]any) map[string]any {
	covered := map[string]any{"x-sensitive": true}
	for _, keyword := range []string{"type", "description", "x-kubernetes-int-or-string"} {
		if value, ok := schema[keyword]; ok {
			covered[keyword] = value
		}
	}
	return covered
}
