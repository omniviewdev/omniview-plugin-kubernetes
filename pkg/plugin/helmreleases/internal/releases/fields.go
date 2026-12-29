package releases

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"

	"sigs.k8s.io/yaml"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

const (
	// Fields that one object may list, and one comparison. The counts are always whole.
	maxObjectFields  = 100
	maxCompareFields = 2000
	maxAnswer        = 256 << 10
)

var (
	// ErrMissing says that storage does not hold a revision, or that a revision does not hold an object.
	ErrMissing = errors.New("not stored")
	// ErrUnreadable says that storage holds the revision and nobody can read it.
	ErrUnreadable = errors.New("the stored revision cannot be read")
	// ErrTooLarge says that a revision holds more than one read may keep.
	ErrTooLarge = errors.New("the stored revision is too large to read an object of it")
)

const withheldReason = "Part of this record could not be judged, so no value of it is told."

type ObjectFields struct {
	ObjectChange
	manifests.FieldList
}

// Comparison is two stored revisions, field by field, with everything masked that package manifests does not allow.
type Comparison struct {
	Key      Key
	From, To Release
	// Withheld says why no value is told, when that is so.
	Withheld string
	// ManifestProblem and ValuesProblem say why a part could not be compared.
	ManifestProblem, ValuesProblem string
	Added, Removed, Differs        int
	Hooks                          changes
	Unidentified                   bool
	Objects                        []ObjectFields
	MoreObjects                    int
	Values                         manifests.FieldList
	NotesDiffer                    bool
	// Own are the places where each of two releases says its own name, which is no difference, by the object: see Beside. It is
	// missing where two revisions of one release are compared.
	Own *OwnNames
}

func (c Comparison) Object() map[string]any {
	revision := func(r Release) map[string]any {
		out := r.Object()
		delete(out, "metadata")
		delete(out, "storage")
		return out
	}
	part := func(problem string, value map[string]any) map[string]any {
		if problem != "" {
			return map[string]any{"state": "unknown", "reason": problem}
		}
		return map[string]any{"state": "known", "value": value}
	}
	return map[string]any{
		"metadata": map[string]any{"name": c.Key.Name, "namespace": c.Key.Namespace},
		"from":     revision(c.From), "to": revision(c.To), "notesDiffer": c.NotesDiffer, "withheld": c.Withheld,
		"manifest": part(c.ManifestProblem, map[string]any{
			"added": c.Added, "removed": c.Removed, "differs": c.Differs, "hooks": c.Hooks.object(), "unidentified": c.Unidentified, "objects": objectsOf(c.Objects), "moreObjects": c.MoreObjects,
		}),
		"values": part(c.ValuesProblem, map[string]any{"fields": c.Values.List(), "moreFields": c.Values.More}),
	}
}

// opened is one stored revision with its bodies. It never leaves this package.
type opened struct {
	row Release
	// uid is that of the object that holds the record.
	uid       string
	record    record
	documents map[part][]manifests.Entry
	order     []part
	// hooks are its hooks, and hookParts what each of them is among the documents.
	hooks     []manifests.Hook
	hookParts []part
	values    map[string]any
	// unidentified counts what names no object, or could not be read.
	unidentified bool
	// Why a part cannot be compared.
	manifestProblem, valuesProblem string
}

func (r *Reader) openRevision(ctx context.Context, k Key, revision int) (opened, error) {
	s, found, err := r.record(ctx, k, revision, mark{})
	if err != nil {
		return opened{}, err
	}
	if !found {
		return opened{}, fmt.Errorf("revision %d: %w", revision, ErrMissing)
	}
	row, body := project(s, maxExpanded)
	out := opened{row: row, uid: string(s.mark.uid), documents: make(map[part][]manifests.Entry)}
	if row.Status == statusUnreadable || json.Unmarshal(body, &out.record) != nil {
		problem := fmt.Sprintf("Revision %d could not be read.", revision)
		out.row.Status, out.unidentified, out.manifestProblem, out.valuesProblem = statusUnreadable, true, problem, problem
		return out, nil
	}
	var documents manifests.Parser
	total := 0
	keep := func(document []byte, hook bool) {
		if ctx.Err() != nil || total > maxCompared {
			return
		}
		found, skipped, refused := documents.Read(document)
		out.unidentified = out.unidentified || skipped != 0
		if refused {
			out.manifestProblem = fmt.Sprintf("The manifest of revision %d is too large to compare.", revision)
		}
		for _, e := range found {
			if total++; total > maxCompared {
				out.manifestProblem = fmt.Sprintf("Revision %d has too many objects to compare.", revision)
				return
			}
			p := part{e.Object, hook}
			if out.documents[p] == nil {
				out.order = append(out.order, p)
			}
			out.documents[p] = append(out.documents[p], e)
		}
	}
	large, cut := manifests.Split(out.record.Manifest, func(document []byte) { keep(document, false) })
	for _, hook := range out.record.Hooks {
		before := len(out.order)
		more, short := manifests.Split(hook.Manifest, func(document []byte) { keep(document, true) })
		if len(out.order) == before+1 { // It is one object, with a name of its own.
			out.hooks = append(out.hooks, manifests.NewHook(hook.Kind, hook.Name, hook.Path, hook.Events, hook.Manifest))
			out.hookParts = append(out.hookParts, out.order[before])
		}
		large, cut = large+more, cut || short
	}
	if ctx.Err() != nil {
		return opened{}, ctx.Err()
	}
	if cut {
		out.manifestProblem = fmt.Sprintf("The manifest of revision %d is too large to compare.", revision)
	}
	out.unidentified = out.unidentified || large != 0 || out.manifestProblem != ""
	if len(out.record.Config) != 0 {
		decoder := json.NewDecoder(bytes.NewReader(out.record.Config))
		decoder.UseNumber()
		if decoder.Decode(&out.values) != nil {
			out.valuesProblem = fmt.Sprintf("The values of revision %d could not be read.", revision)
		}
	}
	return out, nil
}

// action admits few of these reads at a time: each holds the whole manifests that it reads.
func (r *Reader) action(ctx context.Context) (func(), error) {
	select {
	case r.actions <- struct{}{}:
		return func() { <-r.actions }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// Compare reads two stored revisions. A part of either that could not be judged closes both.
func (r *Reader) Compare(ctx context.Context, namespace, name string, from, to int) (Comparison, error) {
	done, err := r.action(ctx)
	if err != nil {
		return Comparison{}, err
	}
	defer done()
	k := Key{Namespace: namespace, Name: name}
	older, err := r.openRevision(ctx, k, from)
	if err != nil {
		return Comparison{}, err
	}
	newer, err := r.openRevision(ctx, k, to)
	if err != nil {
		return Comparison{}, err
	}
	return compareOpened(ctx, k, &older, &newer, nil)
}

func compareOpened(ctx context.Context, k Key, older, newer *opened, own *OwnNames) (Comparison, error) {
	m := manifests.Masker{Closed: older.unidentified || newer.unidentified}
	left := maxCompareFields
	out := Comparison{
		Key: k, From: older.row, To: newer.row, NotesDiffer: older.record.Info.Notes != newer.record.Info.Notes,
		Unidentified: older.unidentified || newer.unidentified, Own: own,
		ManifestProblem: older.manifestProblem, ValuesProblem: older.valuesProblem,
		Values: manifests.NewFieldList(maxCompareFields, &left),
	}
	if m.Closed {
		out.Withheld = withheldReason
	}
	if out.ManifestProblem == "" {
		out.ManifestProblem = newer.manifestProblem
	}
	if out.ValuesProblem == "" {
		out.ValuesProblem = newer.valuesProblem
	}
	if out.ValuesProblem == "" {
		manifests.CompareNames(&out.Values, ValueTold, older.values, newer.values)
	}
	if out.ManifestProblem == "" {
		out.compareManifests(ctx, m, older, newer, &left)
	}
	if ctx.Err() != nil {
		return Comparison{}, ctx.Err()
	}
	return out, nil
}

// OwnNames are places by their object, as Objects are.
type OwnNames struct {
	Count   int
	Objects []ObjectFields
	left    int
	// was is the name that an object has in the first release.
	was map[part]string
}

// add walks one object that both releases have.
func (n *OwnNames) add(m manifests.Masker, p part, out *manifests.FieldList, before, after []manifests.Entry) {
	own := ObjectFields{ObjectChange{part: p, Change: manifests.Differs, Was: n.was[p]}, manifests.NewFieldList(maxObjectFields, &n.left)}
	m.CompareSaid(out, &own.FieldList, p.Object, before, after)
	if count := len(own.Fields) + own.More; count != 0 {
		n.Count += count
		n.Objects = append(n.Objects, own)
	}
}

// Answer is as the objects of a comparison are.
func (n *OwnNames) Answer() map[string]any {
	return map[string]any{"count": n.Count, "objects": objectsOf(n.Objects)}
}

func objectsOf(objects []ObjectFields) []any {
	out := make([]any, len(objects))
	for i := range objects {
		o := &objects[i]
		fields := map[string]any{
			"change": o.Change, "hook": o.Hook, "apiVersion": o.APIVersion, "kind": o.Kind, "namespace": o.Namespace, "name": o.Name,
			"fields": o.List(), "moreFields": o.More,
		}
		if o.Was != "" {
			fields["was"] = o.Was
		}
		out[i] = fields
	}
	return out
}

func (c *Comparison) compareManifests(ctx context.Context, m manifests.Masker, older, newer *opened, left *int) {
	parts, was, renamed := slices.Clone(newer.order), make(map[part]part), make(map[part]bool)
	if c.Own == nil { // The pairs of two releases are made already.
		for place, former := range manifests.Renamed(older.hooks, newer.hooks) {
			p, old := newer.hookParts[place], older.hookParts[former]
			if renamed[old] = true; newer.hooks[place].Body == older.hooks[former].Body {
				parts = slices.DeleteFunc(parts, func(other part) bool { return other == p })
				continue
			}
			was[p] = old
		}
	}
	for _, p := range older.order {
		if newer.documents[p] == nil && !renamed[p] {
			parts = append(parts, p)
		}
	}
	slices.SortStableFunc(parts, func(a, b part) int { return a.Compare(b.Object) })
	objects := changes{}
	defer func() { c.Added, c.Removed, c.Differs = objects.Added, objects.Removed, objects.Differs }()
	for _, p := range parts {
		if ctx.Err() != nil {
			return
		}
		before, after := older.documents[p], newer.documents[p]
		item := ObjectFields{ObjectChange{part: p, Change: manifests.Differs}, manifests.NewFieldList(maxObjectFields, left)}
		if old, ok := was[p]; ok {
			item.Was, before = old.Name, called(older.documents[old], p.Name)
		}
		switch {
		case before == nil:
			item.Change = manifests.Added
		case after == nil:
			item.Change = manifests.Removed
		case manifests.Same(before, after):
			if c.Own != nil {
				c.Own.add(m, p, &item.FieldList, before, after)
			}
			continue
		default:
			if c.Own == nil {
				m.Compare(&item.FieldList, p.Object, before, after)
			} else {
				item.Was = c.Own.was[p]
				c.Own.add(m, p, &item.FieldList, before, after)
			}
		}
		if p.Hook {
			*c.Hooks.count(item.Change)++
		} else {
			*objects.count(item.Change)++
		}
		if len(c.Objects) == manifests.MaxObjects {
			c.MoreObjects++
			continue
		}
		c.Objects = append(c.Objects, item)
	}
}

// called answers the same documents under another name, so that the name itself is no difference.
func called(documents []manifests.Entry, name string) []manifests.Entry {
	out := slices.Clone(documents)
	for i, e := range out {
		metadata, _ := e.Fields["metadata"].(map[string]any)
		fields := maps.Clone(e.Fields)
		if metadata = maps.Clone(metadata); metadata != nil {
			metadata["name"] = name
			fields["metadata"] = metadata
		}
		out[i].Fields = fields
	}
	return out
}

// Masked is the stored manifest of one object of one revision.
type Masked struct {
	Key      Key
	Revision int
	Object   manifests.Object
	Hook     bool
	Text     string
	// Hidden counts the values and names that were replaced. Cut says that the text ends early.
	Hidden int
	Cut    bool
	// Withheld says why no value is told, when that is so.
	Withheld string
}

func (m Masked) Fields() map[string]any {
	return map[string]any{
		"metadata": map[string]any{"name": m.Key.Name, "namespace": m.Key.Namespace}, "revision": m.Revision,
		"apiVersion": m.Object.APIVersion, "kind": m.Object.Kind, "namespace": m.Object.Namespace, "name": m.Object.Name, "hook": m.Hook,
		"yaml": m.Text, "hidden": m.Hidden, "cut": m.Cut, "withheld": m.Withheld,
	}
}

// Manifest answers one object. It is written again from its fields, so no comment of a template is part of it.
func (r *Reader) Manifest(ctx context.Context, namespace, name string, revision int, object manifests.Object, hook bool) (Masked, error) {
	done, err := r.action(ctx)
	if err != nil {
		return Masked{}, err
	}
	defer done()
	k := Key{Namespace: namespace, Name: name}
	stored, err := r.openRevision(ctx, k, revision)
	if err != nil {
		return Masked{}, err
	}
	documents := stored.documents[part{object, hook}]
	if len(documents) == 0 {
		switch {
		case stored.row.Status == statusUnreadable:
			return Masked{}, ErrUnreadable
		case stored.manifestProblem != "":
			return Masked{}, ErrTooLarge
		}
		return Masked{}, fmt.Errorf("object: %w", ErrMissing)
	}
	m := manifests.Masker{Closed: stored.unidentified}
	out := Masked{Key: k, Revision: revision, Object: object, Hook: hook}
	if m.Closed {
		out.Withheld = withheldReason
	}
	var text bytes.Buffer
	for i, document := range documents {
		if ctx.Err() != nil {
			return Masked{}, ctx.Err()
		}
		body, err := yaml.Marshal(m.Mask(object, document.Fields, &out.Hidden))
		if err != nil {
			return Masked{}, errors.New("could not write the stored object")
		}
		if i != 0 {
			text.WriteString("---\n")
		}
		text.Write(body)
	}
	if out.Cut = text.Len() > maxAnswer; out.Cut {
		text.Truncate(bytes.LastIndexByte(text.Bytes()[:maxAnswer], '\n') + 1)
	}
	out.Text = text.String()
	return out, nil
}
