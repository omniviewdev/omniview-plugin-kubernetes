package resource

import (
	"cmp"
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
// is copied: the versions and columns that are looked at, the columns and bytes that are kept, the length of the path that is parsed, and what a connection keeps of all definitions.
//
// A column's path is the server's JSONPath, and no JSONPath engine reads it here: only a chain of member names is taken (nativeMemberPath), which is what a resourcev2.FieldPath can
// say. A column with any other expression is left out; it is never evaluated and never approximated. A column is also left out unless the version's schema says it reads a scalar that
// is not marked sensitive (native_definition_schema.go).

const (
	nativeDefinitionVersions  = 64      // entries of a definition's versions that are looked at, served or not
	nativeRetainedVersions    = 8       // served versions of one definition that are kept: the storage version first, then by name
	nativeRetainedDefinitions = 4096    // definitions a connection keeps, the first by name
	nativeRetainedHintBytes   = 8 << 20 // bytes of the names and hints a connection keeps
	nativeColumnsScanned      = 256     // columns of one version that are looked at
	nativeColumnBytesPerType  = 4 << 10 // IDs, titles, descriptions and path names of one type's columns
	nativeVersionNameBytes    = 63      // a version's name is a DNS label
	nativeJSONPathBytes       = 1 << 10
	nativeEllipsis            = "…"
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

type nativeHeldDefinition struct {
	versions map[string]*nativeDefinitionHints
	bytes    int
}

// nativeCRDHints holds what a connection's definition watch read, by definition name (the plural and group of the resource) and served version. It keeps the definitions that are first
// by name and fit its bounds, whatever order they came in: cut is the first name that did not fit, and neither it nor a later one is taken until the watch reads everything again.
// The zero value is empty and ready.
type nativeCRDHints struct {
	mu          sync.RWMutex
	definitions map[string]nativeHeldDefinition
	names       []string // the keys of definitions, sorted
	held        int
	cut         string
	// read is set by the first completed snapshot, unpublished while what that snapshot held waits for a catalog to be built with
	// it, and tried once a read of one has begun. retries counts the reads of one that failed.
	read, unpublished, tried bool
	retries                  int
}

// nativePublicationRetries is how often a failed publication of the first definitions is tried again soon.
const nativePublicationRetries = 3

// awaitsPublication says whether the first definitions the watch read are held and no catalog has been built with them yet.
func (h *nativeCRDHints) awaitsPublication() bool {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return h.unpublished
}

// urgent says whether those definitions have had no attempt: the first one does not wait for the throttle.
func (h *nativeCRDHints) urgent() bool {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return h.unpublished && !h.tried
}

// attempting says that a catalog is about to be read, and whether it is read with first definitions that are still owed.
func (h *nativeCRDHints) attempting() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.tried = h.tried || h.unpublished
	return h.unpublished
}

// retrying counts a publication that failed and says whether it is due another quick try. After the last one a catalog is read
// at the slow cadence, or for a change, as any other.
func (h *nativeCRDHints) retrying() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.unpublished {
		return false
	}
	h.retries++
	return h.retries <= nativePublicationRetries
}

// published says that a catalog was read with the first definitions.
func (h *nativeCRDHints) published() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.unpublished = false
}

// observe takes one definition of the watch.
func (h *nativeCRDHints) observe(event watch.EventType, object runtime.Object) {
	definition, ok := object.(*unstructured.Unstructured)
	if !ok || definition.GetName() == "" {
		return
	}
	name := definition.GetName()
	var held nativeHeldDefinition
	if event != watch.Deleted {
		held = nativeDefinitionVersionHints(name, definition.Object)
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	h.removeLocked(name)
	if len(held.versions) == 0 || (h.cut != "" && name >= h.cut) {
		return
	}
	if h.definitions == nil {
		h.definitions = make(map[string]nativeHeldDefinition)
	}
	at, _ := slices.BinarySearch(h.names, name)
	h.names = slices.Insert(h.names, at, name)
	h.definitions[name] = held
	h.held += held.bytes
	for len(h.names) > nativeRetainedDefinitions || h.held > nativeRetainedHintBytes {
		h.cut = h.names[len(h.names)-1]
		h.removeLocked(h.cut)
	}
}

func (h *nativeCRDHints) removeLocked(name string) {
	old, ok := h.definitions[name]
	if !ok {
		return
	}
	at, _ := slices.BinarySearch(h.names, name)
	h.names = slices.Delete(h.names, at, at+1)
	delete(h.definitions, name)
	h.held -= old.bytes
}

// replace takes what a completed snapshot read in place of everything held.
func (h *nativeCRDHints) replace(snapshot *nativeCRDHints) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.definitions, h.names, h.held, h.cut = snapshot.definitions, snapshot.names, snapshot.held, snapshot.cut
	if !h.read {
		h.read, h.unpublished = true, len(h.names) != 0
	}
}

// clear forgets everything, and says whether there was anything to forget.
func (h *nativeCRDHints) clear() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	held := len(h.definitions) != 0
	h.definitions, h.names, h.held, h.cut = nil, nil, 0, ""
	// What was taken back is owed to nobody.
	h.unpublished = false
	return held
}

func (h *nativeCRDHints) of(gvr schema.GroupVersionResource) *nativeDefinitionHints {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return h.definitions[gvr.Resource+"."+gvr.Group].versions[gvr.Version]
}

func (h *nativeCRDHints) bytes() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return h.held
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

func nestedName(object map[string]any, path ...string) string {
	name, _, _ := unstructured.NestedString(object, path...)
	return name
}

// nativeDefinitionVersionHints is the hints of a definition's served versions, and the bytes they and their names take.
func nativeDefinitionVersionHints(definitionName string, definition map[string]any) nativeHeldDefinition {
	listed, _, _ := unstructured.NestedFieldNoCopy(definition, "spec", "versions")
	entries, _ := listed.([]any)
	type servedVersion struct {
		name    string
		storage bool
		entry   map[string]any
	}
	var served []servedVersion
	for _, entry := range entries[:min(len(entries), nativeDefinitionVersions)] {
		version, _ := entry.(map[string]any)
		name, _ := version["name"].(string)
		if on, _ := version["served"].(bool); !on || name == "" || len(name) > nativeVersionNameBytes {
			continue
		}
		storage, _ := version["storage"].(bool)
		served = append(served, servedVersion{name: name, storage: storage, entry: version})
	}
	slices.SortFunc(served, func(a, b servedVersion) int {
		if a.storage != b.storage {
			if a.storage {
				return -1
			}
			return 1
		}
		return cmp.Compare(a.name, b.name)
	})
	held := nativeHeldDefinition{bytes: len(definitionName)}
	dropped := 0
	for _, version := range served {
		if len(held.versions) == nativeRetainedVersions {
			break
		}
		root, _, _ := unstructured.NestedFieldNoCopy(version.entry, "schema", "openAPIV3Schema")
		described, _ := root.(map[string]any)
		if group, kind := nestedName(definition, "spec", "group"), nestedName(definition, "spec", "names", "kind"); nodeClassKind(group, kind) {
			// What is covered in the schema is no column and no fact. The definition is the informer's, so the mark goes on a copy.
			described = runtime.DeepCopyJSON(described)
			nodeClassCover{}.object(described)
		}
		columns, _ := version.entry["additionalPrinterColumns"].([]any)
		hints := &nativeDefinitionHints{}
		var left int
		hints.Columns, left = nativePrinterColumns(columns, described)
		dropped += left
		hints.Phase, hints.Conditions = newNativeSchema(described).status()
		if len(hints.Columns) == 0 && !hints.Phase && hints.Conditions == nil {
			continue
		}
		if held.versions == nil {
			held.versions = make(map[string]*nativeDefinitionHints)
		}
		held.versions[version.name] = hints
		held.bytes += len(version.name) + nativeHintBytes(hints)
	}
	if dropped != 0 {
		// A count only: the names and expressions are the cluster's.
		providerLog(nil).Debugw("printer columns left out", "count", dropped)
	}
	return held
}

func nativeHintBytes(hints *nativeDefinitionHints) int {
	bytes := 0
	for i := range hints.Columns {
		bytes += nativeColumnBytes(&hints.Columns[i])
	}
	if c := hints.Conditions; c != nil {
		bytes += len(c.Type) + len(c.Status) + len(c.Reason) + len(c.Message) + len(c.Time)
	}
	return bytes
}

func nativeColumnBytes(column *resourcev2.ColumnHint) int {
	bytes := len(column.ID) + len(column.Title) + len(column.Description)
	for _, segment := range column.Path {
		bytes += len(segment)
	}
	return bytes
}

// nativePrinterColumns is the column hints of a version's printer columns, read against the version's schema, and how many columns are not among them. The columns that are always
// shown (priority 0) come first, and each of the two sets keeps the definition's order.
func nativePrinterColumns(listed []any, root map[string]any) ([]resourcev2.ColumnHint, int) {
	scanned := listed[:min(len(listed), nativeColumnsScanned)]
	described := newNativeSchema(root)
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
			if !ok || slices.ContainsFunc(kept, func(other resourcev2.ColumnHint) bool { return other.ID == column.ID }) || !described.scalar(column.Path) {
				continue
			}
			bytes := nativeColumnBytes(&column)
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
// name that says its value may be a secret. A description the SDK refuses is left out on its own.
func nativePrinterColumn(definition map[string]any) (resourcev2.ColumnHint, bool) {
	var none resourcev2.ColumnHint
	title, _ := definition["name"].(string)
	expression, _ := definition["jsonPath"].(string)
	// A secret's text and encoded bytes are no column of a list.
	switch definition["format"] {
	case "password", "binary", "byte":
		return none, false
	}
	if strings.TrimSpace(title) == "" {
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

// nativeWithheldNames are the names no column's path holds, at any depth: the members the Secret projection keeps from every read (data, stringData and the annotation that holds
// the manifest `kubectl apply` keeps), and binaryData. A definition does not say which of its members hold secrets, so the names are withheld wherever they stand.
var nativeWithheldNames = sync.OnceValue(func() []string {
	limited, _ := resourcers.ProjectionLimits(schema.GroupVersionResource{Version: "v1", Resource: "secrets"})
	names := []string{"binaryData"}
	unescape := strings.NewReplacer("~1", "/", "~0", "~")
	for _, pointer := range limited {
		names = append(names, unescape.Replace(pointer[strings.LastIndexByte(pointer, '/')+1:]))
	}
	return names
})

// nativeSecretPath reports a path with a member named as one that holds secrets: a withheld name, or a credential (the SDK's rule for a label key).
func nativeSecretPath(path resourcev2.FieldPath) bool {
	var undeclared *resourcev2.HistoryPolicy
	return slices.ContainsFunc(path, func(segment string) bool {
		return undeclared.LabelDisposition(segment, "") != resourcev2.LabelRecord ||
			slices.ContainsFunc(nativeWithheldNames(), func(name string) bool { return strings.EqualFold(name, segment) })
	})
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
