package releases

import (
	"bytes"
	"cmp"
	"crypto/sha256"
	"encoding/json"
	"maps"
	"regexp"
	"slices"
	"strings"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

const (
	// A revision with more objects or more settings than this is not compared.
	maxCompared = 2000
	// Names a revision may list, and all revisions together. The counts are always whole.
	maxChanges    = 50
	maxAllChanges = 1000
	maxValueNames = 20
	// Images and counts that one object may tell in a history.
	maxMain = 20
	// Workloads of one revision whose Pod template is kept, and the newest revisions for which it is. Pods of an older one
	// run nowhere any more.
	maxTemplates, maxTemplated = 100, 30
)

// The top-level names of values are the ones a chart's templates ask for. Below them a
// person can supply the names of a map as well, and those can be user names or tokens.
// The defaults stored with a chart cannot tell the two apart: --reuse-values merges the
// supplied values into them. So deeper names are counted, never told, and a top-level
// name is told only when it looks like one a template can ask for.
var valueName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_-]{0,39}$`)

// Change says what differs between a revision and the last one before it that finished.
type Change struct {
	// Against is that older revision, or 0 when there is none to compare with.
	Against int
	// First says that nothing of the release was there before. Unproven is the revision of which nobody knows whether it finished,
	// or that is not stored any more, when that is why there is none.
	First    bool
	Unproven int
	// Known is false when one of the two could not be read whole.
	ObjectsKnown, ValuesKnown bool
	// Unidentified says that a document of either revision names no object.
	Unidentified            bool
	Added, Removed, Differs int
	// Kept counts what the chart dropped and Helm left in the cluster.
	Kept int
	// MayRemain counts what it dropped and of which nobody knows whether it is still there.
	MayRemain int
	// Behind can still be in the cluster too.
	Behind Behind
	// Hooks are changed too, and are no objects of the release.
	Hooks changes
	// Objects lists the first of them, and Values the top-level names under which
	// settings differ. Settings counts every one that differs.
	Objects  []ObjectChange
	Settings int
	Values   []ValueChange
}

type ObjectChange struct {
	part
	Change string
	// Was is the name of a hook in the older revision, where its template gave it another one.
	Was string
	// Main holds the images and the replicas that differ, of what runs Pods.
	Main manifests.FieldList
}

type ValueChange struct {
	Name     string
	Settings int
}

func (c Change) object() map[string]any {
	objects := make([]any, len(c.Objects))
	for i, o := range c.Objects {
		objects[i] = map[string]any{"change": o.Change, "hook": o.Hook, "apiVersion": o.APIVersion, "kind": o.Kind, "name": o.Name, "namespace": o.Namespace}
		if o.Was != "" {
			objects[i].(map[string]any)["was"] = o.Was
		}
		if len(o.Main.Fields) != 0 {
			objects[i].(map[string]any)["fields"] = o.Main.List()
		}
		if o.Main.More != 0 { // Also without any field, when the history has told all that it may.
			objects[i].(map[string]any)["moreFields"] = o.Main.More
		}
	}
	values := make([]any, len(c.Values))
	for i, v := range c.Values {
		values[i] = map[string]any{"name": v.Name, "settings": v.Settings}
	}
	return map[string]any{
		"against": c.Against, "first": c.First, "unproven": c.Unproven, "kept": c.Kept, "mayRemain": c.MayRemain, "behind": c.Behind.object(), "objectsKnown": c.ObjectsKnown, "valuesKnown": c.ValuesKnown, "unidentified": c.Unidentified,
		"added": c.Added, "removed": c.Removed, "differs": c.Differs, "hooks": c.Hooks.object(), "objects": objects, "settings": c.Settings, "values": values,
	}
}

type part struct {
	manifests.Object
	Hook bool
}

type setting struct {
	top   string
	value manifests.Digest
}

// contents is what is kept of a revision to compare it: no body, and no value but images and replicas.
type contents struct {
	objects                                 map[part]manifests.Digest
	main                                    map[part]map[string]any
	settings                                map[manifests.Digest]setting
	objectsKnown, valuesKnown, unidentified bool
	// templates is what the Pods of its workloads are made from.
	templates map[manifests.Object]manifests.Print
	hooks     []manifests.Hook
	// keeps are the objects that Helm does not delete.
	keeps map[part]bool
	// did is what its record says of the operation that made it.
	did *operation
}

// changes counts what differs.
type changes struct{ Added, Removed, Differs int }

func (c changes) object() map[string]any {
	return map[string]any{"added": c.Added, "removed": c.Removed, "differs": c.Differs}
}

// count answers the number that a change of an object or of a hook is counted in.
func (c *changes) count(change string) *int {
	switch change {
	case manifests.Added:
		return &c.Added
	case manifests.Removed:
		return &c.Removed
	}
	return &c.Differs
}

// changeKept is an object that a chart dropped and that is still there.
const changeKept = "kept"

// changeMayRemain is one of which nobody knows whether it is still there: one that failed in between can have deleted it.
const changeMayRemain = "mayRemain"

// Behind is what failed revisions made since the older of two that finished, and that neither of the two has.
type Behind struct {
	Count int
	// Of are the revisions that made it.
	Of []int
	// Objects lists the first of them.
	Objects []manifests.Object
}

func (b Behind) object() map[string]any {
	of, objects := make([]any, len(b.Of)), make([]any, len(b.Objects))
	for i, revision := range b.Of {
		of[i] = revision
	}
	for i, o := range b.Objects {
		objects[i] = map[string]any{"apiVersion": o.APIVersion, "kind": o.Kind, "name": o.Name, "namespace": o.Namespace}
	}
	return map[string]any{"count": b.Count, "of": of, "objects": objects}
}

// compare answers what a revision made of what the cluster had.
func compare(newer contents, had *base, names *int) Change {
	older := had.had
	change := Change{
		Against:      had.change.Against,
		ObjectsKnown: newer.objectsKnown && older.objectsKnown,
		ValuesKnown:  newer.valuesKnown && older.valuesKnown,
		Unidentified: newer.unidentified || older.unidentified,
	}
	if change.ObjectsKnown {
		change.compareObjects(newer, had, names)
		if had.finished {
			change.Behind = had.behind(newer, names)
		}
		mask := manifests.Masker{Closed: change.Unidentified}
		for i, o := range change.Objects {
			before, after := older.main[o.part], newer.main[o.part]
			if o.Change != manifests.Differs || before == nil || after == nil {
				continue
			}
			change.Objects[i].Main = manifests.NewFieldList(maxMain, names)
			mask.Compare(&change.Objects[i].Main, o.Object, []manifests.Entry{{Fields: before}}, []manifests.Entry{{Fields: after}})
		}
	}
	if change.ValuesKnown {
		change.compareValues(newer.settings, older.settings, names)
	}
	return change
}

func (c *Change) compareObjects(now contents, had *base, names *int) {
	then := had.had
	newer, older := now.objects, then.objects
	var found []ObjectChange
	renamed := make(map[part]bool)
	for place, former := range manifests.Renamed(then.hooks, now.hooks) {
		is, was := now.hooks[place], then.hooks[former]
		object := part{is.Object, true}
		renamed[object], renamed[part{was.Object, true}] = true, true
		if is.Body != was.Body {
			found = append(found, ObjectChange{part: object, Change: manifests.Differs, Was: was.Name})
		}
	}
	for object, body := range newer {
		if renamed[object] {
			continue
		}
		if before, ok := had.object(object); !ok {
			found = append(found, ObjectChange{part: object, Change: manifests.Added})
		} else if before != body {
			found = append(found, ObjectChange{part: object, Change: manifests.Differs})
		}
	}
	for object := range older {
		if _, ok := newer[object]; !ok && !renamed[object] {
			how := manifests.Removed
			if !object.Hook {
				how = had.dropped(object)
			}
			found = append(found, ObjectChange{part: object, Change: how})
		}
	}
	slices.SortFunc(found, byChange)
	objects := changes{}
	for _, o := range found {
		switch {
		case o.Hook:
			*c.Hooks.count(o.Change)++
		case o.Change == changeKept:
			c.Kept++
		case o.Change == changeMayRemain:
			c.MayRemain++
		default:
			*objects.count(o.Change)++
		}
	}
	c.Added, c.Removed, c.Differs = objects.Added, objects.Removed, objects.Differs
	if most := min(maxChanges, *names); len(found) > most {
		// What runs Pods is told before all else, and a hook after it.
		slices.SortStableFunc(found, func(a, b ObjectChange) int { return cmp.Compare(a.rank(), b.rank()) })
		found = found[:most]
		slices.SortFunc(found, byChange)
	}
	c.Objects = found
	*names -= len(c.Objects)
}

func byChange(a, b ObjectChange) int {
	return cmp.Or(cmp.Compare(a.Change, b.Change), a.Compare(b.Object))
}

var workloads = map[string][]string{"apps": {"DaemonSet", "Deployment", "ReplicaSet", "StatefulSet"}, "batch": {"CronJob", "Job"}, "": {"Pod", "ReplicationController"}}

// rank is how much a change is worth telling where there is no room for all.
func (p part) rank() int {
	group := ""
	if at := strings.IndexByte(p.APIVersion, '/'); at >= 0 {
		group = p.APIVersion[:at]
	}
	switch {
	case p.Hook:
		return 1
	case slices.Contains(workloads[group], p.Kind):
		return 0
	}
	return 2
}

func (c *Change) compareValues(newer, older map[manifests.Digest]setting, names *int) {
	tops := make(map[string]int)
	for path, s := range newer {
		if older[path] != s {
			tops[s.top]++
		}
	}
	for path, s := range older {
		if _, ok := newer[path]; !ok {
			tops[s.top]++
		}
	}
	for _, name := range slices.Sorted(maps.Keys(tops)) {
		c.Settings += tops[name]
		if len(c.Values) < min(maxValueNames, *names) && valueName.MatchString(name) && manifests.Tellable(name) {
			c.Values = append(c.Values, ValueChange{name, tops[name]})
		}
	}
	*names -= len(c.Values)
}

// kept answers what is remembered of a record to compare it.
func kept(m *manifests.Documents, r *record, row Release) contents {
	out := contents{did: operationOf(r, row), objects: make(map[part]manifests.Digest), main: make(map[part]map[string]any), objectsKnown: true}
	twice := make(map[manifests.Object]bool)
	keep := func(object part, body manifests.Digest) {
		// Two documents of one identity are one entry that depends on both.
		if first, ok := out.objects[object]; ok {
			body = sha256.Sum256(append(first[:], body[:]...))
			delete(out.main, object)
			delete(out.templates, object.Object)
			twice[object.Object] = true
		} else if len(out.objects) == maxCompared {
			out.objectsKnown = false
			return
		}
		out.objects[object] = body
	}
	skipped, cut := m.Each(r.Manifest, func(e manifests.Entry) {
		object := part{Object: e.Object}
		if _, twice := out.objects[object]; !twice && e.Main != nil {
			out.main[object] = e.Main
		}
		if e.Keep {
			if out.keeps == nil {
				out.keeps = make(map[part]bool)
			}
			out.keeps[object] = true
		}
		keep(object, e.Body)
		if e.Template != 0 && !twice[e.Object] && len(out.templates) < maxTemplates {
			if out.templates == nil {
				out.templates = make(map[manifests.Object]manifests.Print)
			}
			out.templates[e.Object] = e.Template
		}
	})
	for _, h := range r.Hooks {
		if object := (manifests.Object{Kind: h.Kind, Name: h.Name}); object.Identified() {
			hook := manifests.NewHook(h.Kind, h.Name, h.Path, h.Events, h.Manifest)
			if len(out.hooks) < maxCompared {
				out.hooks = append(out.hooks, hook)
			}
			keep(part{hook.Object, true}, sha256.Sum256([]byte(strings.TrimSpace(h.Manifest))))
		} else {
			skipped++
		}
	}
	out.unidentified = skipped != 0
	out.objectsKnown = out.objectsKnown && !cut && !m.Refused
	out.settings, out.valuesKnown = settingsOf(r.Config)
	return out
}

// settingsOf reduces the supplied values to a manifests.Digest of each path and of its value.
// A list is one value, because Helm replaces it whole.
func settingsOf(config json.RawMessage) (map[manifests.Digest]setting, bool) {
	out := make(map[manifests.Digest]setting)
	if len(config) == 0 {
		return out, true
	}
	decoder := json.NewDecoder(bytes.NewReader(config))
	decoder.UseNumber()
	var values map[string]any
	if decoder.Decode(&values) != nil {
		return nil, false
	}
	var visit func(top string, path manifests.Digest, value any) bool
	visit = func(top string, path manifests.Digest, value any) bool {
		if group, ok := value.(map[string]any); ok && len(group) != 0 {
			for name, member := range group {
				if !visit(top, sha256.Sum256(append(path[:], name...)), member) {
					return false
				}
			}
			return true
		}
		body, err := json.Marshal(value)
		if err != nil || len(out) == maxCompared {
			return false
		}
		out[path] = setting{top, sha256.Sum256(body)}
		return true
	}
	for name, value := range values {
		if !visit(name, sha256.Sum256([]byte(name)), value) {
			return nil, false
		}
	}
	return out, true
}
