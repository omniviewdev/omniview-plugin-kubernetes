package manifests

import (
	"cmp"
	"encoding/json"
	"reflect"
	"slices"
	"strconv"
	"strings"
)

// What a live object has more than its files say.
const (
	// OnlyLive is a field, a named item or a key that the files do not have.
	OnlyLive = "onlyLive"
	// Goes is one that the files had before, so that an apply takes it away.
	Goes = "goes"
	// Kept is one that an apply leaves: another tool applied it, which By names, or it came from the stringData of a Secret.
	Kept = "kept"
	// HasMore is a place of which only that is told: something in it is not in the files.
	HasMore = "more"
)

// CompareMore adds what only the live object has, with who wrote it last. The defaults of the API server and what its controllers
// write are none, as far as they are known here (server.go). Those of a kind that is not of Kubernetes come from defaults, its schema.
//
// applied is what was applied last, as kubectl keeps it with the object, or nil. It says what goes. So do the owners of
// a field, when kubectl applied it and nobody else owns it: the server keeps a field for as long as it has an owner. Without either nobody knows.
func (m Masker) CompareMore(out *ThreeList, object Object, stated, is, applied map[string]any, writers []Writer, defaults Defaults) {
	w := m.walkOf(out, object, stated, is, defaults)
	if applied != nil {
		w.applied = applied
	}
	w.traced = applied != nil || slices.ContainsFunc(writers, func(by Writer) bool { return by.Applies != "" })
	w.maps("", ruleFor(object), stated, is, authors(writers), 0)
}

func (m Masker) walkOf(out *ThreeList, object Object, stated, is map[string]any, defaults Defaults) moreWalk {
	w := moreWalk{threeWalk: threeWalk{Masker: m, out: out}, builtin: object.builtin(), applied: missing{}, object: object, files: stated, live: is}
	if w.fills = serverFills[object.group()+"/"+object.Kind]; w.fills == nil && !object.ofKubernetes() {
		w.defaults = defaults
	}
	return w
}

// WithoutDefaults is a live object without the places that CompareMore passes over because the server fills them, and how many those are.
func WithoutDefaults(object Object, stated, is map[string]any, defaults Defaults) (map[string]any, int) {
	left, drops := 0, []func(){}
	is = copied(is).(map[string]any)
	w := Masker{}.walkOf(&ThreeList{left: &left}, object, stated, is, defaults)
	w.drops = &drops
	w.maps("", ruleFor(object), stated, is, nil, 0)
	for _, drop := range drops { // Not before: a default can be known by another one.
		drop()
	}
	return is, len(drops)
}

func copied(value any) any {
	switch v := value.(type) {
	case map[string]any:
		out := make(map[string]any, len(v))
		for name, inner := range v {
			out[name] = copied(inner)
		}
		return out
	case []any:
		out := make([]any, len(v))
		for i, inner := range v {
			out[i] = copied(inner)
		}
		return out
	}
	return value
}

type moreWalk struct {
	threeWalk
	builtin bool
	object  Object
	// files and live are the whole objects, and above is the group that has the one of the walk.
	files, live, above map[string]any
	fills              places
	defaults           Defaults
	// applied is what was applied at this place, and traced says that somebody kept that for the object.
	applied any
	traced  bool
	// anchor is the last place that may be told, when the walk is below one.
	anchor string
	// words are the names on the way from the top, without those of items.
	words []string
	// place is the same with [] for each item.
	place []string
	// drops take the places out that are passed over, and set puts another list in the place of the one of the walk. Only WithoutDefaults has them.
	drops *[]func()
	set   func([]any)
}

func (w moreWalk) into(name string) moreWalk {
	w.words, w.place = append(slices.Clone(w.words), name), append(slices.Clone(w.place), name)
	group, _ := w.applied.(map[string]any)
	w.applied = member(group, name)
	return w
}

func (w moreWalk) maps(path string, r *rule, stated, is map[string]any, by []authored, depth int) {
	r = w.inside(r, stated, is)
	for _, name := range SortedNames(is) {
		next, below, at := w.into(name), w.field(r, name), join(path, name)
		if next.anchor == "" && (r == nil || !r.names(name)) && (!w.builtin || !Tellable(name)) {
			if next.anchor = path; r != nil && r.free {
				next.anchor = join(path, hiddenName)
			}
			if path == "" {
				next.anchor = at // A field of a whole object is told by its name.
			}
		}
		if next.drops != nil {
			next.set = func(items []any) {
				if is[name] = items; len(items) == 0 {
					delete(is, name)
				}
			}
		}
		value, known := stated[name]
		if !known || value == nil {
			if fills := next.written(is[name], is) || nothing(is[name]); !fills {
				next.add(at, below, is[name], w.member(by, name), depth+1)
			} else if w.drops != nil {
				*w.drops = append(*w.drops, func() { delete(is, name) })
			}
			continue
		}
		next.above = is
		next.compare(at, below, value, is[name], w.member(by, name), depth+1)
	}
}

func (w moreWalk) compare(path string, r *rule, stated, is any, by []authored, depth int) {
	if depth >= maxDepth || reflect.DeepEqual(stated, is) {
		return
	}
	switch live := is.(type) {
	case map[string]any:
		if asked, ok := stated.(map[string]any); ok {
			w.maps(path, r, asked, live, by, depth)
		}
	case []any:
		if asked, ok := stated.([]any); ok {
			w.items(path, r, asked, live, by, depth)
		}
	}
}

func (w moreWalk) items(path string, r *rule, stated, is []any, by []authored, depth int) {
	var files []any
	token := w.token
	w.place = append(slices.Clone(w.place), "[]")
	keys := []string{"name"}
	if r != nil && len(r.keys) != 0 {
		keys = r.keys
	}
	if slices.Contains(keys, protocolKey) {
		files = stated
		stated, is = withProtocol(stated), withProtocol(is)
	}
	asked, ok := keyed(stated, keys)
	have, also := keyed(is, keys)
	if !ok || !also {
		// Such a list goes by its places. That it is longer is a difference, and said as one.
		for n := range min(len(stated), len(is)) {
			w.compare(path+"["+strconv.Itoa(n)+"]", r.item(), stated[n], is[n], w.item(by, is[n]), depth+1)
		}
		return
	}
	applied, _ := w.applied.([]any)
	if slices.Contains(keys, protocolKey) {
		applied = withProtocol(applied)
	}
	before, _ := keyed(applied, keys)
	for i := range files {
		file, _ := files[i].(map[string]any)
		key, _ := identityOf(stated[i], keys)
		if port, ok := have[key].(map[string]any); ok && w.drops != nil && file[protocolKey] == nil {
			*w.drops = append(*w.drops, func() { delete(port, protocolKey) })
		}
	}
	if set := w.set; w.drops != nil && slices.ContainsFunc(is, token) {
		*w.drops = append(*w.drops, func() { set(slices.DeleteFunc(slices.Clone(is), token)) })
	}
	for _, key := range orderOf(is, keys) {
		w.applied = member(before, key)
		label, item := strings.TrimSuffix(key, "/"), have[key]
		if told := r.item() != nil && w.identifies(r.item(), keys, item); !told && (!Tellable(label) || r.item() != nil && r.item().rest != nil && !w.object.ofKubernetes()) {
			label = hiddenName
		}
		at := path + "[" + label + "]"
		if asked[key] != nil {
			w.compare(at, r.item(), asked[key], item, w.item(by, item), depth+1)
		} else if !token(item) {
			w.add(at, r.item(), item, w.item(by, item), depth+1)
		}
	}
}

// add tells one place. Of a group whose names somebody chose, such as labels, each name is one, and of a list each named item.
func (w moreWalk) add(path string, r *rule, value any, by []authored, depth int) {
	if nothing(value) {
		return
	}
	switch v := value.(type) {
	case map[string]any:
		if r != nil && r.free || slices.Contains([]string{"labels", "annotations", "matchLabels", "nodeSelector"}, w.words[len(w.words)-1]) {
			w.maps(path, r, nil, v, by, depth)
			return
		}
	case []any:
		keys := []string{"name"}
		if r != nil && len(r.keys) != 0 {
			keys = r.keys
		}
		if _, ok := keyed(v, keys); ok {
			w.items(path, r, nil, v, by, depth)
			return
		}
	}
	last, change := lastOf(by), ""
	switch {
	case w.applied == any(stays{}):
		change, last.Name = Kept, ""
	case w.applied != any(missing{}) || len(by) == 1 && by[0].by.Applies == kubectl:
		change = Goes
	case len(by) == 1 && by[0].by.Applies != "":
		change, last.Name = Kept, by[0].by.Applies
	}
	if w.anchor != "" {
		if !w.out.told[w.anchor] {
			f := ThreeField{Path: w.anchor, Change: HasMore, Hidden: true, By: last.Name, At: last.At, Unsure: !w.traced}
			if change != "" {
				f.Change = change
			}
			w.out.add(f)
		}
		return
	}
	f := w.told(path, r, [sides]any{missing{}, value, missing{}}, false, last)
	f.Unsure = !w.traced
	f.Change = cmp.Or(change, OnlyLive)
	w.out.add(f)
}

// stays stands for a key that kubectl applied as stringData. The server does not keep that, so that kubectl takes nothing away.
type stays struct{}

// LastApplied is what kubectl keeps in an annotation of what it applied. It holds the values of a Secret, and is only good for CompareMore.
func LastApplied(object map[string]any) map[string]any {
	text := plainText(valueAt(object, "metadata", "annotations", "kubectl.kubernetes.io/last-applied-configuration"))
	decoder := json.NewDecoder(strings.NewReader(text))
	decoder.UseNumber()
	var fields map[string]any
	if text == "" || decoder.Decode(&fields) != nil || fields == nil {
		return nil
	}
	texts, _ := fields["stringData"].(map[string]any)
	before, _ := fields["data"].(map[string]any)
	fields = Normal(fields)
	if data, ok := fields["data"].(map[string]any); ok && plainText(fields["kind"]) == "Secret" {
		for name := range texts {
			if before[name] == nil {
				data[name] = stays{}
			}
		}
	}
	return fields
}

// nothing is a value that an API server also writes for a field that nobody set.
func nothing(value any) bool {
	switch v := value.(type) {
	case nil:
		return true
	case string:
		return v == ""
	case map[string]any:
		for _, inner := range v {
			if !nothing(inner) {
				return false
			}
		}
		return true
	case []any:
		return len(v) == 0
	}
	return false
}

func plainText(value any) string {
	switch v := value.(type) {
	case string:
		return v
	case json.Number:
		return v.String()
	case bool:
		return strconv.FormatBool(v)
	}
	return ""
}
