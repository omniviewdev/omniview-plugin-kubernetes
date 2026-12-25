package manifests

import (
	"maps"
	"reflect"
	"slices"
	"strconv"
	"strings"
)

// How one of three states of a place differs from the others.
const (
	Changes = "changes" // the live object becomes another one here
	Drift   = "drift"   // live is not what was stored, and stays so
)

const (
	stored = iota
	live
	after
	sides
)

// ThreeField is one place of an object in three states: what was stored of it, what is live, and what will be. A side
// that has nothing there, or that is hidden, is nil.
type ThreeField struct {
	Path, Change        string
	Stored, Live, After *string
	Hidden              bool
}

// ThreeList is the first of the places that differ, and how many more there are.
type ThreeList struct {
	Fields []ThreeField
	More   int
	// Drifted says that at least one place that was stored is not so in the cluster.
	Drifted bool
	limit   int
	left    *int
}

// NewThreeList keeps the first limit fields, and takes each from left, which more than one list can share.
func NewThreeList(limit int, left *int) ThreeList { return ThreeList{limit: limit, left: left} }

func (l *ThreeList) add(f ThreeField) {
	if len(l.Fields) >= l.limit || *l.left <= 0 {
		l.More++
		return
	}
	*l.left--
	l.Fields = append(l.Fields, f)
}

func (l *ThreeList) List() []any {
	out := make([]any, len(l.Fields))
	for i, f := range l.Fields {
		fields := map[string]any{"path": f.Path, "change": f.Change, "hidden": f.Hidden}
		for name, text := range map[string]*string{"stored": f.Stored, "live": f.Live, "after": f.After} {
			if text != nil {
				fields[name] = *text
			}
		}
		out[i] = fields
	}
	return out
}

// CompareThree adds the places where the live object will change, and those where it is not what was stored. What only
// the cluster added, such as a default, is no difference. A nil side does not exist.
func (m Masker) CompareThree(out *ThreeList, object Object, was, is, will map[string]any) {
	values := [sides]any{missing{}, missing{}, missing{}}
	for i, side := range []map[string]any{was, is, will} {
		if side != nil {
			values[i] = side
		}
	}
	threeWalk{m, out}.compare("", ruleFor(object), values, 0)
}

type threeWalk struct {
	Masker
	out *ThreeList
}

func (w threeWalk) compare(path string, r *rule, v [sides]any, depth int) {
	changes := !reflect.DeepEqual(v[live], v[after])
	drifted := !Holds(v[live], v[stored])
	if !changes && !drifted {
		return
	}
	if depth < maxDepth && r != nil {
		if groups, ok := all(v, asMap); ok && (r.fields != nil || r.free) && len(groups[stored])+len(groups[live])+len(groups[after]) != 0 {
			names := unionNames(groups[stored], groups[live])
			for name := range groups[after] {
				if !slices.Contains(names, name) {
					names = append(names, name)
				}
			}
			slices.Sort(names)
			goes := v[stored] != any(missing{}) && v[after] == any(missing{})
			for _, name := range hiddenLast(names, r.names) {
				label := name
				if !r.names(name) {
					label = hiddenName
				}
				next := [sides]any{member(groups[stored], name), member(groups[live], name), member(groups[after], name)}
				if goes && next[stored] == any(missing{}) {
					continue // A default of the cluster goes with the part that it was made for.
				}
				w.compare(join(path, label), r.field(name), next, depth+1)
			}
			return
		}
		if lists, ok := all(v, asList); ok && r.items != nil && r.items.show == nil && slices.ContainsFunc(slices.Concat(lists[:]...), isObject) {
			w.compareItems(path, r, lists, depth)
			return
		}
	}
	w.out.Drifted = w.out.Drifted || drifted
	w.leaf(path, r, v, changes)
}

func all[T any](v [sides]any, as func(any) (T, bool)) (out [sides]T, ok bool) {
	for i := range v {
		if out[i], ok = as(v[i]); !ok {
			return out, false
		}
	}
	return out, true
}

func (w threeWalk) leaf(path string, r *rule, v [sides]any, changes bool) {
	f := ThreeField{Path: path, Change: Drift}
	if changes {
		f.Change = Changes
	}
	for i, to := range []**string{&f.Stored, &f.Live, &f.After} {
		if v[i] == any(missing{}) {
			continue
		}
		text, ok := w.show(r, v[i])
		if !ok {
			f.Stored, f.Live, f.After, f.Hidden = nil, nil, nil, true
			break
		}
		*to = &text
	}
	w.out.add(f)
}

func (w threeWalk) compareItems(path string, r *rule, lists [sides][]any, depth int) {
	keys := []string{"name"}
	if len(r.keys) != 0 {
		keys = r.keys
	}
	if slices.Contains(keys, protocolKey) {
		for i := range lists {
			lists[i] = withProtocol(lists[i])
		}
	}
	var byKey [sides]map[string]any
	for i, items := range lists {
		var ok bool
		if byKey[i], ok = keyed(items, keys); !ok {
			for n := range max(len(lists[stored]), len(lists[live]), len(lists[after])) {
				w.compare(path+"["+strconv.Itoa(n)+"]", r.item(), [sides]any{itemAt(lists[stored], n), itemAt(lists[live], n), itemAt(lists[after], n)}, depth+1)
			}
			return
		}
	}
	found := len(w.out.Fields) + w.out.More
	told := func(key string) bool {
		return w.identifies(r.items, keys, byKey[stored][key], byKey[live][key], byKey[after][key])
	}
	for _, key := range hiddenLast(unionOrder(slices.Concat(lists[stored], lists[live]), lists[after], keys), told) {
		label := hiddenName
		if told(key) {
			label = strings.TrimSuffix(key, "/")
		}
		w.compare(path+"["+label+"]", r.item(), [sides]any{member(byKey[stored], key), member(byKey[live], key), member(byKey[after], key)}, depth+1)
	}
	if len(w.out.Fields)+w.out.More == found && !reflect.DeepEqual(lists[live], lists[after]) {
		w.out.add(ThreeField{Path: path, Change: changedOrder})
	}
}

// A port of a manifest can leave out its protocol, which is a part of what identifies it, and a live one never does.
const protocolKey = "protocol"

func withProtocol(ports []any) []any {
	out := slices.Clone(ports)
	for i, port := range out {
		if fields, ok := port.(map[string]any); ok && fields[protocolKey] == nil {
			fields = maps.Clone(fields)
			fields[protocolKey] = "TCP"
			out[i] = fields
		}
	}
	return out
}

func (w threeWalk) identifies(r *rule, keys []string, items ...any) bool {
	return manifestWalk{Masker: w.Masker}.identifies(r, keys, items...)
}

// Holds says that a live value says everything that was asked for. It can say more: a cluster adds defaults.
func Holds(is, asked any) bool {
	if asked == any(missing{}) || asked == nil {
		return true
	}
	switch want := asked.(type) {
	case map[string]any:
		have, ok := is.(map[string]any)
		if !ok {
			return len(want) == 0 && (is == nil || is == any(missing{}))
		}
		for name, value := range want {
			if !Holds(member(have, name), value) {
				return false
			}
		}
		return true
	case []any:
		have, ok := is.([]any)
		if !ok {
			return len(want) == 0 && (is == nil || is == any(missing{}))
		}
		return slices.EqualFunc(have, want, Holds)
	}
	return reflect.DeepEqual(is, asked)
}
