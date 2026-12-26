package kustomize

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"maps"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/util/validation"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
)

// Cluster is one login to one cluster. Objects are read by name alone, and nothing is followed or written.
type Cluster interface {
	Resolve(ctx context.Context, apiVersion, kind string) (cluster.Served, error)
	// Body asks the cluster for one whole object, in this version of its kind.
	Body(ctx context.Context, apiVersion string, ref cluster.Ref) (*unstructured.Unstructured, error)
	// Schema is what the cluster says of the fields of a kind.
	Schema(ctx context.Context, apiVersion, kind string) (KindSchema, error)
	// Namespaces are the names of all of them.
	Namespaces(ctx context.Context) ([]string, error)
}

// KindSchema is the schema of one kind. [] is an item of a list.
type KindSchema interface {
	// Lacks says whether the kind has no such field.
	Lacks(path []string) bool
	// Fills says that the server writes this value where nobody gives one.
	Fills(path []string, value any) bool
}

const (
	maxLive    = 500
	liveReads  = 8
	liveObject = 10 * time.Second
	// maxNamespaces is how many a person can choose from.
	maxNamespaces = 1000
)

// liveWithin is how long all of it takes, with the render. The host waits for half a minute, and what comes later is lost whole.
var liveWithin = 24 * time.Second

// standing is what is known of an object of the files in the cluster.
type standing string

const (
	matches  standing = "matches"  // It has all that the files say, and nothing else but what the server writes.
	differs  standing = "differs"  // A field of the files is another one there.
	absent   standing = "absent"   // The cluster says that it is not there.
	newName  standing = "newName"  // The same, and its name is made of its content, so an earlier one can be there.
	denied   standing = "denied"   // The person may not read it.
	noLogin  standing = "noLogin"  // The cluster did not take the login.
	unserved standing = "unserved" // The cluster does not have this kind in this version.
	unread   standing = "unread"   // No usable answer, or no time for one.
	// noSchema is one that has a field which may be a slip of the pen, and the cluster did not say what fields its kind has.
	noSchema standing = "unchecked"
)

// LiveObject is an object of the files, and what the cluster has in its place.
type LiveObject struct {
	Object
	State standing `json:"state"`
	// Owner is who says in the cluster that the object is theirs.
	Owner  string `json:"owner,omitempty"`
	Fields []any  `json:"fields"`
	More   int    `json:"more,omitempty"`
	// Renamed says that it uses an earlier content of a generated name. Its Pods start again with the new one.
	Renamed bool `json:"renamed,omitempty"`
}

// Live is how a cluster differs from what a kustomization renders. What only the cluster has is not in it: nobody can say
// whether that came from this folder.
type Live struct {
	// Objects are all but those that match.
	Objects []LiveObject `json:"objects"`
	Matches int          `json:"matches"`
	// More counts the objects that were not looked at.
	More int `json:"more,omitempty"`
	// Homeless counts the objects that need a namespace and name none. While nobody said which one, nothing was read.
	Homeless   int      `json:"homeless,omitempty"`
	Namespaces []string `json:"namespaces,omitempty"`
}

func actLive(ctx context.Context, added []string, from Cluster, req resource.ActionRequest) (map[string]any, error) {
	text := func(name string) string { return req.Input.Map[name].String }
	at, err := placeOf(placesOf(added), text("folder"))
	if err != nil {
		return nil, err
	}
	home := text("home")
	if home != "" && len(validation.IsDNS1123Label(home)) != 0 {
		return nil, resource.NewError("INVALID_REQUEST", "This is no name of a namespace.")
	}
	if at.wide {
		return tooWideAnswer(), nil
	}
	began := time.Now()
	var objects []built
	out, err := inFolder(ctx, at.path, request{Do: askResult}, func(ctx context.Context, s *session, out *made) error {
		found, err := s.render(ctx, text("path"), task{Keep: true, Whole: true}, out)
		if err != nil || len(out.Problems) != 0 {
			return err
		}
		objects, err = decoded(found.Kept)
		return err
	})
	if err != nil || len(out.Problems) != 0 {
		return answered(out, err)
	}
	ctx, cancel := context.WithDeadline(ctx, began.Add(liveWithin))
	defer cancel()
	l := &looking{from: from, home: home, names: newCutter(objects)}
	if req.Action == liveObjectAction {
		which, err := numberIn(req, "at")
		if err != nil {
			return nil, err
		}
		l.one(ctx, objects, Object{APIVersion: text("apiVersion"), Kind: text("kind"), Namespace: text("namespace"), Name: text("name"), File: text("file"), At: which}, &out)
		return answered(out, nil)
	}
	live, err := l.all(ctx, objects)
	out.Live = live
	return answered(out, err)
}

func decoded(kept json.RawMessage) (out []built, err error) { return out, decodeNumbers(kept, &out) }

// decodeNumbers keeps the numbers as they were written.
func decodeNumbers(body []byte, into any) error {
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.UseNumber()
	return decoder.Decode(into)
}

type looking struct {
	from  Cluster
	home  string
	names cutter
}

// liveRef is where the cluster would have an object.
type liveRef struct {
	cluster.Ref
	state standing // when it cannot be looked at
	// homeless says that it needs a namespace, and that neither the files nor the person name one.
	homeless bool
	// whole says that the kind is of the whole cluster. Kustomize can write a namespace into it, and the server drops that.
	whole bool
}

func (l *looking) locate(ctx context.Context, b built) liveRef {
	served, err := l.from.Resolve(ctx, b.APIVersion, b.Kind)
	if err != nil {
		return liveRef{state: whyNoAnswer(err)}
	}
	ref := liveRef{Ref: cluster.Ref{Kind: served.Kind, Name: cmp.Or(b.Full, b.Name)}}
	if served.Namespaced {
		ref.Namespace = cmp.Or(b.Namespace, l.home)
		ref.homeless = ref.Namespace == ""
	}
	ref.whole = !served.Namespaced
	return ref
}

func (l *looking) all(ctx context.Context, objects []built) (*Live, error) {
	out := &Live{Objects: []LiveObject{}, More: max(0, len(objects)-maxLive)}
	objects = objects[:min(len(objects), maxLive)]
	refs := make([]liveRef, len(objects))
	for i, b := range objects {
		if refs[i] = l.locate(ctx, b); refs[i].homeless {
			out.Homeless++
		}
	}
	if out.Homeless != 0 {
		names, err := l.from.Namespaces(ctx)
		if err == nil { // Who may not list them types one.
			slices.Sort(names)
			out.Namespaces = names[:min(len(names), maxNamespaces)]
		}
		return out, nil
	}
	found := make([]LiveObject, len(objects))
	next := make(chan int)
	var workers sync.WaitGroup
	for range min(liveReads, len(objects)) {
		workers.Go(func() {
			for i := range next {
				found[i] = l.look(ctx, objects[i], refs[i])
			}
		})
	}
	for i := range objects {
		next <- i // A worker always takes it: a read ends with its context.
	}
	close(next)
	workers.Wait()
	if errors.Is(ctx.Err(), context.Canceled) {
		return nil, ctx.Err()
	}
	left := maxFields
	for _, one := range found {
		if one.State == matches {
			out.Matches++
			continue
		}
		if over := len(one.Fields) - left; over > 0 {
			one.Fields, one.More = one.Fields[:left], one.More+over
		}
		left -= len(one.Fields)
		out.Objects = append(out.Objects, one)
	}
	return out, nil
}

func (l *looking) read(ctx context.Context, b built, ref liveRef) (*unstructured.Unstructured, standing) {
	if ref.state != "" {
		return nil, ref.state
	}
	ctx, cancel := context.WithTimeout(ctx, liveObject)
	defer cancel()
	found, err := l.from.Body(ctx, b.APIVersion, ref.Ref)
	switch {
	case cluster.Missing(err, schema.GroupResource{Group: ref.Group, Resource: ref.Resource}, ref.Name):
		if b.Generated {
			return nil, newName
		}
		return nil, absent
	case err != nil:
		return nil, whyNoAnswer(err)
	}
	return found, ""
}

func whyNoAnswer(err error) standing {
	switch {
	case errors.Is(err, cluster.ErrNotServed):
		return unserved
	case apierrors.IsForbidden(err):
		return denied
	case apierrors.IsUnauthorized(err):
		return noLogin
	}
	return unread
}

// look compares one object with the live one of its name.
func (l *looking) look(ctx context.Context, b built, ref liveRef) LiveObject {
	out := LiveObject{Object: b.Object, Fields: []any{}}
	found, why := l.read(ctx, b, ref)
	if why != "" {
		out.State = why
		return out
	}
	out.Owner = ownerOf(found)
	tells := maskerOf(found)
	said := manifests.Normal(b.whole()) // With every name as it is: this is what a match is judged by.
	b.Fields, _ = l.names.cut(b.whole(), true)
	stated, live := manifests.Normal(b.Fields), numbered(found.Object)
	if live == nil {
		out.State = unread
		return out
	}
	if ref.whole {
		said, stated, b.Fields = homeless(said), homeless(stated), homeless(b.Fields)
	}
	live = manifests.Own(live)
	slips, unlisted, checked := l.slips(ctx, b, stated, live)
	// The names are judged as they are, letter by letter. How a difference is written is a matter of the view below, which cannot make a match of it.
	if manifests.Explained(b.id(), said, live, l.defaultsOf(ctx, b)) {
		switch out.Fields, out.More = slips, unlisted; {
		case len(slips) != 0:
			out.State = differs
		case !checked:
			out.State = noSchema
		default:
			out.State = matches
		}
		return out
	}
	out.State = differs
	is, earlier := l.names.cut(live, false)
	list := differences(tells, b, stated, is)
	out.Fields, out.More = list.fields, list.more
	if earlier {
		// Such a name counts as another one here, and only where the files name the object.
		whole, _ := l.names.cut(live, true)
		all := differences(tells, b, stated, whole)
		out.Renamed = len(all.fields)+all.more > len(list.fields)+list.more
	}
	applied := manifests.LastApplied(found.Object)
	if applied != nil {
		applied, _ = l.names.cut(applied, false)
	}
	extra := extras(tells, b, stated, is, applied, manifests.WritersOf(found.Object), l.defaultsOf(ctx, b))
	if len(out.Fields)+out.More+len(extra.fields)+extra.more == 0 && !out.Renamed {
		// Nobody can say what it is.
		extra.fields = append(extra.fields, map[string]any{"path": "*", "change": manifests.HasMore, "hidden": true})
	}
	out.Fields, out.More = append(append(slips, out.Fields...), extra.fields...), out.More+extra.more+unlisted
	return out
}

type fieldsFound struct {
	fields []any
	more   int
}

// differences are the places of the files that the cluster has otherwise. What only the cluster has is none.
func differences(masker manifests.Masker, b built, stated, is map[string]any) fieldsFound {
	left := maxObjectFields
	list := manifests.NewThreeList(maxObjectFields, &left)
	masker.CompareThree(&list, b.id(), stated, is, is)
	return foundIn(list)
}

// extras are what only the cluster has.
func extras(masker manifests.Masker, b built, stated, is, applied map[string]any, writers []manifests.Writer, defaults manifests.Defaults) fieldsFound {
	left := maxObjectFields
	list := manifests.NewThreeList(maxObjectFields, &left)
	masker.CompareMore(&list, b.id(), stated, is, applied, writers, defaults)
	return foundIn(list)
}

// homeless is an object without its namespace.
func homeless(object map[string]any) map[string]any {
	metadata, _ := object["metadata"].(map[string]any)
	if metadata["namespace"] == nil {
		return object
	}
	object, metadata = maps.Clone(object), maps.Clone(metadata)
	delete(metadata, "namespace")
	object["metadata"] = metadata
	return object
}

func foundIn(list manifests.ThreeList) fieldsFound {
	out := fieldsFound{fields: make([]any, 0, len(list.Fields)), more: list.More}
	for _, f := range list.Fields {
		field := map[string]any{"path": f.Path, "change": "changed", "hidden": f.Hidden || f.Whole}
		switch {
		case f.Change != manifests.Drift && f.Change != manifests.Changes:
			field["change"] = f.Change
		case f.Lacks:
			field["change"] = manifests.Removed
		}
		if f.Stored != nil {
			field["from"] = *f.Stored
		}
		if f.Live != nil {
			field["to"] = *f.Live
		}
		if f.Unsure {
			field["unsure"] = true
		}
		if f.By != "" {
			field["by"] = f.By
		}
		out.fields = append(out.fields, field)
	}
	return out
}

// numbered has the numbers of an object as those of the files are: as they were written.
func numbered(object map[string]any) (out map[string]any) {
	body, err := json.Marshal(object)
	if err != nil {
		return nil
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.UseNumber()
	if decoder.Decode(&out) != nil {
		return nil
	}
	return out
}

// one answers the live object in the place of one of the files. Its secrets are hidden, and so are the digests of names.
func (l *looking) one(ctx context.Context, objects []built, wanted Object, out *made) {
	found := slices.DeleteFunc(slices.Clone(objects), func(b built) bool { return !b.is(wanted) })
	if len(found) != 1 {
		why := missing
		if len(found) > 1 {
			why = ambiguous
		}
		out.fail(why, ".")
		return
	}
	b := found[0]
	ref := l.locate(ctx, b)
	if ref.homeless {
		out.fail(refusal(unread), ".")
		return
	}
	live, why := l.read(ctx, b, ref)
	if why != "" {
		out.fail(refusal(why), ".")
		return
	}
	b.Fields, _ = l.names.cut(b.whole(), true)
	stated, files := manifests.Normal(b.Fields), textIn(b, masker)
	if ref.whole {
		stated = homeless(stated)
	}
	fields, _ := l.names.cut(manifests.Own(numbered(live.Object)), true)
	if fields == nil {
		out.fail(refusal(unread), ".")
		return
	}
	defaults := 0
	b.Fields, defaults = manifests.WithoutDefaults(b.id(), stated, fields, l.defaultsOf(ctx, b))
	if out.Object = textIn(b, maskerOf(live)); out.Object != nil {
		if out.Object.Defaults = defaults; files != nil {
			out.Object.Files = files.Text
		}
	}
}

// maskerOf says what is told of a live object. A chart puts values into its labels, so those of a release are told as Helm's are.
func maskerOf(object *unstructured.Unstructured) manifests.Masker {
	_, ofHelm := object.GetAnnotations()[helmRelease]
	return manifests.Masker{Labels: !ofHelm}
}

const helmRelease = "meta.helm.sh/release-name"

// ownerOf is what Flux, Argo CD or Helm wrote on an object to say that it is theirs.
func ownerOf(object *unstructured.Unstructured) string {
	if marks := manifests.MarksOf(object); len(marks) != 0 {
		tool := map[string]string{"flux": "Flux", "argo": "Argo CD"}[marks[0].Tool]
		return tool + " " + marks[0].Name
	}
	notes := object.GetAnnotations()
	if name := notes[helmRelease]; name != "" {
		return "Helm " + manifests.Clip(manifests.Plain(name[:min(len(name), 4*manifests.MaxText)]), manifests.MaxText)
	}
	return ""
}

// cutter shortens the digests of generated names, in the files and in live objects alike. What is left says that there was one, and which
// where the files have several of one name, so that no two names become the same.
type cutter struct {
	names *strings.Replacer
	// stems are the names of the files that have a digest, without it, and how many digests each has.
	stems map[string]int
	// own are the names in the files that look like one with a digest, and are what somebody wrote.
	own map[string]bool
	// inside is one of the stems with a digest anywhere in a text, such as an address. It is nil without stems.
	inside *regexp.Regexp
}

func newCutter(objects []built) cutter {
	digests := map[string][]string{}
	for _, b := range objects {
		if parts := digested.FindStringSubmatch(b.Full); parts != nil && !slices.Contains(digests[parts[1]], b.Full) {
			digests[parts[1]] = append(digests[parts[1]], b.Full)
		}
	}
	var pairs []string
	c := cutter{stems: map[string]int{}, own: map[string]bool{}}
	for stem, all := range digests {
		c.stems[stem] = len(all)
		for i, full := range all {
			mark := manifests.ByContent
			if len(all) > 1 {
				mark = manifests.ByContentOf(i + 1)
			}
			pairs = append(pairs, full, stem+mark)
		}
	}
	c.names = strings.NewReplacer(longestFirst(pairs)...)
	if len(digests) != 0 {
		stems := slices.SortedFunc(maps.Keys(digests), func(a, b string) int { return cmp.Or(len(b)-len(a), strings.Compare(a, b)) })
		for i := range stems {
			stems[i] = regexp.QuoteMeta(stems[i])
		}
		c.inside = regexp.MustCompile(`(` + strings.Join(stems, "|") + `)-[2456789bcdfghkmt]{10}\b`)
	}
	var walk func(any)
	walk = func(value any) {
		switch v := value.(type) {
		case string:
			text := c.names.Replace(v)
			if digested.MatchString(text) {
				c.own[text] = true
			}
			if c.inside != nil {
				for _, name := range c.inside.FindAllString(text, -1) {
					c.own[name] = true
				}
			}
		case []any:
			for _, inner := range v {
				walk(inner)
			}
		case map[string]any:
			for _, inner := range v {
				walk(inner)
			}
		}
	}
	for _, b := range objects {
		walk(b.whole())
	}
	return c
}

func (b built) whole() map[string]any {
	if b.Whole != nil {
		return b.Whole
	}
	return b.Fields
}

// cut answers a copy, and whether it names another content of an object of the files. Without apart that name counts as the one of the files.
func (c cutter) cut(fields map[string]any, apart bool) (map[string]any, bool) {
	if fields == nil {
		return nil, false
	}
	other := false
	var walk func(any) any
	walk = func(value any) any {
		switch v := value.(type) {
		case string:
			text := c.names.Replace(v)
			if c.own[text] {
				return text
			}
			if parts := digested.FindStringSubmatch(text); parts != nil && c.stems[parts[1]] == 1 {
				if other = true; !apart {
					return parts[1] + manifests.ByContent
				}
			}
			if c.inside != nil {
				text = c.inside.ReplaceAllStringFunc(text, func(name string) string {
					if c.own[name] {
						return name
					}
					return name[:len(name)-11] + manifests.ByOther
				})
			}
			if parts := digested.FindStringSubmatch(text); parts != nil { // Of a generator that the files do not have.
				return parts[1] + manifests.ByOther
			}
			return text
		case []any:
			out := make([]any, len(v))
			for i := range v {
				out[i] = walk(v[i])
			}
			return out
		case map[string]any:
			out := make(map[string]any, len(v))
			for name := range v {
				out[name] = walk(v[name])
			}
			return out
		}
		return value
	}
	return walk(fields).(map[string]any), other
}

func numberIn(req resource.ActionRequest, name string) (int, error) {
	number, err := strconv.Atoi(cmp.Or(req.Input.Map[name].Int, "0"))
	if err != nil {
		return 0, resource.NewError("INVALID_REQUEST", "This is no number.")
	}
	return number, nil
}

// defaultsOf reads the schema only when there is a field to ask about.
func (l *looking) defaultsOf(ctx context.Context, b built) manifests.Defaults {
	read := sync.OnceValues(func() (KindSchema, error) { return l.from.Schema(ctx, b.APIVersion, b.Kind) })
	return func(path []string, value any) bool {
		kind, err := read()
		return err == nil && kind.Fills(path, value)
	}
}

// slip is a field of the files that the live object does not have at all.
type slip struct {
	// path is where it is by the schema, and told how the page says it.
	path []string
	told string
	// lost says that nothing else here saw it: it is no field of the kind that this program knows, and it holds something.
	lost bool
}

// slips are the fields that the kind does not know. A server drops them without a word, so that they look like nothing. Only the schema of
// the cluster can say it: this program can be older or newer. Without one, checked is false when there is a field to ask about.
func (l *looking) slips(ctx context.Context, b built, stated, live map[string]any) (fields []any, more int, checked bool) {
	fields = []any{}
	var found []slip
	findSlips(slip{}, b.Fields, stated, live, &found)
	if b.Kind == "Secret" && b.APIVersion == "v1" {
		found = slices.DeleteFunc(found, func(s slip) bool { return s.path[0] == "stringData" })
	}
	if len(found) == 0 {
		return fields, 0, true
	}
	kind, err := l.from.Schema(ctx, b.APIVersion, b.Kind)
	if err != nil {
		return fields, 0, !slices.ContainsFunc(found, func(s slip) bool { return s.lost })
	}
	for _, s := range found {
		switch {
		case !kind.Lacks(s.path):
		case len(fields) == maxObjectFields:
			more++
		default:
			fields = append(fields, map[string]any{"path": s.told, "change": "unknown", "hidden": true})
		}
	}
	return fields, more, true
}

func findSlips(at slip, files, known, live any, out *[]slip) {
	switch v := files.(type) {
	case map[string]any:
		have, ok := live.(map[string]any)
		if !ok {
			return
		}
		kept, _ := known.(map[string]any)
		for _, name := range manifests.SortedNames(v) {
			label := name
			if !manifests.Tellable(name) {
				label = "*"
			}
			next := slip{path: append(slices.Clone(at.path), name), told: strings.TrimPrefix(at.told+"."+label, ".")}
			if value, there := have[name]; there {
				findSlips(next, v[name], kept[name], value, out)
			} else if v[name] != nil {
				_, stays := kept[name]
				next.lost = !stays && !empty(v[name])
				*out = append(*out, next)
			}
		}
	case []any:
		have, _ := live.([]any)
		kept, _ := known.([]any)
		for i, item := range v {
			label, place := strconv.Itoa(i), i
			if name := nameIn(item); name != "" {
				if place = slices.IndexFunc(have, func(other any) bool { return nameIn(other) == name }); manifests.Tellable(name) {
					label = name
				}
			}
			if place < 0 || place >= len(have) {
				continue
			}
			var former any
			if i < len(kept) {
				former = kept[i]
			}
			findSlips(slip{path: append(slices.Clone(at.path), "[]"), told: at.told + "[" + label + "]"}, item, former, have[place], out)
		}
	}
}

func nameIn(item any) string {
	fields, _ := item.(map[string]any)
	name, _ := fields["name"].(string)
	return name
}

// empty is a value that a server leaves out of a field that it knows.
func empty(value any) bool {
	switch v := value.(type) {
	case bool:
		return !v
	case string:
		return v == ""
	case json.Number:
		return v.String() == "0"
	case []any:
		return len(v) == 0
	case map[string]any:
		return len(v) == 0
	}
	return value == nil
}
