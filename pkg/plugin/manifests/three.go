package manifests

import (
	"cmp"
	"encoding/json"
	"maps"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"time"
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
	// By is the program that wrote the live value last, as the cluster keeps it, and At when it last wrote to the object.
	By string
	At time.Time
	// Root is the whole item of a list that was added, or the place itself.
	Root string
	// Lacks says that nothing is live there.
	Lacks bool
	// Unsure says of a field that only the cluster has: nobody can say whether an apply takes it away.
	Unsure bool
	// Whole says that this is a group of fields of which nothing but the difference is told.
	Whole bool
}

// ThreeList is the first of the places that differ, and how many more there are.
type ThreeList struct {
	Fields []ThreeField
	More   int
	// Drifted says that at least one place that was stored is not so in the cluster.
	Drifted bool
	// ByCluster are the places that the cluster itself changes. They are nobody's change, and not among the fields.
	ByCluster []ThreeField
	// Unexplained says that there is more than was stored, and that nobody can say whether a person added it.
	Unexplained bool
	limit       int
	told        map[string]bool
	left        *int
}

// NewThreeList keeps the first limit fields, and takes each from left, which more than one list can share.
func NewThreeList(limit int, left *int) ThreeList { return ThreeList{limit: limit, left: left} }

func (l *ThreeList) add(f ThreeField) {
	l.tell(f.Path)
	if len(l.Fields) >= l.limit || *l.left <= 0 {
		l.More++
		return
	}
	*l.left--
	l.Fields = append(l.Fields, f)
}

func (l *ThreeList) tell(path string) {
	if l.told == nil {
		l.told = make(map[string]bool)
	}
	l.told[path] = true
}

func (l *ThreeList) cluster(f ThreeField) {
	l.tell(f.Path)
	l.ByCluster = append(l.ByCluster, f)
}

func (l *ThreeList) List() []any { return listOf(l.Fields) }

// Cluster is the same of the places that the cluster itself changes.
func (l *ThreeList) Cluster() []any { return listOf(l.ByCluster) }

// Roots is the list with what each place is a part of.
func (l *ThreeList) Roots() []any {
	out := listOf(l.Fields)
	for i, f := range l.Fields {
		out[i].(map[string]any)["root"] = f.Root
	}
	return out
}

func listOf(places []ThreeField) []any {
	out := make([]any, len(places))
	for i, f := range places {
		fields := map[string]any{"path": f.Path, "change": f.Change, "hidden": f.Hidden}
		for name, text := range map[string]*string{"stored": f.Stored, "live": f.Live, "after": f.After} {
			if text != nil {
				fields[name] = *text
			}
		}
		if f.Whole {
			fields["whole"] = true
		}
		if f.By != "" {
			if fields["by"] = f.By; !f.At.IsZero() { // Not every entry says when.
				fields["at"] = at(f.At)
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
	threeWalk{Masker: m, out: out}.compare("", ruleFor(object), values, nil, 0)
}

// Writer is a program that wrote to an object, and Fields what it wrote, as the cluster keeps it in managedFields.
type Writer struct {
	Name   string
	At     time.Time
	Fields map[string]any
	// Applies is who applies folders under this name, for whom the server keeps what was applied. It is empty for every other writer.
	Applies string
}

// Explains says whether the cluster itself writes a place of an object. It goes by the place, and never by the name of the
// program that wrote there, which each client chooses for itself.
type Explains func(path string) bool

// CompareLive adds the places that are not as they were stored, and that storing them again would change. So a default is none,
// nor what the cluster turns a stored value into each time.
func (m Masker) CompareLive(out *ThreeList, object Object, was, is, will map[string]any, writers []Writer, explains Explains) {
	threeWalk{Masker: m, out: out, explains: explains}.compare("", ruleFor(object), [sides]any{was, is, will}, authors(writers), 0)
}

// CompareAdded adds the places that are live and that nobody stored, and each other one that is not what it would be and that seen
// does not have. The second are those that storing the object again leaves as they are: so does Helm 3 with a custom object, of which
// it compares two manifests and not what is live. alone is what the API server makes of the stored object, with its defaults and with
// what webhooks add. Without it only what a program wrote that helm does not name is surely an addition.
func (m Masker) CompareAdded(out, seen *ThreeList, object Object, was, is, alone map[string]any, writers []Writer, explains Explains) {
	w := addedWalk{threeWalk: threeWalk{Masker: m, out: out, explains: explains}, seen: seen, blind: alone == nil}
	w.compare("", ruleFor(object), [sides]any{was, is, alone}, authors(writers), 0)
}

func authors(writers []Writer) []authored {
	out := make([]authored, len(writers))
	for i := range writers {
		out[i] = authored{&writers[i], writers[i].Fields}
	}
	return out
}

// helmWriters are the names that Helm writes to a cluster under: that of the client, of Flux, and of the provider of Terraform, which
// has its version in it. Any other program can have the word in its name, and what it wrote is a change like that of a person.
var helmWriters = []string{"helm", "helm.exe", "helm3", "helm3.exe", "helm4", "helm4.exe", "helm_v3", "helm-controller"}

// WritesForHelm says whether Helm works in the program of this name. What it wrote can be a default of the API server, or of
// another revision, so without the word of the server nobody can say what it is.
func WritesForHelm(name string) bool {
	return slices.Contains(helmWriters, name) || strings.HasPrefix(name, "terraform-provider-helm_")
}

// lastOf answers who wrote last. Of two at the same time nobody can say it.
func lastOf(by []authored) (last Writer) {
	for i, it := range by {
		switch {
		case i == 0 || it.by.At.After(last.At):
			last = *it.by
		case it.by.At.Equal(last.At) && it.by.Name != last.Name:
			last.Name = ""
		}
	}
	return last
}

// addedWalk compares what is live with what the stored object alone would be, which is its third side.
type addedWalk struct {
	threeWalk
	seen  *ThreeList
	blind bool
	// root is the added item of a list that the walk is in.
	root string
}

// The API server gives these to each container, so a new one says nothing by them.
var givenToEach = map[string]bool{"terminationMessagePath": true, "terminationMessagePolicy": true, "imagePullPolicy": true}

func (w addedWalk) compare(path string, r *rule, v [sides]any, by []authored, depth int) {
	states := v[stored] != any(missing{})
	if v[live] == any(missing{}) && !states || !w.blind && reflect.DeepEqual(v[live], v[after]) || w.blind && reflect.DeepEqual(v[live], v[stored]) {
		return
	}
	if depth < maxDepth && r != nil {
		if groups, ok := all(v, asMap); ok && (r.fields != nil || r.free) && len(groups[live])+len(groups[stored]) != 0 {
			r = w.inside(r, groups[:]...)
			for _, name := range hiddenLast(unionNames(groups[live], groups[stored]), r.names) {
				if name == "name" && w.root == path && path != "" && len(groups[live]) > 1 {
					continue // The path says it.
				}
				if fields, ok := groups[live][name].(map[string]any); groups[stored] == nil && groups[after] == nil && (givenToEach[name] || ok && len(fields) == 0 && name == "resources") {
					continue
				}
				label := name
				if !r.names(name) {
					label = hiddenName
				}
				w.compare(join(path, label), w.field(r, name), [sides]any{member(groups[stored], name), member(groups[live], name), member(groups[after], name)}, w.member(by, name), depth+1)
			}
			return
		}
		if lists, ok := all(v, asList); ok && r.hasGroups() && slices.ContainsFunc(lists[live], isObject) && w.items(path, r, lists, by, depth) {
			return
		}
	}
	if states && w.seen.told[path] {
		return
	}
	last := lastOf(by)
	if states && w.blind && Holds(v[live], v[stored]) { // There is more in it. Who stored the rest wrote there too, so the last other one counts.
		last = lastOf(slices.DeleteFunc(slices.Clone(by), func(it authored) bool { return WritesForHelm(it.by.Name) }))
	}
	f := w.told(path, r, [sides]any{v[stored], v[live], missing{}}, false, last)
	if f.Root = cmp.Or(w.root, path); !states {
		f.Change = Added
	}
	switch {
	case w.explains(path):
		w.out.cluster(f)
	case w.blind && Holds(v[live], v[stored]) && (f.By == "" || WritesForHelm(f.By)):
		w.out.Unexplained = true
	default:
		w.out.add(f)
	}
}

// items compares lists whose items have names, and answers false for others.
func (w addedWalk) items(path string, r *rule, lists [sides][]any, by []authored, depth int) bool {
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
			return false
		}
	}
	told := func(key string) bool { return w.identifies(r.items, keys, byKey[live][key]) }
	now := orderOf(lists[live], keys)
	for _, key := range hiddenLast(slices.Clone(now), told) {
		label := hiddenName
		if told(key) {
			label = strings.TrimSuffix(key, "/")
		}
		inside, at := w, path+"["+label+"]"
		if byKey[stored][key] == nil && byKey[after][key] == nil {
			inside.root = cmp.Or(w.root, at)
		}
		inside.compare(at, r.item(), [sides]any{member(byKey[stored], key), byKey[live][key], member(byKey[after], key)}, w.item(by, byKey[live][key]), depth+1)
	}
	if name := path[strings.LastIndex(path, ".")+1:]; name != "env" && name != "initContainers" { // Elsewhere the order says nothing.
		return true
	}
	now = slices.DeleteFunc(now, func(key string) bool { return byKey[stored][key] == nil })
	if asked := orderOf(lists[stored], keys); len(now) == len(asked) && !slices.Equal(now, asked) {
		last := lastOf(by)
		w.out.add(ThreeField{Path: path, Change: changedOrder, By: last.Name, At: last.At})
	}
	return true
}

func orderOf(items []any, keys []string) []string {
	out := make([]string, len(items))
	for i, item := range items {
		out[i], _ = identityOf(item, keys)
	}
	return out
}

// authored is a part of what a program wrote.
type authored struct {
	by     *Writer
	fields map[string]any
}

// member answers who wrote the field of a name. A part that was written as a whole has no fields of its own.
func (w threeWalk) member(of []authored, name string) (out []authored) {
	return within(of, func(fields map[string]any) (map[string]any, bool) {
		found, ok := fields["f:"+name].(map[string]any)
		return found, ok
	})
}

// item answers who wrote the item of a list that has these keys.
func (w threeWalk) item(of []authored, item any) []authored {
	has, ok := item.(map[string]any)
	if !ok || len(of) == 0 {
		return nil
	}
	return within(of, func(fields map[string]any) (map[string]any, bool) {
		for name, found := range fields {
			text, ok := strings.CutPrefix(name, "k:")
			if !ok {
				continue
			}
			decoder := json.NewDecoder(strings.NewReader(text))
			decoder.UseNumber()
			var keys map[string]any
			if decoder.Decode(&keys) != nil || !Holds(has, keys) {
				continue
			}
			inside, ok := found.(map[string]any)
			return inside, ok
		}
		return nil, false
	})
}

// within goes on to a part. Who wrote exactly that part comes before those who wrote all of it: a program that lost each field
// of a group is still named at the group.
func within(of []authored, find func(map[string]any) (map[string]any, bool)) []authored {
	var exact, whole []authored
	for _, it := range of {
		if len(it.fields) == 0 {
			whole = append(whole, it)
		} else if inside, ok := find(it.fields); ok {
			exact = append(exact, authored{it.by, inside})
		}
	}
	if len(exact) != 0 {
		return exact
	}
	return whole
}

type threeWalk struct {
	Masker
	out *ThreeList
	// explains is set for a comparison with what is live alone.
	explains Explains
}

func (w threeWalk) compare(path string, r *rule, v [sides]any, by []authored, depth int) {
	changes := !reflect.DeepEqual(v[live], v[after])
	drifted := !Holds(v[live], v[stored])
	if !changes && !drifted || w.explains != nil && (!changes || !drifted) {
		return
	}
	if depth < maxDepth && r != nil {
		if groups, ok := all(v, asMap); ok && (r.fields != nil || r.free) && len(groups[stored])+len(groups[live])+len(groups[after]) != 0 {
			r = w.inside(r, groups[:]...)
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
				w.compare(join(path, label), w.field(r, name), next, w.member(by, name), depth+1)
			}
			return
		}
		if lists, ok := all(v, asList); ok && r.hasGroups() && slices.ContainsFunc(slices.Concat(lists[:]...), isObject) {
			w.compareItems(path, r, lists, by, depth)
			return
		}
	}
	f := w.told(path, r, v, changes, lastOf(by))
	if w.explains != nil {
		if v[stored] == any(missing{}) {
			return // CompareAdded tells it.
		}
		if w.explains(path) {
			w.out.cluster(f)
			return
		}
	}
	w.out.Drifted = w.out.Drifted || drifted
	w.out.add(f)
}

func all[T any](v [sides]any, as func(any) (T, bool)) (out [sides]T, ok bool) {
	for i := range v {
		if out[i], ok = as(v[i]); !ok {
			return out, false
		}
	}
	return out, true
}

func (w threeWalk) told(path string, r *rule, v [sides]any, changes bool, by Writer) ThreeField {
	f := ThreeField{Path: path, Change: Drift, By: by.Name, At: by.At, Lacks: v[live] == any(missing{})}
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
			f.Whole = grouped(v[stored]) || grouped(v[live])
			break
		}
		*to = &text
	}
	return f
}

func (w threeWalk) compareItems(path string, r *rule, lists [sides][]any, by []authored, depth int) {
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
				w.compare(path+"["+strconv.Itoa(n)+"]", r.item(), [sides]any{itemAt(lists[stored], n), itemAt(lists[live], n), itemAt(lists[after], n)}, w.item(by, itemAt(lists[live], n)), depth+1)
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
		w.compare(path+"["+label+"]", r.item(), [sides]any{member(byKey[stored], key), member(byKey[live], key), member(byKey[after], key)}, w.item(by, member(byKey[live], key)), depth+1)
	}
	if w.explains == nil && len(w.out.Fields)+w.out.More == found && !reflect.DeepEqual(lists[live], lists[after]) {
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

func grouped(value any) bool {
	items, _ := value.([]any)
	return isObject(value) || slices.ContainsFunc(items, isObject)
}

// Holds says that a live value says everything that was asked for. It can say more: a cluster adds defaults. So it is no answer to
// whether two values are equal. An empty group is a value, and often the widest one: an empty selector means everything. A null
// asks for nothing, and an API server writes one for an empty list of a typed field.
func Holds(is, asked any) bool {
	if asked == any(missing{}) || asked == nil {
		return true
	}
	switch want := asked.(type) {
	case map[string]any:
		have, ok := is.(map[string]any)
		if !ok {
			return len(want) == 0 && is == nil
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
			return len(want) == 0 && is == nil
		}
		return slices.EqualFunc(have, want, Holds)
	}
	return reflect.DeepEqual(is, asked)
}
