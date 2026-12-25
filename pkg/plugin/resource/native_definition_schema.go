package resource

import resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

// What a version's schema says of a place in a record. A hint names a value only where the schema describes it, as a scalar, and where no schema on the way to it marks it
// sensitive: what is not known to be safe is left out. The server describes the metadata of every object, so a path under it is read by that description and not by the definition's.

// nativeSchemaVisits bounds the schemas read for the hints of one version. A path past it is not described.
const nativeSchemaVisits = 1 << 16

var (
	nativeStringSchema  = map[string]any{"type": "string"}
	nativeNumberSchema  = map[string]any{"type": "integer"}
	nativeStringsSchema = map[string]any{"type": "object", "additionalProperties": nativeStringSchema}
	// nativeMetadataSchema is the scalars and maps of ObjectMeta.
	nativeMetadataSchema = map[string]any{"type": "object", "properties": map[string]any{
		"name": nativeStringSchema, "generateName": nativeStringSchema, "namespace": nativeStringSchema, "uid": nativeStringSchema,
		"resourceVersion": nativeStringSchema, "creationTimestamp": nativeStringSchema, "deletionTimestamp": nativeStringSchema,
		"generation": nativeNumberSchema, "deletionGracePeriodSeconds": nativeNumberSchema,
		"labels": nativeStringsSchema, "annotations": nativeStringsSchema,
	}}
)

// nativePlace is the schemas that apply to one place: the structural one first, which says what is there, then those of allOf, anyOf, oneOf and not, which are read for marks.
type nativePlace []map[string]any

type nativeSchema struct {
	root   map[string]any
	visits int
}

func newNativeSchema(root map[string]any) *nativeSchema {
	return &nativeSchema{root: root, visits: nativeSchemaVisits}
}

// enter adds a schema and its junctors to a place, or says that one of them marks the place sensitive or that the visits are spent.
func (s *nativeSchema) enter(at nativePlace, schema map[string]any) (nativePlace, bool) {
	if s.visits == 0 || nativeMarkedSensitive(schema) {
		return nil, false
	}
	s.visits--
	at = append(at, schema)
	ok := true
	for _, junctor := range [...]string{"allOf", "anyOf", "oneOf"} {
		branches, _ := schema[junctor].([]any)
		for _, entry := range branches {
			if branch, is := entry.(map[string]any); is && ok {
				at, ok = s.enter(at, branch)
			}
		}
	}
	if negated, is := schema["not"].(map[string]any); is && ok {
		at, ok = s.enter(at, negated)
	}
	return at, ok
}

// step is the place child names below at, or false when the structural schema does not describe one.
func (s *nativeSchema) step(at nativePlace, child func(map[string]any) map[string]any) (nativePlace, bool) {
	var next nativePlace
	for i, schema := range at {
		below := child(schema)
		if below == nil {
			if i == 0 {
				return nil, false
			}
			continue
		}
		var ok bool
		if next, ok = s.enter(next, below); !ok {
			return nil, false
		}
	}
	return next, len(next) != 0
}

func (s *nativeSchema) member(at nativePlace, name string) (nativePlace, bool) {
	return s.step(at, func(schema map[string]any) map[string]any {
		properties, _ := schema["properties"].(map[string]any)
		if property, declared := properties[name].(map[string]any); declared {
			return property
		}
		values, _ := schema["additionalProperties"].(map[string]any)
		return values
	})
}

func (s *nativeSchema) items(at nativePlace) (nativePlace, bool) {
	return s.step(at, func(schema map[string]any) map[string]any {
		items, _ := schema["items"].(map[string]any)
		return items
	})
}

// scalar says that the value at path is described as one scalar that may be shown.
func (s *nativeSchema) scalar(path resourcev2.FieldPath) bool {
	at, ok := s.enter(nil, s.root)
	if ok && len(path) != 0 && path[0] == "metadata" {
		at, ok = s.enter(nil, nativeMetadataSchema)
		path = path[1:]
	}
	for _, name := range path {
		if !ok {
			return false
		}
		at, ok = s.member(at, name)
	}
	return ok && nativeScalar(at)
}

// lacks says that no schema of the place declares a member of this name, whatever it says of it, and none leaves one
// free to be there. Where the visits are spent it is not known, and so not said.
func (s *nativeSchema) lacks(at nativePlace, name string) bool {
	if s.visits == 0 || len(at) == 0 {
		return false
	}
	for _, schema := range at {
		properties, _ := schema["properties"].(map[string]any)
		additional := schema["additionalProperties"]
		if _, declared := properties[name]; declared || schema["x-kubernetes-preserve-unknown-fields"] == true || additional != nil && additional != false {
			return false
		}
	}
	return true
}

// status reads what the schema declares under status: a phase word, and conditions with at least a type and a status, or a
// type and something to say of it where they declare no status at all (each is then listed while it holds).
func (s *nativeSchema) status() (phase bool, conditions *resourcev2.ConditionsHint) {
	root, _ := s.enter(nil, s.root)
	status, _ := s.member(root, "status")
	if word, ok := s.member(status, "phase"); ok {
		phase = word[0]["type"] == "string"
	}
	list, ok := s.member(status, "conditions")
	if !ok || list[0]["type"] != "array" {
		return phase, nil
	}
	item, _ := s.items(list)
	member := func(name string) string {
		if at, ok := s.member(item, name); ok && nativeScalar(at) {
			return name
		}
		return ""
	}
	hint := resourcev2.ConditionsHint{
		Path: nativeConditionsPath, Type: member("type"), Status: member("status"),
		Reason: member("reason"), Message: member("message"), Time: member("lastTransitionTime"),
	}
	if hint.Status == "" {
		// A status that the schema declares and that cannot be drawn is not the same as none.
		if !s.lacks(item, "status") || hint.Reason == "" && hint.Message == "" {
			return phase, nil
		}
		hint.WithoutStatus = true
	}
	if hint.Type == "" {
		return phase, nil
	}
	return phase, &hint
}

// nativeMarkedSensitive says that a schema marks its values secret, by the marks a host's privacy rules read.
func nativeMarkedSensitive(schema map[string]any) bool {
	switch schema["format"] {
	case "password", "binary", "byte":
		return true
	}
	return schema["writeOnly"] == true || schema["x-sensitive"] == true
}

func nativeScalar(at nativePlace) bool {
	switch at[0]["type"] {
	case "string", "integer", "number", "boolean":
		return true
	}
	return at[0]["x-kubernetes-int-or-string"] == true
}
