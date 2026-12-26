package manifests

import (
	"encoding/json"
	"reflect"
	"slices"
	"strconv"
	"strings"
)

const (
	maxDepth = 64

	changedOrder = "order"
	hiddenName   = "*"
)

// How a place or an object differs.
const (
	Added   = "added"
	Removed = "removed"
	Differs = "differs"
)

// Field is one place that differs. From and To are empty for one that is hidden.
type Field struct {
	Path, Change, From, To string
	Hidden                 bool
}

// FieldList is the first of the fields that differ, and how many more there are.
type FieldList struct {
	Fields []Field
	More   int
	limit  int
	left   *int
}

// NewFieldList keeps the first limit fields, and takes each from left, which more than one list can share.
func NewFieldList(limit int, left *int) FieldList { return FieldList{limit: limit, left: left} }

func (l *FieldList) add(f Field) {
	if len(l.Fields) >= l.limit || *l.left <= 0 {
		l.More++
		return
	}
	*l.left--
	l.Fields = append(l.Fields, f)
}

func (l *FieldList) List() []any {
	out := make([]any, len(l.Fields))
	for i, f := range l.Fields {
		fields := map[string]any{"path": f.Path, "change": f.Change, "hidden": f.Hidden}
		if !f.Hidden && f.Change != changedOrder {
			if f.Change != Added {
				fields["from"] = f.From
			}
			if f.Change != Removed {
				fields["to"] = f.To
			}
		}
		out[i] = fields
	}
	return out
}

// missing marks a side that has nothing at a place. It is not the same as null.
type missing struct{}

func documentAt(documents []Entry, i int) any {
	if i < len(documents) {
		return documents[i].Fields
	}
	return missing{}
}

func change(before, after any) string {
	if before == (missing{}) {
		return Added
	}
	if after == (missing{}) {
		return Removed
	}
	return Differs
}

// saidAt is what is shown of a document. It differs from documentAt only where another text stands in for the comparison.
func saidAt(documents []Entry, i int) any {
	if i < len(documents) && documents[i].Said != nil {
		return documents[i].Said
	}
	return documentAt(documents, i)
}

type manifestWalk struct {
	Masker
	out *FieldList
	// own gets the places that are equal for the comparison, and where the first version says something else. It can be missing.
	own *FieldList
}

func join(path, name string) string {
	if path == "" {
		return name
	}
	if strings.ContainsAny(name, "./") {
		return path + "[" + name + "]"
	}
	return path + "." + name
}

// compare goes through two versions. said is what is shown of the first one: before only answers whether both are equal.
func (w manifestWalk) compare(path string, r *rule, before, said, after any, depth int) {
	if reflect.DeepEqual(before, after) {
		if w.own != nil {
			w.stand(path, said, after)
		}
		return
	}
	if depth < maxDepth && r != nil {
		a, isMap := asMap(before)
		b, alsoMap := asMap(after)
		if isMap && alsoMap && len(a)+len(b) != 0 && (r.fields != nil || r.free) {
			told, _ := asMap(said)
			r = w.inside(r, a, b, told)
			for _, name := range hiddenLast(unionNames(a, b), r.names) {
				label := name
				if !r.names(name) {
					label = hiddenName
				}
				w.compare(join(path, label), w.field(r, name), member(a, name), member(told, name), member(b, name), depth+1)
			}
			return
		}
		c, isList := asList(before)
		d, alsoList := asList(after)
		if isList && alsoList && r.hasGroups() && (slices.ContainsFunc(c, isObject) || slices.ContainsFunc(d, isObject)) {
			told, _ := asList(said)
			w.compareItems(path, r, c, told, d, depth)
			return
		}
	}
	w.leaf(path, r, said, after)
}

// stand adds the places of a part that is equal for the comparison, where the first version says something else. Whoever compares let
// only texts there stand for others that anybody may read, at fields that Kubernetes names. So they are told, whatever the rules
// hide elsewhere.
func (w manifestWalk) stand(path string, said, after any) {
	switch b := after.(type) {
	case string:
		if a, ok := said.(string); ok && a != b {
			f := Field{Path: path, Change: Differs, From: a, To: b}
			if w.Closed {
				f = Field{Path: path, Change: Differs, Hidden: true}
			}
			w.own.add(f)
		}
	case map[string]any:
		a, _ := said.(map[string]any)
		for _, name := range SortedNames(b) {
			w.stand(join(path, name), a[name], b[name])
		}
	case []any:
		a, _ := said.([]any)
		for i, item := range b {
			label := strconv.Itoa(i)
			if fields, _ := item.(map[string]any); fields != nil {
				if name, _ := fields["name"].(string); name != "" {
					label = name
				}
			}
			w.stand(path+"["+label+"]", itemAt(a, i), item)
		}
	}
}

func (w manifestWalk) leaf(path string, r *rule, before, after any) {
	f := Field{Path: path, Change: change(before, after)}
	shown := true
	if before != any(missing{}) {
		f.From, shown = w.show(r, before)
	}
	if after != any(missing{}) && shown {
		f.To, shown = w.show(r, after)
	}
	if !shown {
		f.From, f.To, f.Hidden = "", "", true
	}
	w.out.add(f)
}

// compareItems joins the items of two lists by what identifies them, or by their place when something does not.
func (w manifestWalk) compareItems(path string, r *rule, before, said, after []any, depth int) {
	keys := []string{"name"}
	if r != nil && len(r.keys) != 0 {
		keys = r.keys
	}
	a, aKeyed := keyed(before, keys)
	b, bKeyed := keyed(after, keys)
	if !aKeyed || !bKeyed {
		for i := range max(len(before), len(after)) {
			w.compare(path+"["+strconv.Itoa(i)+"]", r.item(), itemAt(before, i), itemAt(said, i), itemAt(after, i), depth+1)
		}
		return
	}
	shown := make(map[string]any, len(said))
	for i, item := range before {
		key, _ := identityOf(item, keys)
		shown[key] = itemAt(said, i)
	}
	found := len(w.out.Fields) + w.out.More
	told := func(key string) bool { return w.identifies(r.items, keys, a[key], b[key]) }
	for _, key := range hiddenLast(unionOrder(before, after, keys), told) {
		label := hiddenName
		if told(key) {
			label = strings.TrimSuffix(key, "/")
		}
		w.compare(path+"["+label+"]", r.item(), member(a, key), member(shown, key), member(b, key), depth+1)
	}
	if len(w.out.Fields)+w.out.More == found {
		w.out.add(Field{Path: path, Change: changedOrder})
	}
}

// identifies says that the texts which identify an item are told in the item itself.
func (w manifestWalk) identifies(r *rule, keys []string, items ...any) bool {
	for _, item := range items {
		fields, _ := item.(map[string]any)
		for _, key := range keys {
			if value, ok := fields[key]; ok {
				if _, ok := w.show(w.field(r, key), value); !ok {
					return false
				}
			}
		}
	}
	return true
}

func identityOf(item any, keys []string) (string, bool) {
	fields, ok := item.(map[string]any)
	if !ok {
		return "", false
	}
	var texts []string
	for i, key := range keys {
		switch v := fields[key].(type) {
		case string:
			texts = append(texts, v)
		case json.Number:
			texts = append(texts, v.String())
		default:
			// Only the first key must be there: the protocol of a port has a default.
			if i == 0 {
				return "", false
			}
			texts = append(texts, "")
		}
	}
	return strings.Join(texts, "/"), true
}

func keyed(items []any, keys []string) (map[string]any, bool) {
	out := make(map[string]any, len(items))
	for _, item := range items {
		key, ok := identityOf(item, keys)
		if _, twice := out[key]; !ok || twice {
			return nil, false
		}
		out[key] = item
	}
	return out, true
}

func unionOrder(before, after []any, keys []string) []string {
	var out []string
	seen := make(map[string]bool)
	for _, item := range slices.Concat(after, before) {
		if key, _ := identityOf(item, keys); !seen[key] {
			seen[key] = true
			out = append(out, key)
		}
	}
	return out
}

func isObject(value any) bool { _, ok := value.(map[string]any); return ok }

func asMap(value any) (map[string]any, bool) {
	if value == any(missing{}) {
		return nil, true
	}
	fields, ok := value.(map[string]any)
	return fields, ok
}

func asList(value any) ([]any, bool) {
	if value == any(missing{}) {
		return nil, true
	}
	items, ok := value.([]any)
	return items, ok
}

func member(fields map[string]any, name string) any {
	if value, ok := fields[name]; ok {
		return value
	}
	return missing{}
}

func itemAt(items []any, i int) any {
	if i < len(items) {
		return items[i]
	}
	return missing{}
}

// hiddenLast moves names that are not told to the end: between two others a place would say how one sorts.
func hiddenLast(names []string, told func(string) bool) []string {
	slices.SortStableFunc(names, func(a, b string) int {
		switch x, y := told(a), told(b); {
		case x == y:
			return 0
		case x:
			return -1
		}
		return 1
	})
	return names
}

func unionNames(a, b map[string]any) []string {
	names := SortedNames(a)
	for name := range b {
		if _, ok := a[name]; !ok {
			names = append(names, name)
		}
	}
	slices.Sort(names)
	return names
}

// CompareNames walks two groups of settings that have no type, so no value is told: only which ones changed. told
// answers whether the name of a member is told, at its depth. A list is one value.
func CompareNames(out *FieldList, told func(name string, depth int) bool, before, after map[string]any) {
	compareNames(out, told, "", 0, any(before), any(after))
}

func compareNames(out *FieldList, told func(string, int) bool, path string, depth int, before, after any) {
	if reflect.DeepEqual(before, after) {
		return
	}
	a, isMap := asMap(before)
	b, alsoMap := asMap(after)
	if !isMap || !alsoMap || len(a)+len(b) == 0 || depth == maxDepth {
		out.add(Field{Path: path, Change: change(before, after), Hidden: true})
		return
	}
	tells := func(name string) bool { return told(name, depth) }
	for _, name := range hiddenLast(unionNames(a, b), tells) {
		if tells(name) {
			compareNames(out, told, join(path, name), depth+1, member(a, name), member(b, name))
		} else if x, y := member(a, name), member(b, name); !reflect.DeepEqual(x, y) {
			out.add(Field{Path: join(path, hiddenName), Change: change(x, y), Hidden: true})
		}
	}
}

// Compare adds the places where two versions of one object differ. An object can be there more than once.
func (m Masker) Compare(out *FieldList, object Object, before, after []Entry) {
	m.CompareSaid(out, nil, object, before, after)
}

// CompareSaid is Compare, and adds to own the places where what the first version says only stands for what the second one does.
func (m Masker) CompareSaid(out, own *FieldList, object Object, before, after []Entry) {
	walk := manifestWalk{m, out, own}
	for i := range max(len(before), len(after)) {
		walk.compare("", ruleFor(object), documentAt(before, i), saidAt(before, i), documentAt(after, i), 0)
	}
}

// Same says that two versions of one object say the same. Text can differ in a comment or in the order of
// fields, which is no change of the object.
func Same(before, after []Entry) bool {
	return slices.EqualFunc(before, after, func(a, b Entry) bool { return a.Body == b.Body }) ||
		slices.EqualFunc(before, after, func(a, b Entry) bool { return reflect.DeepEqual(a.Fields, b.Fields) })
}
