package operate

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"maps"
	"reflect"
	"slices"
	"strconv"
	"strings"

	"helm.sh/helm/v4/pkg/kube"
	release "helm.sh/helm/v4/pkg/release/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/cli-runtime/pkg/resource"
	"k8s.io/client-go/kubernetes/scheme"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// What a change does with an object.
const (
	create  = "create"
	change  = "change"
	same    = "same"
	remove  = "delete"
	keep    = "keep"
	gone    = "gone"
	unknown = "unknown"
)

const (
	managedBy        = "app.kubernetes.io/managed-by"
	releaseName      = "meta.helm.sh/release-name"
	releaseNamespace = "meta.helm.sh/release-namespace"
	lastApplied      = "kubectl.kubernetes.io/last-applied-configuration"
	rolloutRevision  = "deployment.kubernetes.io/revision"
)

// object is one object that a rollback touches, as the plan knows it.
type object struct {
	manifests.Object // with the namespace that it is in
	id               string
	// revision is the one that names it, for an uninstall.
	revision int
	gvr      schema.GroupVersionResource
	action   string
	// tried says that the API server answered what the change does.
	tried  bool
	reason string
	fields manifests.ThreeList

	// What the fence compares: which places the manifests state, and the digest of what was live there.
	declared *shape
	live     [sha256.Size]byte
	exists   bool
	who      identity

	target, former *resource.Info
	is, after      map[string]any
	// before is what the former manifest states, as the API server keeps it.
	before map[string]any
	// unseen says that a repair of it could not be tried, and that it is not as the manifest states it.
	unseen bool
	// scaled says what an autoscaler does with the number of Pods that this writes over its own.
	scaled string
	// beside is what a repair looks at to say what it leaves, and stays is that.
	beside *compared
	stays  manifests.ThreeList
}

// leaves says that a repair leaves something of the object as others made it.
func (o *object) leaves() bool {
	drifts := func(f manifests.ThreeField) bool { return f.Change == manifests.Drift }
	return len(o.stays.Fields)+o.stays.More != 0 || o.beside != nil && slices.ContainsFunc(o.fields.Fields, drifts)
}

func (o *object) name() string { return o.Kind + "/" + o.Name }

// ids answers how the objects of a manifest are named there. A manifest can leave out the namespace, and an object
// that was built from it never does.
type ids map[string]named

type named struct {
	id     string
	fields map[string]any
}

func place(kind schema.GroupKind, namespace, name string) string {
	return kind.String() + "/" + namespace + "/" + name
}

func placeOf(info *resource.Info) string {
	return place(info.Mapping.GroupVersionKind.GroupKind(), info.Namespace, info.Name)
}

func idsOf(manifest, namespace string) (ids, []manifests.Entry) {
	out := make(ids)
	var entries []manifests.Entry
	var parser manifests.Parser
	manifests.Exactly(manifest, func(document []byte) {
		found, _, _ := parser.Read(document)
		for _, e := range found {
			entries = append(entries, e)
			kind := schema.FromAPIVersionAndKind(e.APIVersion, e.Kind).GroupKind()
			it := named{e.ID(), e.Fields}
			if e.Namespace != "" {
				out[place(kind, e.Namespace, e.Name)] = it
				continue
			}
			out[place(kind, namespace, e.Name)], out[place(kind, "", e.Name)] = it, it
		}
	})
	return out, entries
}

func (all ids) fieldsOf(info *resource.Info) map[string]any {
	if info == nil {
		return nil
	}
	return all.of(info).fields
}

func (all ids) of(info *resource.Info) named {
	if it, ok := all[placeOf(info)]; ok {
		return it
	}
	gvk := info.Mapping.GroupVersionKind
	return named{id: gvk.Group + "/" + gvk.Kind + "/" + info.Namespace + "/" + info.Name}
}

func objectOf(info *resource.Info) manifests.Object {
	version, kind := info.Mapping.GroupVersionKind.ToAPIVersionAndKind()
	return manifests.Object{APIVersion: version, Kind: kind, Name: info.Name, Namespace: info.Namespace}
}

// build answers the objects of a manifest the way Helm does.
func build(client *kube.Client, manifest string, validate bool) (kube.ResourceList, error) {
	return client.Build(bytes.NewBufferString(manifest), validate)
}

// marked adds what Helm adds to every object before it applies it.
func marked(info *resource.Info, name, namespace string) {
	u, ok := info.Object.(*unstructured.Unstructured)
	if !ok {
		return
	}
	labels, notes := u.GetLabels(), u.GetAnnotations()
	if labels == nil {
		labels = make(map[string]string)
	}
	if notes == nil {
		notes = make(map[string]string)
	}
	labels[managedBy], notes[releaseName], notes[releaseNamespace] = "Helm", name, namespace
	u.SetLabels(labels)
	u.SetAnnotations(notes)
}

// read answers the live object, or nil when there is none.
func read(info *resource.Info) (map[string]any, error) {
	found, err := resource.NewHelper(info.Client, info.Mapping).Get(info.Namespace, info.Name)
	if err != nil {
		return nil, err
	}
	return plain(found)
}

func plain(object runtime.Object) (map[string]any, error) {
	body, err := json.Marshal(object)
	if err != nil {
		return nil, err
	}
	return numbers(body)
}

func numbers(body []byte) (map[string]any, error) {
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.UseNumber()
	var out map[string]any
	return out, decoder.Decode(&out)
}

// own answers an object without what the cluster writes itself, so that two states compare by what somebody asked for.
func own(fields map[string]any) map[string]any {
	if fields == nil {
		return nil
	}
	out := maps.Clone(fields)
	delete(out, "status")
	if metadata, ok := out["metadata"].(map[string]any); ok {
		metadata = maps.Clone(metadata)
		for _, name := range []string{"managedFields", "resourceVersion", "generation", "uid", "creationTimestamp", "selfLink"} {
			delete(metadata, name)
		}
		if notes, ok := metadata["annotations"].(map[string]any); ok {
			notes = maps.Clone(notes)
			delete(notes, lastApplied)
			delete(notes, rolloutRevision)
			metadata["annotations"] = notes
		}
		out["metadata"] = metadata
	}
	return out
}

// own does the same for an object of a kind that the cluster serves. Only where a kind has its status apart, as all built-in ones have,
// the API server drops it from what somebody writes. Elsewhere it is a field like any other, and a manifest can state it.
func (w *work) own(info *resource.Info, fields map[string]any) map[string]any {
	out := own(fields)
	if status, ok := fields["status"]; ok && w.keepsStatus(info.Mapping.GroupVersionKind) {
		out["status"] = status
	}
	return out
}

func compiledIn(kind schema.GroupVersionKind) bool { return scheme.Scheme.Recognizes(kind) }

func (w *work) keepsStatus(kind schema.GroupVersionKind) bool {
	if compiledIn(kind) {
		return false
	}
	client, err := w.dry.getter.ToDiscoveryClient()
	if err != nil {
		return false
	}
	served, err := client.ServerResourcesForGroupVersion(kind.GroupVersion().String()) // It is kept since the kinds were read.
	return err == nil && !slices.ContainsFunc(served.APIResources, func(r metav1.APIResource) bool {
		return r.Kind == kind.Kind && strings.HasSuffix(r.Name, "/status")
	})
}

// normal writes an object of a manifest as the API server would: 1000m is 1 there, and stringData is data. An
// object of a kind that is not built in stays as it is.
func normal(fields map[string]any) map[string]any {
	body, err := json.Marshal(fields)
	if err != nil {
		return fields
	}
	version, _ := fields["apiVersion"].(string)
	kind, _ := fields["kind"].(string)
	typed, err := scheme.Scheme.New(schema.FromAPIVersionAndKind(version, kind))
	if err != nil || json.Unmarshal(body, typed) != nil {
		return fields
	}
	out, err := plain(typed)
	if err != nil {
		return fields
	}
	out, _ = only(out, fields).(map[string]any)
	out["apiVersion"], out["kind"] = fields["apiVersion"], fields["kind"]
	if texts, ok := out["stringData"].(map[string]any); ok && kind == "Secret" {
		data, _ := out["data"].(map[string]any)
		data = maps.Clone(data)
		if data == nil {
			data = make(map[string]any)
		}
		for name, value := range texts {
			text, _ := value.(string)
			encoded, _ := json.Marshal([]byte(text)) // Bytes are base64 in JSON.
			data[name] = strings.Trim(string(encoded), `"`)
		}
		delete(out, "stringData")
		out["data"] = data
	}
	return own(out)
}

// only answers a value without the places that another one does not have. A typed object writes some fields that nobody
// stated, such as a target port of 0.
func only(value, stated any) any {
	switch want := stated.(type) {
	case map[string]any:
		have, ok := value.(map[string]any)
		if !ok {
			return value
		}
		out := make(map[string]any, len(want))
		for name := range want {
			if inner, ok := have[name]; ok {
				out[name] = only(inner, want[name])
			}
		}
		return out
	case []any:
		have, ok := value.([]any)
		if !ok || len(have) != len(want) {
			return value
		}
		out := make([]any, len(want))
		for i := range want {
			out[i] = only(have[i], want[i])
		}
		return out
	}
	return value
}

// guess answers what an object becomes when nobody could ask the API server: what is live, with what the target
// states, and without what only the former manifest stated.
func guess(live, former, target any) any {
	want, isMap := target.(map[string]any)
	have, alsoMap := live.(map[string]any)
	if !isMap || !alsoMap || have == nil {
		if have == nil && isMap {
			return target
		}
		if manifests.Holds(live, target) && target != nil {
			return live
		}
		return target
	}
	was, _ := former.(map[string]any)
	out := maps.Clone(have)
	for name := range was {
		if _, stays := want[name]; !stays {
			delete(out, name)
		}
	}
	for name, value := range want {
		if value == nil {
			continue
		}
		if held, ok := have[name]; ok {
			out[name] = guess(held, was[name], value)
		} else {
			out[name] = value
		}
	}
	return out
}

// shape is the places that a manifest states, without what it states there.
type shape struct {
	fields map[string]*shape
	// status says that the status of the kind is a field like any other.
	status bool
}

func shapeOf(values ...map[string]any) *shape {
	out := &shape{fields: make(map[string]*shape)}
	for _, value := range values {
		out.add(value)
	}
	return out
}

func (s *shape) add(value map[string]any) {
	for name, inner := range value {
		fields, isMap := inner.(map[string]any)
		held := s.fields[name]
		if held == nil {
			held = &shape{}
			s.fields[name] = held
		}
		if isMap && len(fields) != 0 {
			if held.fields == nil {
				held.fields = make(map[string]*shape)
			}
			held.add(fields)
		}
	}
}

func (s *shape) of(value any) any {
	fields, ok := value.(map[string]any)
	if !ok || s.fields == nil {
		return value
	}
	out := make(map[string]any, len(s.fields))
	for name, inner := range s.fields {
		if held, ok := fields[name]; ok {
			out[name] = inner.of(held)
		}
	}
	return out
}

// seen is the digest of a live object as far as the plan depends on it: its identity, whose it is, whether it is
// kept, and the places that a manifest states. What a controller writes beside them makes no plan old.
func (s *shape) seen(live map[string]any) [sha256.Size]byte {
	if live == nil {
		return [sha256.Size]byte{}
	}
	metadata, _ := live["metadata"].(map[string]any)
	notes, _ := metadata["annotations"].(map[string]any)
	fields := own(live)
	if status, ok := live["status"]; ok && s.status {
		fields["status"] = status
	}
	body, _ := json.Marshal([]any{
		metadata["uid"], metadata["deletionTimestamp"], notes[releaseName], notes[releaseNamespace], notes[kube.ResourcePolicyAnno], s.of(fields),
	})
	return sha256.Sum256(body)
}

func textIn(live map[string]any, group, name string) string {
	metadata, _ := live["metadata"].(map[string]any)
	texts, _ := metadata[group].(map[string]any)
	text, _ := texts[name].(string)
	return text
}

func kept(live map[string]any) bool {
	return textIn(live, "annotations", kube.ResourcePolicyAnno) == kube.KeepPolicy
}

// owner says whose a live object is: this release's, another one's by its name, or nobody's.
func owner(live map[string]any, name, namespace string) (other string, unowned bool) {
	of, in := textIn(live, "annotations", releaseName), textIn(live, "annotations", releaseNamespace)
	switch {
	case of == "" && in == "":
		return "", true
	case of != name || in != namespace:
		if in == "" {
			return of + " (no namespace)", false
		}
		if of == "" {
			of = "(no name)"
		}
		return in + "/" + of, false
	}
	return "", false
}

// notOwn says why a live object is not this release's, or nothing. Every change asks this. That a stored manifest names an
// object proves nothing: a person can have taken the marks away to keep it, or made one of their own with its name.
func notOwn(live map[string]any, key Key) string {
	other, unowned := owner(live, key.Name, key.Namespace)
	switch {
	case other != "":
		return "It belongs to release " + manifests.Clip(other, 320) + "."
	case unowned:
		return "It has no mark of this release."
	case textIn(live, "labels", managedBy) != "Helm":
		return "It has no label that says that Helm manages it."
	}
	return ""
}

// manager names the tool whose marks an object has.
func manager(live map[string]any) string {
	for _, mark := range toolMarks {
		if textIn(live, mark.group, mark.name) != "" {
			return mark.tool
		}
	}
	return ""
}

// try has the API server answer what applying an object would do, through the very code that applies it.
func (l *lane) try(former, target *resource.Info, options []kube.ClientUpdateOption) (map[string]any, error) {
	if _, err := applies(l.client, former, target, options); err != nil {
		return nil, err
	}
	return plain(target.Object)
}

// tryFirst is try for an object whose first read is held.
func (l *lane) tryFirst(former, target *resource.Info, options []kube.ClientUpdateOption) (map[string]any, error) {
	path := pathOf(target)
	defer l.lets(path)
	held := l.heldAt(path) != nil
	after, err := l.try(former, target, options)
	if !held || !refusedBy(err) {
		return after, err
	}
	l.lets(path)
	return l.try(former, target, options)
}

// applies creates or changes one object, as Helm does with each of many. An object that the former manifest does not
// have is compared with what is live, which Helm would do as well and write its name into a log.
func applies(with *kube.Client, former, target *resource.Info, options []kube.ClientUpdateOption) (*kube.Result, error) {
	if former == nil {
		live, err := resource.NewHelper(target.Client, target.Mapping).Get(target.Namespace, target.Name)
		if err == nil {
			former = &resource.Info{Client: target.Client, Mapping: target.Mapping, Namespace: target.Namespace, Name: target.Name, Object: live}
		} else if !apierrors.IsNotFound(err) {
			return nil, err
		}
	}
	var from kube.ResourceList
	if former != nil {
		from = kube.ResourceList{former}
	}
	return with.Update(from, kube.ResourceList{target}, options...)
}

func updateOptions(onServer, takesFields bool) []kube.ClientUpdateOption {
	return []kube.ClientUpdateOption{
		kube.ClientUpdateOptionServerSideApply(onServer, false), kube.ClientUpdateOptionThreeWayMergeForUnstructured(false),
		kube.ClientUpdateOptionUpgradeClientSideFieldManager(takesFields),
	}
}

// takesFields says whether Helm takes over the fields that a client-side apply of it owns, before it applies on the
// server.
func (w *work) takesFields() bool {
	return w.op == rollbacks || w.onServer && w.base.ApplyMethod != string(release.ApplyMethodServerSideApply)
}

func count(n int, one string) string {
	if n == 1 {
		return "1 " + one
	}
	return strconv.Itoa(n) + " " + one + "s"
}

// number picks the words for one or for many.
func number(n int, one, many string) string {
	if n == 1 {
		return one
	}
	return many
}

func names(objects []*object) []string {
	out := make([]string, len(objects))
	for i, o := range objects {
		out[i] = o.name()
	}
	return out
}

func idsFrom(objects []*object) []string {
	out := make([]string, len(objects))
	for i, o := range objects {
		out[i] = o.id
	}
	return out
}

func which(objects []*object, is func(*object) bool) []*object {
	return slices.DeleteFunc(slices.Clone(objects), func(o *object) bool { return !is(o) })
}

func equal(a, b map[string]any) bool { return reflect.DeepEqual(a, b) }

func inside(namespace string) manifests.Object { return manifests.Object{Namespace: namespace} }
