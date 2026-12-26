package operate

import (
	"cmp"
	"context"
	"encoding/json"
	"maps"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"helm.sh/helm/v4/pkg/kube"
	release "helm.sh/helm/v4/pkg/release/v1"
	scaling "k8s.io/api/autoscaling/v2"
	core "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/cli-runtime/pkg/resource"
	autoscaling "k8s.io/client-go/kubernetes/typed/autoscaling/v2"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/way"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

const (
	// comparesWithin is the time for a comparison. What has no answer by then is not known.
	comparesWithin = 45 * time.Second
	// maxLiveFields is how many places that differ are told of all objects, and maxLiveObjects of how many objects.
	maxLiveFields  = 1000
	maxLiveOf      = 50
	maxLiveObjects = 200
	maxScalers     = 500
	maxReads       = 3
)

// What a stored object is in the cluster.
const (
	asStored = "same"
	absent   = "missing"
	taken    = "taken"  // by another release
	unsure   = "unsure" // as it was stored, with more that nobody can explain
)

// writtenThere are the annotations that Kubernetes writes on storage when it binds it.
var writtenThere = []string{"pv.kubernetes.io/bind-completed", "pv.kubernetes.io/bound-by-controller", "pv.kubernetes.io/provisioned-by", "volume.kubernetes.io/selected-node", "volume.kubernetes.io/storage-provisioner", "volume.beta.kubernetes.io/storage-provisioner"}

// compared is one object of a revision, beside what is live.
type compared struct {
	manifests.Object
	id, state, reason, needs string
	// dry is how far the API server went along with storing it again: tried, owned (other programs own the fields), refused, or untried.
	dry    string
	fields manifests.ThreeList

	info *resource.Info
	// former is the object as the newest revision states it, which Helm compares with. It is nil when that has none.
	former    *resource.Info
	stated    map[string]any
	is, after map[string]any
	// now is what is live, without what the cluster writes itself.
	now map[string]any
	// alone is what the API server makes of the stated object, without anything that is live now. It is nil when it did not say.
	alone map[string]any
	// holder is the program for whom the server refused the dry run, in the words of the server.
	holder string
	// gathered says that Kubernetes writes the rules of this ClusterRole. They are no difference, but a rollback can state them.
	gathered bool
	// scaled says that an autoscaler sets the number of its Pods.
	scaled bool
}

// CompareLive says where the objects of a stored revision are not as it states them. It asks the API server by a dry run
// what storing them again would change, and what they would be with nothing added, and changes nothing.
func (o *Operations) CompareLive(ctx context.Context, from host.Connection, key Key, revision int, storage string) (answer map[string]any, err error) {
	err = within(ctx, from, func(ctx context.Context, access way.Looking) error {
		ends, cancel := context.WithTimeout(ctx, comparesWithin)
		defer cancel()
		w := &work{ctx: ends, from: access, key: key, op: rollbacks, Options: Options{To: revision, Storage: storage}}
		if err := w.open(); err != nil {
			return err
		}
		defer context.AfterFunc(ends, func() { w.dry.close(ends.Err()) })()
		if w.target == nil {
			return notReadable(revision)
		}
		w.base, w.onServer = w.target, w.target.ApplyMethod == string(release.ApplyMethodServerSideApply)
		all, err := w.comparable()
		if err != nil {
			return err
		}
		scalers := &scalers{w: w}
		_ = each(ends, len(all), func(i int) { w.sees(all[i], scalers) }) // What was not reached has no state, which says so.
		if ctx.Err() != nil {
			return ctx.Err()
		}
		answer = liveAnswer(all, revision)
		answer["repair"] = w.repairs(all)
		return nil
	})
	return answer, err
}

func notReadable(revision int) error {
	return sdk.NewError("UNAVAILABLE", "Revision "+strconv.Itoa(revision)+" could not be read.")
}

// What a rollback to the compared revision would do with the objects, as far as its own dry runs said it.
const (
	repairChanges = "changes"
	repairNothing = "nothing"
	// repairScaled: it only writes a number of Pods that an autoscaler sets again.
	repairScaled = "scaled"
)

// does answers what the dry run of the rollback said of one object, or nothing when there was none.
func (c *compared) does() string {
	switch {
	case c.dry != "tried":
		return ""
	case equal(c.after, c.now):
		return repairNothing
	case c.scaled && equal(numbered(c.after, nil), numbered(c.now, nil)):
		return repairScaled
	}
	return repairChanges
}

// repairs answers the same of all objects. One that is as the server makes it of the manifest needs no dry run. With another newest
// revision the rollback also deletes what only that one has, so it is never known to do nothing.
func (w *work) repairs(all []*compared) string {
	known, sum := w.headMark.revision == w.To, repairNothing
	for _, c := range all {
		switch does := c.does(); {
		case does == repairChanges:
			return does
		case does == repairScaled:
			sum = does
		case does == "" && (c.state != asStored || c.dry != "" || c.now == nil):
			known = false
		}
	}
	if known {
		return sum
	}
	return ""
}

// comparable has the objects of the revision, the way Helm reads them. Those of a kind that the cluster does not serve
// stay unknown, and do not keep it from reading the others.
func (w *work) comparable() ([]*compared, error) {
	if all := show(w.target.Manifest); all.odd || all.large != "" {
		return nil, sdk.NewError("UNSUPPORTED", "The manifest of revision "+strconv.Itoa(w.To)+" cannot be compared: a part of it cannot be shown.")
	}
	mapper, err := w.dry.getter.ToRESTMapper()
	if err != nil {
		return nil, err
	}
	stated, entries := idsOf(w.target.Manifest, w.key.Namespace)
	if len(entries) > manifests.MaxObjects {
		return nil, sdk.NewError("RESOURCE_LIMIT", "The revision has more than "+strconv.Itoa(manifests.MaxObjects)+" objects. Use the Helm client.")
	}
	infos, unserved, err := w.served(mapper, entries, w.To)
	if err != nil {
		return nil, err
	}
	out := make([]*compared, 0, len(entries))
	for _, e := range unserved {
		out = append(out, &compared{Object: e.Object, id: e.ID(), state: unknown, reason: "The cluster does not serve " + manifests.Clip(e.APIVersion+" "+e.Kind, 200) + "."})
	}
	former := infos
	if w.headMark.revision != w.To && w.head != nil {
		_, entries := idsOf(w.head.Manifest, w.key.Namespace)
		if former, _, err = w.served(mapper, entries, w.headMark.revision); err != nil {
			return nil, err
		}
	}
	for _, info := range infos {
		it := stated.of(info)
		out = append(out, &compared{Object: objectOf(info), id: it.id, info: info, former: former.Get(info), stated: w.stated(info, it.fields)})
	}
	return out, nil
}

// served builds the objects of a manifest whose kind the cluster serves, and answers the others.
func (w *work) served(mapper meta.RESTMapper, entries []manifests.Entry, revision int) (infos kube.ResourceList, unserved []manifests.Entry, err error) {
	var served strings.Builder
	for _, e := range entries {
		kind := gvkOf(e.APIVersion, e.Kind)
		if _, err := mapper.RESTMapping(kind.GroupKind(), kind.Version); err == nil {
			body, err := json.Marshal(e.Fields)
			if err != nil {
				return nil, nil, err
			}
			served.WriteString("---\n")
			served.Write(body)
			served.WriteByte('\n')
			continue
		} else if !noMatch(err) {
			return nil, nil, err
		}
		unserved = append(unserved, e)
	}
	if infos, err = build(w.dry.client, served.String(), false); err != nil {
		if told := explain(err, "the objects of the release"); told.away {
			return nil, nil, err
		}
		return nil, nil, sdk.NewError("UNSUPPORTED", "Helm cannot read the manifest of revision "+strconv.Itoa(revision)+".")
	}
	return infos, unserved, nil
}

// stated is an object as Helm stored it: a manifest leaves out what Helm and the cluster always add.
func (w *work) stated(info *resource.Info, fields map[string]any) map[string]any {
	out := w.own(info, normal(fields))
	metadata := metadataIn(out)
	if info.Namespace != "" {
		metadata["namespace"] = info.Namespace
	}
	for field, marks := range map[string]map[string]string{"labels": {managedBy: "Helm"}, "annotations": {releaseName: w.key.Name, releaseNamespace: w.key.Namespace}} {
		all, _ := metadata[field].(map[string]any)
		all = maps.Clone(all)
		if all == nil {
			all = make(map[string]any)
		}
		for name, value := range marks {
			all[name] = value
		}
		metadata[field] = all
	}
	if kind := info.Mapping.GroupVersionKind; kind.Group == "" && kind.Kind == "Secret" && out["type"] == nil {
		out["type"] = "Opaque"
	}
	return out
}

func metadataIn(object map[string]any) map[string]any {
	metadata, _ := object["metadata"].(map[string]any)
	if metadata == nil {
		metadata = make(map[string]any)
		object["metadata"] = metadata
	}
	return metadata
}

// sees reads one object. Only when it is not as it was stated the API server is asked what storing it would change, and only
// when there is more than was stated, what the stated object would be alone.
func (w *work) sees(c *compared, by *scalers) {
	if c.info == nil {
		return
	}
	at := whereIs(&object{Object: c.Object, gvr: c.info.Mapping.Resource})
	live, err := read(c.info)
	switch {
	case apierrors.IsNotFound(err):
		c.state = absent
		return
	case err != nil:
		told := explain(err, at)
		if c.state, c.reason = unknown, told.text; told.denied {
			c.needs = "get " + at
		}
		return
	}
	other, _ := owner(live, w.key.Name, w.key.Namespace)
	if c.state = asStored; other != "" {
		c.state, c.reason = taken, "It belongs to release "+manifests.Clip(other, 320)+" now."
		return
	}
	is := w.own(c.info, live)
	c.is, c.now = live, is
	c.aggregates(is)
	if equal(is, c.stated) && !c.gathered {
		return
	}
	c.scaled = by.scale(c, is)
	if c.alone, err = w.alone(c, live); err != nil {
		told := explain(err, at)
		if c.reason = told.text; told.denied {
			c.needs = "update " + at
		}
	}
	c.after = is
	if c.alone != nil && equal(is, c.alone) && !c.gathered {
		return
	}
	// What a repair does is not worked out here. Helm itself says it, by the way that a rollback takes.
	target := &resource.Info{Client: c.info.Client, Mapping: c.info.Mapping, Namespace: c.info.Namespace, Name: c.info.Name, Object: c.info.Object.DeepCopyObject()}
	marked(target, w.key.Name, w.key.Namespace)
	after, err := w.dry.try(c.former, target, updateOptions(w.onServer, w.takesFields()))
	if c.dry = "tried"; err != nil {
		told := explain(err, at)
		switch c.dry = "refused"; {
		case told.untried, told.denied:
			c.dry = "untried"
		case told.holder != "":
			c.dry, c.holder = "owned", told.holder
		}
		if c.reason = told.text; told.denied {
			c.needs = "patch " + at
		}
		after, _ = guess(is, c.stated, c.stated).(map[string]any)
	}
	c.after = w.own(c.info, after)
}

// alone asks by a dry run what replacing the live object with the stated one would leave: the defaults and what webhooks add, and
// nothing that somebody else put there. What cannot be changed after an object was made cannot have been added either.
//
// The answer does not depend on what is live, but the server takes the question for one version of the object only. A controller that
// writes its status between the read and the question makes that an old one, as it does with each new workload. So then the version is
// read once more.
func (w *work) alone(c *compared, live map[string]any) (map[string]any, error) {
	for asked := 1; ; asked++ {
		out, err := w.replaced(c, live)
		if !apierrors.IsConflict(err) || asked == maxReads {
			return out, err
		}
		again, unread := read(c.info)
		if unread != nil || identityOf(again).uid != identityOf(live).uid {
			return nil, err
		}
		live = again
	}
}

func (w *work) replaced(c *compared, live map[string]any) (map[string]any, error) {
	body := maps.Clone(c.stated)
	metadata, now := maps.Clone(metadataIn(body)), metadataIn(live)
	metadata["name"], metadata["uid"], metadata["resourceVersion"] = c.info.Name, now["uid"], now["resourceVersion"]
	body["metadata"] = metadata
	keep := func(path ...string) {
		if value, ok, _ := unstructured.NestedFieldNoCopy(live, path...); ok {
			at := body
			for _, name := range path[:len(path)-1] {
				inside, _ := at[name].(map[string]any)
				inside = maps.Clone(inside)
				if inside == nil {
					inside = make(map[string]any)
				}
				at[name], at = inside, inside
			}
			at[path[len(path)-1]] = value
		}
	}
	switch kind := c.info.Mapping.GroupVersionKind.GroupKind(); kind {
	case schema.GroupKind{Kind: "PersistentVolumeClaim"}:
		for _, name := range []string{"accessModes", "selector", "storageClassName", "volumeMode", "volumeName", "dataSource", "dataSourceRef"} {
			keep("spec", name)
		}
	case schema.GroupKind{Kind: "PersistentVolume"}:
		keep("spec", "claimRef")
	case schema.GroupKind{Group: "batch", Kind: "Job"}:
		keep("spec", "selector")
		keep("spec", "template")
	}
	text, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	object := &unstructured.Unstructured{}
	if err := object.UnmarshalJSON(text); err != nil {
		return nil, err
	}
	made, err := resource.NewHelper(c.info.Client, c.info.Mapping).DryRun(true).WithFieldManager(kube.ManagedFieldsManager).Replace(c.info.Namespace, c.info.Name, false, object)
	if err != nil {
		return nil, err
	}
	out, err := plain(made)
	return w.own(c.info, out), err
}

// scalers finds what an autoscaler scales, with one list for each namespace where it matters.
type scalers struct {
	w    *work
	mu   sync.Mutex
	seen map[string]func() []scaler
}

// scaler is an autoscaler, and the object that it names.
type scaler struct {
	name, scales string
	// works says that it sets a number now, and can go up again after another one was written.
	works bool
	// most is the largest number that it sets.
	most int64
}

// staysOf finds what a repair leaves of an object: what is there after it that Helm never stored, by the dry run of the repair
// itself. Another rollback does not say so: there what is beside the manifest was there with the former revision as well.
func (w *work) staysOf(o *object, stated map[string]any, by *scalers) {
	c := &compared{Object: o.Object, id: o.id, info: o.target, stated: w.stated(o.target, stated), is: o.is}
	c.aggregates(o.after)
	if equal(c.stated, o.after) {
		return
	}
	c.scaled = by.scale(c, o.after)
	c.alone, _ = w.alone(c, o.is) // Without an answer the plan says that nobody knows.
	c.after = o.after
	o.beside = c
}

// scale says whether an autoscaler set the number of Pods of an object that has another one than was stated. Kubernetes turns an
// autoscaler off where the number is 0.
func (s *scalers) scale(c *compared, is map[string]any) bool {
	now, stated := replicasIn(is), replicasIn(c.stated)
	return above(now) && (stated == nil || above(stated)) && !reflect.DeepEqual(now, stated) && scalerOf(s.of(c.info.Namespace), scaleTarget(c.info)).works
}

// What an autoscaler does with the number of Pods that a plan writes over its own.
const (
	scalerSets    = "sets"    // It sets its own again.
	scalerDeleted = "deleted" // The change takes it away, so the written one stays.
)

// after says what becomes of the number of an object that the plan writes, or nothing where no autoscaler is known to have set it.
// Such a number is a change like any other.
func (s *scalers) after(o *object, will map[string]any) string {
	live, next := replicasIn(o.is), replicasIn(will)
	if !above(live) || reflect.DeepEqual(live, next) {
		return ""
	}
	target := scaleTarget(o.target)
	now := scalerOf(s.of(o.target.Namespace), target)
	if !now.works {
		return ""
	}
	later, deleted := s.planned(o.target.Namespace, now.name)
	switch then := scalerOf(later, target); {
	case then.works && above(next) && numberIn(live) <= then.most:
		return scalerSets
	case deleted && !slices.ContainsFunc(later, func(it scaler) bool { return it.scales == target }):
		return scalerDeleted
	}
	return ""
}

// planned are the autoscalers of a namespace after the change, and whether it deletes the named one.
func (s *scalers) planned(namespace, name string) (later []scaler, deleted bool) {
	later = slices.Clone(s.of(namespace))
	for _, o := range s.w.objects {
		if o.Kind != "HorizontalPodAutoscaler" || groupOf(o.APIVersion) != "autoscaling" || o.Namespace != namespace {
			continue
		}
		i := slices.IndexFunc(later, func(it scaler) bool { return it.name == o.Name })
		switch {
		case o.action == remove:
			if deleted = deleted || o.Name == name; i >= 0 {
				later = slices.Delete(later, i, i+1)
			}
		case o.target == nil || o.after == nil:
		case i >= 0:
			most, _, _ := unstructured.NestedFieldNoCopy(o.after, "spec", "maxReplicas")
			later[i].scales, later[i].most = targetIn(o.after), numberIn(most)
			later[i].works = later[i].works && !paused(o.after)
		default:
			later = append(later, scaler{name: o.Name, scales: targetIn(o.after)}) // Nobody knows yet whether it will work.
		}
	}
	return later, deleted
}

// scalerOf answers the autoscaler of an object. Kubernetes stops scaling where there is more than one.
func scalerOf(all []scaler, target string) (found scaler) {
	for _, it := range all {
		if it.scales != target {
			continue
		}
		if found.scales != "" {
			return scaler{}
		}
		found = it
	}
	return found
}

func scaleTarget(info *resource.Info) string {
	kind := info.Mapping.GroupVersionKind
	return kind.Group + "/" + kind.Kind + "/" + info.Name
}

func groupOf(version string) string {
	group, _, ok := strings.Cut(version, "/")
	if !ok {
		return ""
	}
	return group
}

// targetIn is the object that an autoscaler scales.
func targetIn(fields map[string]any) string {
	ref, _, _ := unstructured.NestedMap(fields, "spec", "scaleTargetRef")
	version, _ := ref["apiVersion"].(string)
	kind, _ := ref["kind"].(string)
	name, _ := ref["name"].(string)
	return groupOf(version) + "/" + kind + "/" + name
}

func paused(fields map[string]any) bool {
	policy, _, _ := unstructured.NestedString(fields, "spec", "behavior", "scaleUp", "selectPolicy")
	return policy == string(scaling.DisabledPolicySelect)
}

func replicasIn(object map[string]any) any {
	number, _, _ := unstructured.NestedFieldNoCopy(object, "spec", "replicas")
	return number
}

func above(number any) bool { return numberIn(number) > 0 }

func numberIn(value any) int64 {
	n, _ := value.(json.Number) // As the objects of a manifest and of the cluster are read.
	count, _ := n.Int64()
	return count
}

func (s *scalers) of(namespace string) []scaler {
	s.mu.Lock()
	if s.seen == nil {
		s.seen = make(map[string]func() []scaler)
	}
	read := s.seen[namespace]
	if read == nil {
		read = sync.OnceValue(func() []scaler { return s.read(namespace) })
		s.seen[namespace] = read
	}
	s.mu.Unlock()
	return read()
}

// read answers the autoscalers of a namespace. Without all of them the number of Pods is a difference like any other.
func (s *scalers) read(namespace string) []scaler {
	client, err := autoscaling.NewForConfigAndClient(s.w.reads.config, s.w.reads.client)
	if err != nil {
		return nil
	}
	found, err := client.HorizontalPodAutoscalers(namespace).List(s.w.ctx, metav1.ListOptions{Limit: maxScalers})
	if err != nil || found.Continue != "" {
		return nil
	}
	out := make([]scaler, 0, len(found.Items))
	for _, it := range found.Items {
		ref := it.Spec.ScaleTargetRef
		off := slices.ContainsFunc(it.Status.Conditions, func(c scaling.HorizontalPodAutoscalerCondition) bool {
			return (c.Type == scaling.ScalingActive || c.Type == scaling.AbleToScale) && c.Status == core.ConditionFalse
		})
		up := it.Spec.Behavior
		stops := up != nil && up.ScaleUp != nil && up.ScaleUp.SelectPolicy != nil && *up.ScaleUp.SelectPolicy == scaling.DisabledPolicySelect
		out = append(out, scaler{name: it.Name, scales: groupOf(ref.APIVersion) + "/" + ref.Kind + "/" + ref.Name, works: !off && !stops, most: int64(it.Spec.MaxReplicas)})
	}
	return out
}

// aggregates takes the rules that Kubernetes gathers for a ClusterRole as what was stated. It writes them by itself, over
// whatever a manifest says, and an empty list there is usual.
func (c *compared) aggregates(is map[string]any) {
	if c.Kind != "ClusterRole" || c.stated["aggregationRule"] == nil || reflect.DeepEqual(is["rules"], c.stated["rules"]) {
		return
	}
	c.gathered, c.stated = true, maps.Clone(c.stated)
	c.stated["rules"] = is["rules"]
	c.fields.ByCluster = append(c.fields.ByCluster, manifests.ThreeField{Path: "rules", Change: manifests.Drift, Hidden: true, Whole: true})
}

// settle puts the number of an autoscaler into each state of an object whose fields are not told, where nothing else could tell it
// from a change by a person. It counts as the work of the cluster.
func (c *compared) settle() {
	now := replicasIn(c.is)
	if !c.scaled || now == nil || manifests.Typed(c.Object) {
		return
	}
	for _, side := range []*map[string]any{&c.stated, &c.after, &c.alone} {
		if *side == nil {
			continue
		}
		*side = numbered(*side, now)
	}
	c.fields.ByCluster = append(c.fields.ByCluster, manifests.ThreeField{Path: "spec.replicas", Change: manifests.Drift, Hidden: true})
}

// numbered is an object with another number of Pods, or with none.
func numbered(object map[string]any, number any) map[string]any {
	out := maps.Clone(object)
	spec, _ := out["spec"].(map[string]any)
	if spec = maps.Clone(spec); spec == nil {
		spec = make(map[string]any)
	}
	out["spec"] = spec
	if spec["replicas"] = number; number == nil {
		delete(spec, "replicas")
	}
	return out
}

// byCluster says whether the cluster itself writes a place of this object.
func (c *compared) byCluster(path string) bool {
	switch path {
	case "spec.replicas":
		return c.scaled
	case "metadata.finalizers":
		metadata, _ := c.is["metadata"].(map[string]any)
		names, _ := metadata["finalizers"].([]any)
		return !slices.ContainsFunc(names, func(name any) bool { text, _ := name.(string); return !strings.Contains(text, "kubernetes.io/") })
	}
	name, ok := strings.CutPrefix(path, "metadata.annotations[")
	return ok && strings.HasPrefix(c.Kind, "PersistentVolume") && slices.Contains(writtenThere, strings.TrimSuffix(name, "]"))
}

// writersOf reads who wrote which fields of an object.
func writersOf(live map[string]any) (out []manifests.Writer) {
	metadata, _ := live["metadata"].(map[string]any)
	all, _ := metadata["managedFields"].([]any)
	for _, it := range all {
		entry, _ := it.(map[string]any)
		name, _ := entry["manager"].(string)
		fields, _ := entry["fieldsV1"].(map[string]any)
		text, _ := entry["time"].(string)
		at, _ := time.Parse(time.RFC3339, text)
		if name = manifests.Clip(manifests.Plain(name), 128); name != "" && fields != nil {
			out = append(out, manifests.Writer{Name: name, At: at, Fields: fields})
		}
	}
	return out
}

func liveAnswer(all []*compared, revision int) map[string]any {
	left := maxLiveFields
	cluster := []any{}
	byCluster := 0
	counts := map[string]int64{asStored: 0, differs: 0, absent: 0, taken: 0, unknown: 0, unsure: 0, "untried": 0}
	rank := []string{differs, taken, absent, unsure, unknown}
	for _, c := range all {
		if c.state = cmp.Or(c.state, unknown); c.is != nil {
			gathered := c.fields.ByCluster
			c.fields = manifests.NewThreeList(maxLiveOf, &left)
			c.fields.ByCluster = gathered
			c.settle()
			is, writers := c.now, writersOf(c.is)
			manifests.Masker{}.CompareLive(&c.fields, c.Object, c.stated, is, c.after, writers, c.byCluster)
			manifests.Masker{}.CompareAdded(&c.fields, &c.fields, c.Object, c.stated, is, c.alone, writers, c.byCluster)
			byCluster += len(c.fields.ByCluster)
			if places := c.fields.Cluster(); len(places) != 0 && len(cluster) < maxLiveObjects {
				cluster = append(cluster, map[string]any{"id": c.id, "fields": places[:min(len(places), maxLiveOf)]})
			}
			switch {
			case c.state != asStored:
			case len(c.fields.Fields)+c.fields.More != 0:
				c.state = differs
			case c.fields.Unexplained:
				c.state = unsure
			}
		}
		if counts[c.state]++; c.state == differs && c.dry == "untried" {
			counts["untried"]++
		}
		if c.state == unknown && c.reason == "" {
			c.reason = "There was no time to read it."
		}
	}
	told := slices.DeleteFunc(slices.Clone(all), func(c *compared) bool { return c.state == asStored })
	slices.SortStableFunc(told, func(a, b *compared) int {
		return cmp.Or(cmp.Compare(slices.Index(rank, a.state), slices.Index(rank, b.state)), a.Compare(b.Object))
	})
	more := max(0, len(told)-maxLiveObjects)
	objects := make([]any, len(told)-more)
	for i, c := range told[:len(objects)] {
		objects[i] = map[string]any{
			"id": c.id, "apiVersion": c.APIVersion, "kind": c.Kind, "name": c.Name, "namespace": c.Namespace, "state": c.state, "dry": c.dry, "reason": c.reason, "needs": c.needs,
			"repair": c.does(), "holder": c.holder, "fields": c.fields.List(), "unexplained": c.fields.Unexplained, "moreFields": int64(c.fields.More),
		}
	}
	held := []any{}
	for _, c := range all {
		if c.holder != "" && !slices.Contains(held, any(c.holder)) {
			held = append(held, c.holder)
		}
	}
	tally := make(map[string]any, len(counts))
	for name, n := range counts {
		tally[name] = n
	}
	return map[string]any{"revision": int64(revision), "at": stamp(time.Now()), "counts": tally, "byCluster": int64(byCluster), "cluster": cluster, "objects": objects, "moreObjects": int64(more), "held": held}
}
