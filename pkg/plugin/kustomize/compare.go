package kustomize

import (
	"slices"
	"strconv"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

const (
	// Fields of one object, and of all that one answer has.
	maxObjectFields = 50
	maxFields       = 2000
	// Objects that one list of an answer names.
	maxListed = 500
)

// Changed is an object that differs. A value is there only where manifests tells it.
type Changed struct {
	Object
	// Was is the object before, when it had another name, namespace or version.
	Was    *Object `json:"was,omitempty"`
	Fields []any   `json:"fields"`
	More   int     `json:"more,omitempty"`
	// Renamed says that a name which Kustomize makes of content changed in it. That starts the Pods of a workload again.
	Renamed bool `json:"renamed,omitempty"`
}

// Change is how one result differs from another.
type Change struct {
	Added   []Object  `json:"added,omitempty"`
	Removed []Object  `json:"removed,omitempty"`
	Changed []Changed `json:"changed,omitempty"`
	// Order says that the objects are the same and come in another order.
	Order bool `json:"order,omitempty"`
	// More counts the objects that the lists leave out, and Same those without a difference.
	More int `json:"more,omitempty"`
	Same int `json:"same"`
}

func (c *Change) empty() bool {
	return len(c.Added)+len(c.Removed)+len(c.Changed)+c.More == 0 && !c.Order
}

func (o Object) id() manifests.Object {
	return manifests.Object{APIVersion: o.APIVersion, Kind: o.Kind, Namespace: o.Namespace, Name: o.Name}
}

type pair struct{ before, after int }

// compare says how after differs from before. In place says that the objects of both are the same ones in the same order,
// as after a transformer, which can rename them all.
func compare(before, after []built, inPlace bool, left *int) Change {
	pairs := pairsOf(before, after, inPlace)
	var out Change
	matched := make([]bool, len(before))
	ordered := true
	last := -1
	for _, p := range pairs {
		switch {
		case p.before < 0:
			if len(out.Added) < maxListed {
				out.Added = append(out.Added, after[p.after].Object)
			} else {
				out.More++
			}
			continue
		case p.before < last:
			ordered = false
		}
		last = p.before
		matched[p.before] = true
		a, b := before[p.before], after[p.after]
		if a.raw == b.raw {
			out.Same++
			continue
		}
		c := Changed{Object: b.Object, Renamed: true}
		if a.id() != b.id() || a.Generated != b.Generated {
			c.Was, c.Renamed = &a.Object, false
		}
		fields := manifests.NewFieldList(maxObjectFields, left)
		if !manifests.Same([]manifests.Entry{a.entry}, []manifests.Entry{b.entry}) {
			manifests.Masker{}.Compare(&fields, b.id(), []manifests.Entry{a.entry}, []manifests.Entry{b.entry})
			c.Renamed = false
		}
		c.Fields, c.More = fields.List(), fields.More
		if len(out.Changed) < maxListed {
			out.Changed = append(out.Changed, c)
		} else {
			out.More++
		}
	}
	for i := range before {
		if !matched[i] {
			if len(out.Removed) < maxListed {
				out.Removed = append(out.Removed, before[i].Object)
			} else {
				out.More++
			}
		}
	}
	out.Order = !ordered && len(before) == len(after) && len(out.Added) == 0 && len(out.Removed) == 0
	return out
}

// pairsOf finds the object of before for each of after: by its place, its name, or the file that it comes from.
func pairsOf(before, after []built, inPlace bool) []pair {
	out := make([]pair, len(after))
	for i := range after {
		out[i] = pair{-1, i}
	}
	if inPlace && slices.EqualFunc(before, after, func(a, b built) bool { return a.Kind == b.Kind && a.APIVersion == b.APIVersion }) {
		for i := range out {
			out[i].before = i
		}
		return out
	}
	used := make([]bool, len(before))
	for _, keys := range []func([]built) []string{names, sources} {
		at := make(map[string]int, len(before))
		for i, key := range keys(before) {
			if _, twice := at[key]; key != "" && !used[i] && !twice {
				at[key] = i
			}
		}
		for i, key := range keys(after) {
			if found, ok := at[key]; ok && out[i].before < 0 {
				out[i].before, used[found] = found, true
				delete(at, key)
			}
		}
	}
	return out
}

func names(objects []built) []string {
	out := make([]string, len(objects))
	for i, o := range objects {
		out[i] = o.Kind + "\x00" + o.APIVersion + "\x00" + o.Namespace + "\x00" + o.Name
	}
	return out
}

// sources tells objects apart by their file, their kind and which one of that kind they are in it. Two overlays give the
// same object of a base two names.
func sources(objects []built) []string {
	out, seen := make([]string, len(objects)), map[string]int{}
	for i, o := range objects {
		if o.File != "" {
			key := o.File + "\x00" + o.Kind
			out[i] = key + "\x00" + strconv.Itoa(seen[key])
			seen[key]++
		}
	}
	return out
}
