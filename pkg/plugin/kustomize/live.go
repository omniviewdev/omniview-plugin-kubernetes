package kustomize

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"maps"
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
	// Namespaces are the names of all of them.
	Namespaces(ctx context.Context) ([]string, error)
}

const (
	maxLive     = 500
	liveReads   = 8
	liveObject  = 10 * time.Second
	livePatient = 30 * time.Second
	// maxNamespaces is how many a person can choose from.
	maxNamespaces = 1000
)

// standing is what is known of an object of the files in the cluster.
type standing string

const (
	matches  standing = "matches"  // It has all that the files say, and nothing else but what the server writes.
	hasMore  standing = "more"     // It has all that the files say, and something that they do not.
	differs  standing = "differs"  // A field of the files is another one there.
	absent   standing = "absent"   // The cluster says that it is not there.
	newName  standing = "newName"  // The same, and its name is made of its content, so an earlier one can be there.
	denied   standing = "denied"   // The person may not read it.
	noLogin  standing = "noLogin"  // The cluster did not take the login.
	unserved standing = "unserved" // The cluster does not have this kind in this version.
	unread   standing = "unread"   // No usable answer, or no time for one.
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
	var objects []built
	out, err := inFolder(ctx, at.path, request{Do: askResult}, func(ctx context.Context, s *session, out *made) error {
		found, err := s.render(ctx, text("path"), task{Keep: true}, out)
		if err != nil || len(out.Problems) != 0 {
			return err
		}
		objects, err = decoded(found.Kept)
		return err
	})
	if err != nil || len(out.Problems) != 0 {
		return answered(out, err)
	}
	ctx, cancel := context.WithTimeout(ctx, livePatient)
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

func decoded(kept json.RawMessage) (out []built, err error) {
	decoder := json.NewDecoder(bytes.NewReader(kept))
	decoder.UseNumber()
	return out, decoder.Decode(&out)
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
	stated, live := manifests.Normal(b.Fields), numbered(found.Object)
	if live == nil {
		out.State = unread
		return out
	}
	if ref.whole {
		stated = homeless(stated)
	}
	live = manifests.Own(live)
	is, earlier := l.names.cut(live, false)
	list := differences(b, stated, is)
	out.Fields, out.More = list.fields, list.more
	if earlier {
		// An earlier name counts as another one here, and only where the files name the object.
		other, _ := l.names.cut(live, true)
		all := differences(b, stated, other)
		out.Renamed = len(all.fields)+all.more > len(list.fields)+list.more
	}
	extra := extras(b, stated, is, manifests.WritersOf(found.Object))
	switch {
	case len(out.Fields)+out.More != 0 || out.Renamed:
		out.State = differs
	case len(extra.fields)+extra.more != 0:
		out.State = hasMore
	default:
		out.State = matches
	}
	out.Fields, out.More = append(out.Fields, extra.fields...), out.More+extra.more
	return out
}

type fieldsFound struct {
	fields []any
	more   int
}

// differences are the places of the files that the cluster has otherwise. What only the cluster has is none.
func differences(b built, stated, is map[string]any) fieldsFound {
	left := maxObjectFields
	list := manifests.NewThreeList(maxObjectFields, &left)
	masker.CompareThree(&list, b.id(), stated, is, is)
	return foundIn(list)
}

// extras are what only the cluster has.
func extras(b built, stated, is map[string]any, writers []manifests.Writer) fieldsFound {
	left := maxObjectFields
	list := manifests.NewThreeList(maxObjectFields, &left)
	masker.CompareMore(&list, b.id(), stated, is, writers)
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
	fields, _ := l.names.cut(manifests.Own(numbered(live.Object)), false)
	if b.Fields = fields; fields == nil {
		out.fail(refusal(unread), ".")
		return
	}
	// A chart puts values into its labels, so those of a release are told as Helm's are.
	out.Object = textIn(b, manifests.Masker{Labels: !strings.HasPrefix(ownerOf(live), "Helm ")})
}

// ownerOf is what Flux, Argo CD or Helm wrote on an object to say that it is theirs.
func ownerOf(object *unstructured.Unstructured) string {
	if marks := manifests.MarksOf(object); len(marks) != 0 {
		tool := map[string]string{"flux": "Flux", "argo": "Argo CD"}[marks[0].Tool]
		return tool + " " + marks[0].Name
	}
	notes := object.GetAnnotations()
	if name := notes["meta.helm.sh/release-name"]; name != "" {
		return "Helm " + manifests.Clip(manifests.Plain(name[:min(len(name), 4*manifests.MaxText)]), manifests.MaxText)
	}
	return ""
}

// cutter takes the digests of generated names out of live objects, as hideDigests does out of the files.
type cutter struct {
	names *strings.Replacer
	stems map[string]bool
	// own are the texts of the files that look like a name with a digest, and are what somebody wrote.
	own map[string]bool
}

func newCutter(objects []built) cutter {
	var pairs []string
	stems := map[string]bool{}
	for _, b := range objects {
		if b.Full != "" {
			pairs = append(pairs, b.Full, b.Name)
			stems[b.Name] = stems[b.Name] || b.Generated
		}
	}
	own := map[string]bool{}
	var walk func(any)
	walk = func(value any) {
		switch v := value.(type) {
		case string:
			if digested.MatchString(v) {
				own[v] = true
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
		walk(b.Fields)
	}
	return cutter{strings.NewReplacer(longestFirst(pairs)...), stems, own}
}

// cut answers a copy, and whether it names an earlier content of a generated object. With apart that name stays another one.
func (c cutter) cut(fields map[string]any, apart bool) (map[string]any, bool) {
	earlier := false
	var walk func(any) any
	walk = func(value any) any {
		switch v := value.(type) {
		case string:
			if now := c.names.Replace(v); now != v {
				return now
			}
			parts := digested.FindStringSubmatch(v)
			if parts == nil || c.own[v] {
				return value
			}
			// Also one of a generator that the files do not have any more.
			if !c.stems[parts[1]] {
				return parts[1] + "-" + manifests.HiddenText
			}
			if earlier = true; apart {
				return parts[1] + "-" + manifests.HiddenText
			}
			return parts[1]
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
	if fields == nil {
		return nil, false
	}
	return walk(fields).(map[string]any), earlier
}

func numberIn(req resource.ActionRequest, name string) (int, error) {
	number, err := strconv.Atoi(cmp.Or(req.Input.Map[name].Int, "0"))
	if err != nil {
		return 0, resource.NewError("INVALID_REQUEST", "This is no number.")
	}
	return number, nil
}
