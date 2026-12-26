package kustomize

import (
	"bytes"
	"reflect"
	"slices"
	"strings"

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
	// Was is the object before, when it had another name, namespace or version, or when more have its name.
	Was    *Object `json:"was,omitempty"`
	Fields []any   `json:"fields"`
	More   int     `json:"more,omitempty"`
	// Renamed says that a name which Kustomize makes of content changed in it. That starts the Pods of a workload again.
	Renamed bool `json:"renamed,omitempty"`
}

// Unknown is an object without a known partner.
type Unknown struct {
	Object
	// Side is before or after.
	Side string `json:"side"`
}

// Change is how one result differs from another.
type Change struct {
	Added   []Object  `json:"added,omitempty"`
	Removed []Object  `json:"removed,omitempty"`
	Changed []Changed `json:"changed,omitempty"`
	// Order says that the objects are the same and come in another order.
	Order bool `json:"order,omitempty"`
	// Unknown are the objects of which nobody can say which one of the other result they are.
	Unknown []Unknown `json:"unknown,omitempty"`
	// More counts the objects that the lists leave out, and Same those without a difference.
	More int `json:"more,omitempty"`
	Same int `json:"same"`
	// SamePlaced are those of them that name a namespace.
	SamePlaced int `json:"samePlaced,omitempty"`
}

func (c *Change) empty() bool {
	return len(c.Added)+len(c.Removed)+len(c.Changed)+len(c.Unknown)+c.More == 0 && !c.Order
}

func (o Object) id() manifests.Object {
	return manifests.Object{APIVersion: o.APIVersion, Kind: o.Kind, Namespace: o.Namespace, Name: o.Name}
}

// partner is the place of the same object in the other result, or one of these.
type partner int

const (
	alone   partner = -1
	unclear partner = -2
)

func (c *Change) unknown(o Object, side string) {
	if len(c.Unknown) < maxListed {
		c.Unknown = append(c.Unknown, Unknown{o, side})
	} else {
		c.More++
	}
}

// compare says how after differs from before.
func compare(before, after []built, left *int) Change {
	ofBefore, ofAfter := partners(before, after)
	var out Change
	ordered := true
	last := alone
	for i, b := range after {
		at := ofAfter[i]
		switch {
		case at == unclear:
			out.unknown(b.Object, "after")
			continue
		case at == alone:
			if len(out.Added) < maxListed {
				out.Added = append(out.Added, b.Object)
			} else {
				out.More++
			}
			continue
		case at < last:
			ordered = false
		}
		last = at
		a := before[at]
		if bytes.Equal(a.Raw, b.Raw) {
			if out.Same++; b.Namespace != "" {
				out.SamePlaced++
			}
			continue
		}
		c := Changed{Object: b.Object, Renamed: true}
		if a.id() != b.id() || a.Generated != b.Generated {
			c.Was, c.Renamed = &a.Object, false
		} else if a.At+b.At != 0 {
			c.Was = &a.Object
		}
		fields := manifests.NewFieldList(maxObjectFields, left)
		if was, is := []manifests.Entry{a.entry()}, []manifests.Entry{b.entry()}; !reflect.DeepEqual(a.Fields, b.Fields) {
			manifests.Masker{}.Compare(&fields, b.id(), was, is)
			c.Renamed = false
		}
		c.Fields, c.More = fields.List(), fields.More
		if len(out.Changed) < maxListed {
			out.Changed = append(out.Changed, c)
		} else {
			out.More++
		}
	}
	for i, b := range before {
		switch {
		case ofBefore[i] == unclear:
			out.unknown(b.Object, "before")
		case ofBefore[i] == alone && len(out.Removed) < maxListed:
			out.Removed = append(out.Removed, b.Object)
		case ofBefore[i] == alone:
			out.More++
		}
	}
	out.Order = !ordered && out.Same+len(out.Changed) == len(before) && len(before) == len(after)
	return out
}

// identities are what tells objects apart, each for those that are the same by all before it: what they are called in their
// files, the file, and the kustomizations that it came through. Neither a place in the result nor a rendered name counts.
var identities = []func(*mark) string{
	func(m *mark) string { return strings.Join([]string{m.Group, m.Kind, m.Namespace, m.Name}, "\x00") },
	func(m *mark) string { return m.File },
	func(m *mark) string { return strings.Join(m.Route, "\x00") },
}

// partners finds for each object of two results the same one of the other.
func partners(before, after []built) (ofBefore, ofAfter []partner) {
	ofBefore, ofAfter = slices.Repeat([]partner{alone}, len(before)), slices.Repeat([]partner{alone}, len(after))
	marked := func(objects []built) (out []int) {
		for i, b := range objects {
			if b.Mark != nil {
				out = append(out, i)
			}
		}
		return out
	}
	var pair func(a, b []int, level int)
	pair = func(a, b []int, level int) {
		groups, order := map[string][2][]int{}, []string{}
		for side, list := range [][]int{a, b} {
			for _, i := range list {
				key := identities[level]([][]built{before, after}[side][i].Mark)
				group, known := groups[key]
				if !known {
					order = append(order, key)
				}
				group[side] = append(group[side], i)
				groups[key] = group
			}
		}
		var restA, restB []int
		for _, key := range order {
			switch x, y := groups[key][0], groups[key][1]; {
			case len(x) == 0 || len(y) == 0:
				restA, restB = append(restA, x...), append(restB, y...)
			case len(x) == 1 && len(y) == 1:
				ofBefore[x[0]], ofAfter[y[0]] = partner(y[0]), partner(x[0])
			case level+1 < len(identities):
				pair(x, y, level+1)
			default:
				doubt(ofBefore, x)
				doubt(ofAfter, y)
			}
		}
		// Those with another name are other objects. Those with the same name and another source can be either.
		if level != 0 && len(restA) != 0 && len(restB) != 0 {
			doubt(ofBefore, restA)
			doubt(ofAfter, restB)
		}
	}
	pair(marked(before), marked(after), 0)
	doubtUnmarked(before, after, ofBefore, ofAfter)
	// What is the same to the last letter differs in nothing, whichever it is.
	at := map[string][]int{}
	for i, p := range ofBefore {
		if p == unclear {
			at[string(before[i].Raw)] = append(at[string(before[i].Raw)], i)
		}
	}
	for i, p := range ofAfter {
		if equal := at[string(after[i].Raw)]; p == unclear && len(equal) != 0 {
			ofAfter[i], ofBefore[equal[0]] = partner(equal[0]), partner(i)
			at[string(after[i].Raw)] = equal[1:]
		}
	}
	return ofBefore, ofAfter
}

func doubt(of []partner, which []int) {
	for _, i := range which {
		of[i] = unclear
	}
}

// doubtUnmarked takes back that an object is alone when one that nobody knows can be the same.
func doubtUnmarked(before, after []built, ofBefore, ofAfter []partner) {
	left, unmarked := map[string][2][]int{}, map[string]bool{}
	for side, objects := range [][]built{before, after} {
		for i, b := range objects {
			if [][]partner{ofBefore, ofAfter}[side][i] >= 0 {
				continue
			}
			key := kindOf(b)
			lists := left[key]
			lists[side] = append(lists[side], i)
			left[key] = lists
			unmarked[key] = unmarked[key] || b.Mark == nil
		}
	}
	for key, lists := range left {
		if unmarked[key] && len(lists[0]) != 0 && len(lists[1]) != 0 {
			doubt(ofBefore, lists[0])
			doubt(ofAfter, lists[1])
		}
	}
}

func kindOf(b built) string { return groupOf(b.APIVersion) + "\x00" + b.Kind }

func groupOf(apiVersion string) string {
	group, _, ok := strings.Cut(apiVersion, "/")
	if !ok {
		return ""
	}
	return group
}
