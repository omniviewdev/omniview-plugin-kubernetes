package releases

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"slices"
	"strings"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// One names one stored revision, and the connection that reads it.
type One struct {
	In       *Stores
	Key      Key
	Revision int
}

// Running names the revision of a release that is deployed, or the newest one where none is. It reads no record.
func (s *Stores) Running(ctx context.Context, k Key) (One, error) {
	revision, err := inEither(ctx, s, k, func(r *Reader) (int, error) {
		found, err := r.stored(ctx, Scope{k.Namespace, []string{k.Name}})
		if err != nil {
			return 0, err
		}
		newest, deployed := 0, 0
		for revision, at := range found[k] {
			newest = max(newest, revision)
			if at.status == "deployed" {
				deployed = max(deployed, revision)
			}
		}
		if newest == 0 {
			return 0, fmt.Errorf("release: %w", ErrMissing)
		}
		return cmp.Or(deployed, newest), nil
	})
	return One{In: s, Key: k, Revision: revision}, err
}

func (o One) open(ctx context.Context) (opened, error) {
	return inEither(ctx, o.In, o.Key, func(r *Reader) (opened, error) {
		done, err := r.action(ctx)
		if err != nil {
			return opened{}, err
		}
		defer done()
		return r.openRevision(ctx, o.Key, o.Revision)
	})
}

// OtherError is why the first of two releases was not read.
type OtherError struct{ Err error }

func (e *OtherError) Error() string { return "the other release: " + e.Err.Error() }
func (e *OtherError) Unwrap() error { return e.Err }

// Beside compares stored revisions of two releases, which can be in two clusters. theirs is the context of the first one, and
// ours that of the second. Everything that differs is a difference, but for the places of ownPlaces: there each release has a
// name of its own by rule, and these are told apart.
func Beside(theirs, ours context.Context, one, other One) (Comparison, error) {
	left, err := one.open(theirs)
	if err != nil {
		return Comparison{}, &OtherError{err}
	}
	right, err := other.open(ours)
	if err != nil {
		return Comparison{}, err
	}
	names := counterpartsOf(&left, &right, one.Key, other.Key)
	names.rename(&left)
	left.values, right.values = withoutDefaults(left.values, defaultsOf(&right)), withoutDefaults(right.values, defaultsOf(&left))
	return compareOpened(ours, other.Key, &left, &right, &OwnNames{left: maxCompareFields, was: names.was})
}

// counterparts are the objects of one release by those that they are in the other one.
type counterparts struct {
	one, other Key
	objects    map[part]part
	// named has the pairs by their kind and their names.
	named map[pairName]bool
	from  map[part][]manifests.Entry
	// was is the name that an object of the other release has in this one, where that is another.
	was map[part]string
}

type pairName struct{ kind, one, other string }

// own is what tells an object of a release from the others of it: its name without that of the release and of the chart.
func own(p part, of Key, chart string) part {
	const release = "\x00"
	tokens := strings.Split("-"+p.Name+"-", "-"+of.Name+"-")
	name := strings.Trim(strings.Join(tokens, "-"+release+"-"), "-")
	if chart != "" {
		name = strings.Replace(name, release+"-"+chart, release, 1)
	}
	p.Name = name
	if p.Namespace == of.Namespace {
		p.Namespace = "" // A manifest does not have to state it.
	}
	if group, _, found := strings.Cut(p.APIVersion, "/"); found {
		p.APIVersion = group
	} else {
		p.APIVersion = ""
	}
	return p
}

func counterpartsOf(left, right *opened, one, other Key) counterparts {
	out := counterparts{one: one, other: other, objects: make(map[part]part), named: make(map[pairName]bool), from: right.documents, was: make(map[part]string)}
	free := make(map[part][]part)
	for _, p := range right.order {
		as := own(p, other, right.row.Chart)
		free[as] = append(free[as], p)
	}
	for _, p := range left.order {
		if as := own(p, one, left.row.Chart); len(free[as]) != 0 {
			out.objects[p] = free[as][0]
			free[as] = free[as][1:]
		}
	}
	// A hook can have a drawn name. It is known by its place in the chart, as in two revisions of one release.
	taken := make(map[part]bool, len(out.objects))
	for _, to := range out.objects {
		taken[to] = true
	}
	ours, ourParts := left.hooksWithout(func(p part) bool { _, paired := out.objects[p]; return paired })
	theirs, theirParts := right.hooksWithout(func(p part) bool { return taken[p] })
	for place, former := range manifests.Renamed(ours, theirs) {
		out.objects[ourParts[former]] = theirParts[place]
	}
	// A pair is given up where its new name is that of an object of the first release that has no pair: one of the two would be lost.
	for lost := true; lost; {
		lost = false
		for p, to := range out.objects {
			if _, paired := out.objects[to]; !paired && p != to && left.documents[to] != nil {
				delete(out.objects, p)
				lost = true
			}
		}
	}
	for p, to := range out.objects {
		out.named[pairName{p.Kind, p.Name, to.Name}] = true
	}
	return out
}

// hooksWithout are the hooks that have no pair yet, and what each of them is.
func (o *opened) hooksWithout(paired func(part) bool) (hooks []manifests.Hook, parts []part) {
	for i, p := range o.hookParts {
		if !paired(p) {
			hooks, parts = append(hooks, o.hooks[i]), append(parts, p)
		}
	}
	return hooks, parts
}

// rename puts each object of the first release under the name that it has in the second, to be compared with it. What a person
// reads of it stays as it is stored.
func (c *counterparts) rename(left *opened) {
	documents := make(map[part][]manifests.Entry, len(left.documents))
	order := make([]part, len(left.order))
	for i, p := range left.order {
		to, found := c.objects[p]
		if !found {
			order[i], documents[p] = p, left.documents[p]
			continue
		}
		entries := slices.Clone(left.documents[p])
		for j := range entries {
			if with := c.from[to]; j < len(with) {
				if fields, ok := c.align(ownPlaces(p.Object), entries[j].Fields, with[j].Fields).(map[string]any); ok {
					if hasNull(fields) || hasNull(with[j].Fields) {
						of, theirs := typeOf(p.Object), with[j].Fields
						with[j].Fields, _ = withoutNulls(of, theirs, fields).(map[string]any)
						fields, _ = withoutNulls(of, fields, theirs).(map[string]any)
					}
					entries[j].Fields, entries[j].Said = fields, entries[j].Fields
					if reflect.DeepEqual(fields, with[j].Fields) {
						entries[j].Body = with[j].Body
					}
				}
			}
		}
		if order[i], documents[to] = to, entries; p.Name != to.Name {
			c.was[to] = p.Name
		}
	}
	left.order, left.documents = order, documents
}

// align answers the first value with the second one's text at the places where both say their own name. It only serves the
// question whether both are equal: nobody is shown a text of it.
func (c *counterparts) align(at *spot, one, other any) any {
	if at == nil {
		return one
	}
	switch a := one.(type) {
	case string:
		if b, ok := other.(string); ok && a != b && at.own != nil && at.own(c, a, b) {
			return b
		}
	case map[string]any:
		b, ok := other.(map[string]any)
		if !ok {
			return one
		}
		if at.of != nil {
			at = at.of(a, b)
		}
		out := make(map[string]any, len(a))
		for name, value := range a {
			if with, there := b[name]; there {
				value = c.align(at.fields[name], value, with)
			}
			out[name] = value
		}
		return out
	case []any:
		b, ok := other.([]any)
		if !ok {
			return one
		}
		out := make([]any, len(a))
		for i, item := range a {
			if with, found := c.partner(at.items, item, b, i); found {
				item = c.align(at.items, item, with)
			}
			out[i] = item
		}
		return out
	}
	return one
}

func nameIn(item any) string {
	fields, _ := item.(map[string]any)
	name, _ := fields["name"].(string)
	return name
}

// partner finds the item of a list that has the same name, or a name that is the own one of each release. Only items without
// names belong together by their place.
func (c *counterparts) partner(at *spot, item any, list []any, place int) (any, bool) {
	name := nameIn(item)
	if name == "" {
		if place < len(list) && nameIn(list[place]) == "" {
			return list[place], true
		}
		return nil, false
	}
	for _, other := range list {
		if nameIn(other) == name {
			return other, true
		}
	}
	for _, other := range list {
		fields, _ := item.(map[string]any)
		with, _ := other.(map[string]any)
		spot := at
		if spot != nil && spot.of != nil {
			spot = spot.of(fields, with)
		}
		if spot == nil {
			continue
		}
		if says := spot.fields["name"]; says != nil && says.own != nil && says.own(c, name, nameIn(other)) {
			return other, true
		}
	}
	return nil, false
}

// defaultsOf are the values that a release has where nobody set one. Those of its subcharts are not stored.
func defaultsOf(o *opened) unset {
	out := unset{set: o.values}
	if len(o.record.Chart.Values) != 0 {
		decoder := json.NewDecoder(bytes.NewReader(o.record.Chart.Values))
		decoder.UseNumber() // As the values themselves.
		if decoder.Decode(&out.defaults) != nil {
			out.defaults = nil
		}
	}
	return out
}

// unset is what another release has at a place where only one of two has a value of its own.
type unset struct{ set, defaults map[string]any }

// withoutDefaults leaves out what one release sets to the very value that the other one has by its chart.
func withoutDefaults(values map[string]any, other unset) map[string]any {
	if len(other.defaults) == 0 {
		return values
	}
	out := make(map[string]any, len(values))
	for name, value := range values {
		theirs, set := other.set[name]
		byChart, known := other.defaults[name]
		inner, isMap := value.(map[string]any)
		if !isMap || len(inner) == 0 {
			if set || !known || !reflect.DeepEqual(value, byChart) {
				out[name] = value
			}
			continue
		}
		below := unset{}
		below.defaults, _ = byChart.(map[string]any)
		if below.set, isMap = theirs.(map[string]any); set && !isMap {
			out[name] = value // It has something else there, or nothing on purpose.
			continue
		}
		if rest := withoutDefaults(inner, below); len(rest) != 0 {
			out[name] = rest
		}
	}
	return out
}
