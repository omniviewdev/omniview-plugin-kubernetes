package resource

import (
	"crypto/sha256"
	"encoding/hex"
	"slices"
	"strings"
	"sync"

	"github.com/omniview/kubernetes/pkg/plugin/resource/resourcers"
	"github.com/omniview/kubernetes/pkg/safetext"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/watch"
)

// The presentation of a custom resource comes from its CustomResourceDefinition, which whoever installed it wrote: it is untrusted. The definition watch of a connection
// (native_catalog_watch.go) reads whole definitions and keeps of each only what a type's presentation can say (nativeDefinitionHints), never the object. Everything is bounded before it
// is copied: the versions and columns that are looked at, the columns and bytes that are kept, and the length of the path that is parsed.
//
// A column's path is the server's JSONPath, and no JSONPath engine reads it here: only a chain of member names is taken (nativeMemberPath), which is what a resourcev2.FieldPath can
// say. A column with any other expression is left out; it is never evaluated and never approximated.

const (
	nativeDefinitionVersions = 64      // served versions of one definition that are read
	nativeColumnsScanned     = 256     // columns of one version that are looked at
	nativeColumnBytesPerType = 4 << 10 // IDs, titles, descriptions and path names of one type's columns
	nativeJSONPathBytes      = 1 << 10
	nativeEllipsis           = "…"
)

// nativeDefinitionHints is what one served version of a definition says of the presentation of its type. It is immutable once made. Its members are exported for the refresh, which
// compares what it read by its JSON.
type nativeDefinitionHints struct {
	Columns []resourcev2.ColumnHint
	// Phase says the schema has a status.phase string.
	Phase bool
	// Conditions is set when the schema has a status.conditions list of objects with a type and a status.
	Conditions *resourcev2.ConditionsHint
}

// nativeCRDHints holds what a connection's definition watch read, by definition name (the plural and group of the resource) and served version. The zero value is empty and ready.
type nativeCRDHints struct {
	mu          sync.RWMutex
	definitions map[string]map[string]*nativeDefinitionHints
}

// observe takes one event of the definition watch.
func (h *nativeCRDHints) observe(event watch.EventType, object runtime.Object) {
	definition, ok := object.(*unstructured.Unstructured)
	if !ok || definition.GetName() == "" {
		return
	}
	var versions map[string]*nativeDefinitionHints
	if event != watch.Deleted {
		versions = nativeDefinitionVersionHints(definition.Object)
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(versions) == 0 {
		delete(h.definitions, definition.GetName())
		return
	}
	if h.definitions == nil {
		h.definitions = make(map[string]map[string]*nativeDefinitionHints)
	}
	h.definitions[definition.GetName()] = versions
}

func (h *nativeCRDHints) of(gvr schema.GroupVersionResource) *nativeDefinitionHints {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return h.definitions[gvr.Resource+"."+gvr.Group][gvr.Version]
}

// size is how many definitions have something to say.
func (h *nativeCRDHints) size() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.definitions)
}

// apply gives each type outside the built-in groups what its definition says of the version its default representation reads.
func (h *nativeCRDHints) apply(bindings map[string]nativeType) {
	for token, binding := range bindings {
		if nativeBuiltinGroup(binding.GVR.Group) {
			continue
		}
		if binding.Definition = h.of(binding.GVR); binding.Definition != nil {
			bindings[token] = binding
		}
	}
}

func nativeDefinitionVersionHints(definition map[string]any) map[string]*nativeDefinitionHints {
	listed, _, _ := unstructured.NestedFieldNoCopy(definition, "spec", "versions")
	entries, _ := listed.([]any)
	var versions map[string]*nativeDefinitionHints
	served, dropped := 0, 0
	for _, entry := range entries {
		if served == nativeDefinitionVersions {
			break
		}
		version, _ := entry.(map[string]any)
		name, _ := version["name"].(string)
		if on, _ := version["served"].(bool); !on || name == "" {
			continue
		}
		served++
		columns, _ := version["additionalPrinterColumns"].([]any)
		hints := &nativeDefinitionHints{}
		var left int
		hints.Columns, left = nativePrinterColumns(columns)
		dropped += left
		hints.Phase, hints.Conditions = nativeSchemaStatus(version)
		if len(hints.Columns) == 0 && !hints.Phase && hints.Conditions == nil {
			continue
		}
		if versions == nil {
			versions = make(map[string]*nativeDefinitionHints)
		}
		versions[name] = hints
	}
	if dropped != 0 {
		// A count only: the names and expressions are the cluster's.
		providerLog(nil).Debugw("printer columns left out", "count", dropped)
	}
	return versions
}

// nativeSchemaStatus reads what the schema of a version declares under status.
func nativeSchemaStatus(version map[string]any) (phase bool, conditions *resourcev2.ConditionsHint) {
	status, _, _ := unstructured.NestedFieldNoCopy(version, "schema", "openAPIV3Schema", "properties", "status", "properties")
	members, _ := status.(map[string]any)
	word, _ := members["phase"].(map[string]any)
	phase = word["type"] == "string"
	list, _ := members["conditions"].(map[string]any)
	if list["type"] != "array" {
		return phase, nil
	}
	items, _ := list["items"].(map[string]any)
	item, _ := items["properties"].(map[string]any)
	member := func(name string) string {
		if _, declared := item[name]; declared {
			return name
		}
		return ""
	}
	hint := resourcev2.ConditionsHint{
		Path: nativeConditionsPath, Type: member("type"), Status: member("status"),
		Reason: member("reason"), Message: member("message"), Time: member("lastTransitionTime"),
	}
	if hint.Type == "" || hint.Status == "" {
		return phase, nil
	}
	return phase, &hint
}

// nativePrinterColumns is the column hints of a version's printer columns, and how many columns are not among them. The columns that are always shown (priority 0) come first, and
// each of the two sets keeps the definition's order.
func nativePrinterColumns(listed []any) ([]resourcev2.ColumnHint, int) {
	scanned := listed[:min(len(listed), nativeColumnsScanned)]
	var kept []resourcev2.ColumnHint
	size := 0
	for priority := range 2 {
		for _, entry := range scanned {
			if len(kept) == resourcev2.MaxPresentationColumns {
				break
			}
			definition, _ := entry.(map[string]any)
			if nativeColumnPriority(definition) != priority {
				continue
			}
			column, ok := nativePrinterColumn(definition)
			if !ok || slices.ContainsFunc(kept, func(other resourcev2.ColumnHint) bool { return other.ID == column.ID }) {
				continue
			}
			bytes := len(column.ID) + len(column.Title) + len(column.Description)
			for _, segment := range column.Path {
				bytes += len(segment)
			}
			if size+bytes > nativeColumnBytesPerType {
				continue
			}
			size += bytes
			kept = append(kept, column)
		}
	}
	return kept, len(listed) - len(kept)
}

// nativeColumnPriority is 0 for a column kubectl always shows and 1 for one it shows only wide.
func nativeColumnPriority(definition map[string]any) int {
	if priority, _ := definition["priority"].(int64); priority != 0 {
		return 1
	}
	return 0
}

// nativePrinterColumn is the hint of one printer column, or false for one that is left out: one with a title the SDK refuses, a path that is not a chain of member names, or a
// value that may be a secret. A description the SDK refuses is left out on its own.
func nativePrinterColumn(definition map[string]any) (resourcev2.ColumnHint, bool) {
	var none resourcev2.ColumnHint
	title, _ := definition["name"].(string)
	expression, _ := definition["jsonPath"].(string)
	if definition["format"] == "password" || strings.TrimSpace(title) == "" {
		return none, false
	}
	path, ok := nativeMemberPath(expression)
	if !ok || nativeSecretPath(path) {
		return none, false
	}
	description, _ := definition["description"].(string)
	column := resourcev2.ColumnHint{
		ID: nativeColumnID(path), Title: nativeClip(title, resourcev2.MaxColumnTitleBytes), Path: path,
		Cell: nativeColumnCell(definition["type"]), Priority: nativeColumnPriority(definition),
		Description: nativeColumnDescription(description),
	}
	// The SDK's rules are the rules: ask it, not a copy of them.
	valid := func() bool {
		return (&resourcev2.TypePresentation{Columns: []resourcev2.ColumnHint{column}}).Validate() == nil
	}
	if valid() {
		return column, true
	}
	column.Description = ""
	return column, valid()
}

func nativeColumnCell(kind any) resourcev2.CellKind {
	switch kind {
	case "date":
		return resourcev2.CellKindAge
	case "integer", "number":
		return resourcev2.CellKindNumber
	case "boolean":
		return resourcev2.CellKindBool
	}
	return resourcev2.CellKindText
}

// nativeColumnID names a column by its path, which no other column of the type has: the path as a JSON Pointer, or its hash when that is too long.
func nativeColumnID(path resourcev2.FieldPath) string {
	var pointer strings.Builder
	for _, segment := range path {
		pointer.WriteByte('/')
		pointer.WriteString(strings.ReplaceAll(strings.ReplaceAll(segment, "~", "~0"), "/", "~1"))
	}
	if pointer.Len() <= resourcev2.MaxColumnIDBytes {
		return pointer.String()
	}
	digest := sha256.Sum256([]byte(pointer.String()))
	return "#" + hex.EncodeToString(digest[:16])
}

func nativeClip(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	return safetext.Limit(text, limit-len(nativeEllipsis)) + nativeEllipsis
}

// nativeColumnDescription folds the white space of a description, which is often written over several lines, and cuts it at the SDK's bound. It reads and copies no more of a long
// one than it keeps.
func nativeColumnDescription(description string) string {
	var folded strings.Builder
	for word := range strings.FieldsSeq(description) {
		if folded.Len() != 0 {
			folded.WriteByte(' ')
		}
		folded.WriteString(word[:min(len(word), resourcev2.MaxColumnDescriptionBytes+1)])
		if folded.Len() > resourcev2.MaxColumnDescriptionBytes {
			break
		}
	}
	return nativeClip(folded.String(), resourcev2.MaxColumnDescriptionBytes)
}

// nativeWithheldPaths are the paths no column shows: what the Secret projection keeps from every read (data, stringData and the manifest `kubectl apply` keeps in an annotation),
// and binaryData. A definition does not say which of its types hold secrets, so they are withheld from all.
var nativeWithheldPaths = sync.OnceValue(func() []resourcev2.FieldPath {
	limited, _ := resourcers.ProjectionLimits(schema.GroupVersionResource{Version: "v1", Resource: "secrets"})
	paths := []resourcev2.FieldPath{{"binaryData"}}
	unescape := strings.NewReplacer("~1", "/", "~0", "~")
	for _, pointer := range limited {
		segments := strings.Split(strings.TrimPrefix(pointer, "/"), "/")
		for i := range segments {
			segments[i] = unescape.Replace(segments[i])
		}
		paths = append(paths, segments)
	}
	return paths
})

// nativeSecretPath reports a path whose value may be a secret: one at, under or holding a withheld path, or one with a member named as a credential (the SDK's rule for a label key).
func nativeSecretPath(path resourcev2.FieldPath) bool {
	for _, withheld := range nativeWithheldPaths() {
		n := min(len(path), len(withheld))
		if slices.Equal(path[:n], withheld[:n]) {
			return true
		}
	}
	var undeclared *resourcev2.HistoryPolicy
	return slices.ContainsFunc(path, func(segment string) bool { return undeclared.LabelDisposition(segment, "") != resourcev2.LabelRecord })
}

// nativeMemberPath reads a JSONPath that is a chain of member names, as the server's own parser reads them: ".name", and "['name']", where "\." is a dot of the name. Every
// other expression (a filter, a wildcard, an index, a slice, a union, a recursive descent, a function, a bracket whose text the server reads as more than one member) is refused.
func nativeMemberPath(expression string) (resourcev2.FieldPath, bool) {
	if len(expression) > nativeJSONPathBytes || !strings.HasPrefix(expression, ".") {
		return nil, false
	}
	path := make(resourcev2.FieldPath, 0, 4)
	for rest := expression; rest != ""; {
		var name string
		var ok bool
		if quoted, bracketed := strings.CutPrefix(rest, "['"); bracketed {
			inside, after, closed := strings.Cut(quoted, "']")
			var left string
			name, left, ok = nativeMemberName(inside)
			ok = ok && closed && left == ""
			rest = after
		} else if dotted, found := strings.CutPrefix(rest, "."); found {
			name, rest, ok = nativeMemberName(dotted)
		}
		if !ok || len(path) == resourcev2.MaxFieldPathSegments {
			return nil, false
		}
		path = append(path, name)
	}
	// The SDK's rules for a segment (its length, control characters, inherited member names, numbers).
	if (&resourcev2.TypePresentation{CreatedField: path}).Validate() != nil {
		return nil, false
	}
	return path, true
}

// nativeMemberName reads the member name at the front of text, which ends at the next "." or "[", and what follows it.
func nativeMemberName(text string) (name, rest string, ok bool) {
	var unescaped strings.Builder
	start, i := 0, 0
	for i < len(text) && text[i] != '.' && text[i] != '[' {
		switch c := text[i]; {
		case c == '\\':
			if i+1 == len(text) || text[i+1] != '.' {
				return "", "", false
			}
			unescaped.WriteString(text[start:i])
			unescaped.WriteByte('.')
			i += 2
			start = i
		case c <= ' ' || strings.IndexByte(`],$@{}()?*'"`, c) >= 0:
			return "", "", false
		default:
			i++
		}
	}
	name = text[start:i]
	if unescaped.Len() != 0 {
		unescaped.WriteString(name)
		name = unescaped.String()
	}
	return name, text[i:], name != ""
}
