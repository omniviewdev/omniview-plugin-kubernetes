package manifests

import (
	"context"
	"errors"
	"maps"
	"slices"
	"strings"
	"sync"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/health"
)

const (
	maxObjectReads = 8
	objectTimeout  = 10 * time.Second
	// MaxObjects bounds the objects of one Set, and of one change. Of 2,000 a run would tell half a megabyte at each step.
	MaxObjects = 1000
)

// Set is what somebody wants in a cluster: the objects of some manifests, and what is known of them beside the
// objects themselves. Whoever made the list says so here, because nothing else in this package knows.
type Set struct {
	Key Key
	// Namespace is where objects are that name none.
	Namespace string
	// Of is the word for the whole in a sentence, such as "release".
	Of      string
	Objects []Planned
	// More counts objects beyond MaxObjects, Skipped what names no object, and Cut says that the rest of a
	// manifest was not read. Each can hide a workload.
	More, Skipped int
	Cut           bool
	// Unread says why nobody knows the objects.
	Unread string
	Phase  Phase
	Owner  Ownership
}

// Planned is an object of a manifest.
type Planned struct {
	Object
	// Expires is a Job that Kubernetes removes some time after it finished.
	Expires bool
	// Templates is what the stored revisions have for its Pods, newest first.
	Templates []StoredTemplate
}

// Phase says what a missing object means.
type Phase int

const (
	Settled  Phase = iota
	Arriving       // not every object is made yet
	Leaving        // the objects are taken away
)

// Ownership says whose an object in the cluster is: Other with the name of that one, or a word of the caller.
type Ownership func(*unstructured.Unstructured) (owner, claimedBy string)

const (
	Other    = "other"
	Unmarked = "unmarked"
)

type ObjectState string

const (
	Observed        ObjectState = "observed"
	Denied          ObjectState = "denied"          // a fact about our reader
	Unauthenticated ObjectState = "unauthenticated" // a fact about our login
	Absent          ObjectState = "absent"          // a fact about the object
	NotServed       ObjectState = "notServed"       // the cluster has no such kind
	Unknown         ObjectState = "unknown"         // no usable answer
)

// LiveObject is one object of the manifest as the cluster answered for it. No body is part of it.
type LiveObject struct {
	Object
	// ID names it as the manifest does: group/kind/namespace/name, without a namespace that the
	// manifest does not state. Namespace is where it was looked for.
	ID    string
	State ObjectState
	// Needs is the permission that was refused, and Reason why there is no answer.
	Needs, Reason string
	UID, Created  string
	Deleting      bool
	// Unfollowed says that a session read it once by name, so it does not change by itself.
	Unfollowed bool
	// Owner is what the Ownership of the Set says, and ClaimedBy the name of another one.
	Owner, ClaimedBy string
	At               time.Time
	// Health is nil for a kind that no rule judges.
	Health *health.Verdict
	// Cause is what the Pod that explains the health best says, and Pods what is known of all of them. Pods is
	// nil when nobody asked, and for what runs none.
	Cause *health.Cause
	Pods  *Pods

	served  cluster.Served
	expires bool
	labels  map[string]any // of its Pods
	volumes volumes
	marks   marks
	stored  []StoredTemplate
	// counted is the verdict without the one before it and without the Pods.
	counted health.Verdict
	gap     gap // why it is not followed
	// Uses is what the Pod template of a workload names, and MoreUses counts what it leaves out. Uses is nil when nobody looked.
	Uses     []Use
	MoreUses int
	Unread   Unread
	// body is the object as the reader holds it, of a workload. It is shared, and it is never told.
	body map[string]any
}

func newLiveObject(o Planned) LiveObject {
	return LiveObject{Object: o.Object, ID: o.ID(), expires: o.Expires, stored: o.Templates}
}

func (o *LiveObject) ref() cluster.Ref {
	return cluster.Ref{Kind: o.served.Kind, Namespace: o.Namespace, Name: o.Name}
}

func (o Object) group() string {
	group, _, ok := strings.Cut(o.APIVersion, "/")
	if !ok {
		return ""
	}
	return group
}

// ID names an object as its manifest does: group/kind/namespace/name.
func (o Object) ID() string { return o.group() + "/" + o.Kind + "/" + o.Namespace + "/" + o.Name }

// Decides says that the health of the whole depends on an object.
func (o Object) Decides() bool { return health.Judged(o.group(), o.Kind) || o.unjudged() }

// builtin says that a kind belongs to Kubernetes itself.
func (o Object) builtin() bool {
	group := o.group()
	return strings.HasSuffix(group, ".k8s.io") || slices.Contains([]string{"", "apps", "autoscaling", "batch", "extensions", "policy"}, group)
}

// unjudged says that a kind can run Pods that no rule here counts: a custom resource, whose controller
// nobody knows, a schedule, and workloads of an API version that Kubernetes gave up.
func (o Object) unjudged() bool {
	group := o.group()
	return group == "batch" && o.Kind == "CronJob" || group == "extensions" && health.Judged("apps", o.Kind) ||
		!o.builtin()
}

// State is a Set in its cluster at one time.
type State struct {
	Set     Set
	At      time.Time
	Objects []LiveObject
	Health  health.Total
	// Unknown and Needs say why the health is not observed. One of them is set exactly then.
	Unknown, Needs string
	// NotJudged names objects that can run Pods which nothing here counts.
	NotJudged []string
	// Unmarked counts workloads that nothing marks as anybody's: somebody can have replaced them.
	Unmarked int
	// Around is what else serves the objects. It is nil when this read does not follow it.
	Around *Around
	// refused is when a kind that is followed for this was refused, and zero where none was. The refusal can stand inside an object that is read.
	refused time.Time
}

func at(t time.Time) string { return t.UTC().Format(time.RFC3339Nano) }

// Fields is all of it but the Set.
func (l State) Fields() map[string]any {
	out := make(map[string]any, 12)
	objects := make([]any, len(l.Objects))
	for i := range l.Objects {
		objects[i] = l.Objects[i].fields()
	}
	out["health"] = l.HealthFields()
	out["at"], out["objects"], out["notJudged"], out["needsSharedReads"] = at(l.At), objects, List(l.NotJudged), List(needsSharedReads)
	out["moreObjects"], out["skipped"], out["manifestCut"] = l.Set.More, l.Set.Skipped, l.Set.Cut
	if !l.refused.IsZero() {
		out["refusedAt"] = at(l.refused)
	}
	l.Around.write(out)
	return out
}

func (o *LiveObject) fields() map[string]any {
	fields := map[string]any{
		"id": o.ID, "apiVersion": o.APIVersion, "kind": o.Kind, "name": o.Name, "namespace": o.Namespace, "state": string(o.State), "at": at(o.At),
	}
	if o.Unfollowed {
		fields["followed"] = false
	}
	switch o.State {
	case Denied:
		fields["needs"] = o.Needs
	case NotServed, Unknown, Unauthenticated:
		fields["reason"] = o.Reason
	case Absent:
		if o.Reason != "" {
			fields["reason"] = o.Reason
		}
	case Observed:
		fields["uid"], fields["created"], fields["deleting"], fields["owner"] = o.UID, o.Created, o.Deleting, o.Owner
		if o.ClaimedBy != "" {
			fields["claimedBy"] = o.ClaimedBy
		}
		if h := o.Health; h != nil {
			value := healthFields(string(h.Word), h.Problem, h.Counted, h.Counts, h.Reason, h.Message, h.Since)
			if o.Cause != nil {
				value["cause"] = causeFields(*o.Cause)
			}
			fields["health"] = value
		}
		if o.Pods != nil {
			fields["pods"] = o.Pods.fields()
			if o.served.Kind == deploymentKind {
				fields["replicaSets"] = o.Pods.replicaSets()
			}
		}
		if images := o.images(); len(images) != 0 {
			fields["images"] = images
		}
		if o.Uses != nil {
			fields["uses"] = o.useFields()
		}
	}
	return fields
}

// HealthFields is the health of the whole, with the cause of the first workload that fails, and who its objects say
// manages them.
func (l State) HealthFields() map[string]any {
	out := l.healthFields()
	if manager := l.managerFields(); manager != nil {
		out["manager"] = manager
	}
	return out
}

func (l *State) healthFields() map[string]any {
	h := l.Health
	switch {
	case l.Needs != "":
		return map[string]any{"state": "denied", "needs": l.Needs, "unobserved": List(h.Unobserved)}
	case l.Unknown != "":
		return map[string]any{"state": "unknown", "reason": l.Unknown, "unobserved": List(h.Unobserved)}
	}
	value := healthFields(string(h.Word), h.Problem, h.Counted, h.Counts, h.Reason, h.Message, h.Since)
	value["failing"] = List(h.Failing)
	if l.Unmarked != 0 {
		value["unmarked"] = l.Unmarked
	}
	if o := l.explained(); o != nil {
		cause := causeFields(*o.Cause)
		cause["workload"] = o.ID
		value["cause"] = cause
	}
	return map[string]any{"state": "known", "value": value, "unobserved": List(h.Unobserved)}
}

// explained answers the workload whose Pod explains the whole: the first that fails, else the first with a problem.
func (l *State) explained() (out *LiveObject) {
	first := len(l.Health.Failing)
	for i := range l.Objects {
		o := &l.Objects[i]
		if o.Cause == nil {
			continue
		}
		place := slices.Index(l.Health.Failing, o.ID)
		if place < 0 {
			place = len(l.Health.Failing)
		}
		if out == nil || place < first || place == first && o.Cause.Problem && !out.Cause.Problem {
			out, first = o, place
		}
	}
	return out
}

func causeFields(c health.Cause) map[string]any {
	out := map[string]any{"pod": c.Pod, "reason": c.Reason, "problem": c.Problem}
	for name, text := range map[string]string{"container": c.Container, "message": c.Message, "image": c.Image, "since": c.Since} {
		if text != "" {
			out[name] = text
		}
	}
	if c.Container != "" {
		out["init"], out["restarts"] = c.Init, c.Restarts
	}
	if c.Exited {
		out["exitCode"] = c.ExitCode
	}
	if c.Starting {
		out["neverReady"] = true
	}
	return out
}

func healthFields(word string, problem, counted bool, counts health.Counts, reason, message, since string) map[string]any {
	out := map[string]any{"word": word, "problem": problem}
	if counted {
		out["ready"], out["desired"], out["unavailable"] = counts.Ready, counts.Desired, counts.Unavailable
		if !counts.NoUpdated {
			out["updated"] = counts.Updated
		}
	}
	for name, text := range map[string]string{"reason": reason, "message": message, "since": since} {
		if text != "" {
			out[name] = text
		}
	}
	return out
}

// Events are not read. Until they are, the page says so.
var needsSharedReads = []string{"events"}

// Look reads each object of a Set once and by name. It opens no watch, so it knows nothing of Pods; Session does.
func Look(ctx context.Context, from cluster.Connection, set Set) (State, error) {
	out := locate(ctx, from, set)
	all := make([]*LiveObject, 0, len(out.Objects))
	for i := range out.Objects {
		if out.Objects[i].State == "" {
			all = append(all, &out.Objects[i])
		}
	}
	readObjects(ctx, from, set.Owner, all)
	if ctx.Err() != nil {
		return State{}, ctx.Err()
	}
	out.At = time.Now()
	out.judge()
	return out, nil
}

// locate finds where the objects of a set are, before anybody looked at them.
func locate(ctx context.Context, from cluster.Kinds, set Set) State {
	out := State{Set: set, Objects: make([]LiveObject, len(set.Objects))}
	// The first object of an API version can cost a read that serves all others, so this part is in order.
	for i, planned := range set.Objects {
		out.Objects[i] = newLiveObject(planned)
		out.Objects[i].resolve(ctx, from, set.Namespace)
	}
	return out
}

// A list costs one request for each page. It pays where many objects of one kind are wanted, and not where a namespace holds
// a multitude of others beside them.
const (
	fewByName    = 20
	namesForPage = 50 // so many reads by name are as good as one more page
)

func readObjects(ctx context.Context, from cluster.Reader, owner Ownership, objects []*LiveObject) {
	kinds := make(map[cluster.Query][]*LiveObject)
	for _, o := range objects {
		q := cluster.Query{Kind: o.served.Kind, Namespace: o.Namespace}
		kinds[q] = append(kinds[q], o)
	}
	var lists []func()
	left := make([][]*LiveObject, 0, len(kinds))
	for q, wanted := range kinds {
		// Of a kind whose body is read a list would bring every body, and what is held costs nothing.
		if len(wanted) <= fewByName || q.Whole() || from.Holds(q) {
			left = append(left, wanted)
			continue
		}
		at := len(left)
		left = append(left, nil)
		lists = append(lists, func() { left[at] = inLists(ctx, from, owner, q, wanted) })
	}
	together(lists)
	var reads []func()
	for _, some := range left {
		for _, o := range some {
			reads = append(reads, func() { o.read(ctx, from, owner) })
		}
	}
	together(reads)
}

// together does the work some at a time.
func together(work []func()) {
	next := make(chan func())
	var workers sync.WaitGroup
	for range min(maxObjectReads, len(work)) {
		workers.Go(func() {
			for do := range next {
				do()
			}
		})
	}
	for _, do := range work {
		next <- do // A worker always takes it: a read ends with its context.
	}
	close(next)
	workers.Wait()
}

// inLists finds the objects in lists of their kind, and answers those that have to be read by name after all.
func inLists(ctx context.Context, from cluster.Reader, owner Ownership, q cluster.Query, wanted []*LiveObject) []*LiveObject {
	missing := make(map[string]*LiveObject, len(wanted))
	var again []*LiveObject // the same name twice
	for _, o := range wanted {
		if missing[o.Name] != nil {
			again = append(again, o)
			continue
		}
		missing[o.Name] = o
	}
	after := ""
	for range 1 + len(wanted)/namesForPage {
		page, next, err := func() ([]metav1.PartialObjectMetadata, string, error) {
			ctx, cancel := context.WithTimeout(ctx, objectTimeout)
			defer cancel()
			page, next, err := from.Heads(ctx, q, after)
			if err != nil && errors.Is(ctx.Err(), context.DeadlineExceeded) {
				err = context.DeadlineExceeded
			}
			return page, next, err
		}()
		if apierrors.IsForbidden(err) || apierrors.IsResourceExpired(err) || apierrors.IsGone(err) {
			break // A person can be allowed to read one object by name, and not the list.
		}
		if err != nil {
			for _, o := range missing { // Each of them would hear the same.
				o.answered(nil, err, owner)
			}
			return again
		}
		for i := range page {
			o := missing[page[i].Name]
			if o == nil {
				continue
			}
			found, err := runtime.DefaultUnstructuredConverter.ToUnstructured(&page[i])
			o.answered(&unstructured.Unstructured{Object: found}, err, owner)
			delete(missing, o.Name)
		}
		if after = next; after == "" {
			for _, o := range missing {
				o.answered(nil, errNotListed, owner)
			}
			return again
		}
		if len(missing) == 0 {
			return again
		}
	}
	return slices.AppendSeq(again, maps.Values(missing))
}

// errNotListed says that a whole list does not have an object.
var errNotListed = apierrors.NewNotFound(schema.GroupResource{}, "")

func (o *LiveObject) resolve(ctx context.Context, from cluster.Kinds, namespace string) {
	ctx, cancel := context.WithTimeout(ctx, objectTimeout)
	defer cancel()
	served, err := from.Resolve(ctx, o.APIVersion, o.Kind)
	switch {
	case errors.Is(err, cluster.ErrNotServed):
		o.State, o.At, o.Reason = NotServed, time.Now(), "The cluster does not serve "+o.APIVersion+" "+o.Kind+"."
	case cluster.LoginRefused(err):
		o.State, o.At, o.Reason = Unauthenticated, time.Now(), "The cluster did not accept the login."
	case err != nil:
		o.State, o.At, o.Reason = Unknown, time.Now(), "Could not read what kinds the cluster serves."
	case !served.Namespaced:
		o.Namespace = ""
	case o.Namespace == "":
		o.Namespace = namespace
	}
	o.served = served
}

func (o *LiveObject) read(ctx context.Context, from cluster.Reader, owner Ownership) {
	ctx, cancel := context.WithTimeout(ctx, objectTimeout)
	defer cancel()
	found, err := from.Get(ctx, o.ref())
	if err != nil && errors.Is(ctx.Err(), context.DeadlineExceeded) {
		err = context.DeadlineExceeded
	}
	o.answered(found, err, owner)
}

// answered takes over what the cluster said of an object.
func (o *LiveObject) answered(found *unstructured.Unstructured, err error, owner Ownership) {
	o.At, o.Reason, o.Needs = time.Now(), "", ""
	switch {
	case err == nil:
		o.observe(found, owner)
	case apierrors.IsNotFound(err):
		o.State = Absent
	case cluster.LoginRefused(err):
		o.State, o.Reason = Unauthenticated, "The cluster did not accept the login."
	case apierrors.IsForbidden(err):
		o.State, o.Needs = Denied, "get "+o.served.String()+"/"+o.Name
		if o.Namespace != "" {
			o.Needs += " in " + o.Namespace
		}
	case errors.Is(err, cluster.ErrNotServed):
		o.State, o.Reason = NotServed, "The cluster does not serve "+o.APIVersion+" "+o.Kind+" any more."
	case errors.Is(err, context.DeadlineExceeded):
		o.State, o.Reason = Unknown, "The cluster did not answer in time."
	default:
		o.State, o.Reason = Unknown, "The cluster gave no usable answer."
	}
}

func (o *LiveObject) observe(found *unstructured.Unstructured, owner Ownership) {
	o.State, o.UID, o.Deleting = Observed, string(found.GetUID()), found.GetDeletionTimestamp() != nil
	if created := found.GetCreationTimestamp(); !created.IsZero() {
		o.Created = created.UTC().Format(time.RFC3339)
	}
	o.Owner, o.ClaimedBy = owner(found)
	o.marks = marksOf(found)
	o.volumes = volumesOf(o.Object, found)
	if verdict, ok := health.Of(found); ok {
		o.Health, o.counted = &verdict, verdict
		o.labels = fieldsAt(found.Object, "spec", "template", "metadata", "labels")
		o.body = found.Object
	} else if o.served.Whole() {
		o.body = found.Object
	}
}

// Images that the answer names of one workload, and the longest one.
const maxImages, maxImage = 5, 2 * 253

// images are those of the containers that run, not of the ones that prepare them.
func (o *LiveObject) images() (out []any) {
	for _, value := range listAt(podIn(o.Kind, o.body), "spec", "containers") {
		c, _ := value.(map[string]any)
		if image := textAt(c, "image"); image != "" && len(image) <= maxImage && len(out) < maxImages {
			out = append(out, image)
		}
	}
	return out
}

// steady keeps a workload that is on its way up from looking broken: see health.Verdict.After.
func (o *LiveObject) steady(before map[string]LiveObject) {
	if last, ok := before[o.ID]; ok && o.Health != nil && last.Health != nil && last.UID == o.UID {
		verdict := o.Health.After(*last.Health)
		o.Health = &verdict
	}
}

// remember answers what the next look compares with.
func remember(objects []LiveObject) map[string]LiveObject {
	out := make(map[string]LiveObject)
	for _, o := range objects {
		if o.Health != nil {
			out[o.ID] = o
		}
	}
	return out
}

// look takes an object from the tables. It answers false when they do not follow its kind at all.
func (o *LiveObject) look(b *board, owner Ownership, before map[string]LiveObject) bool {
	found, there, g := b.find(o.served.Kind, Key{o.Namespace, o.Name})
	o.At = found.at
	switch {
	case g.needs != "":
		return false // A person can be allowed to read one object by name, and not the list.
	case !g.none():
		o.State, o.Reason, o.At = Unknown, g.reason, time.Now()
	case !there:
		o.State = Absent
	default:
		o.observe(found.object, owner)
		o.steady(before)
	}
	return true
}

// judge adds the workloads up. A gap that can hide one keeps the whole from being called Ready.
func (l *State) judge() {
	if l.Set.Unread != "" {
		l.Unknown, l.Health.Word = l.Set.Unread, health.NotObserved
		return
	}
	var workloads []health.Workload
	gaps := make(map[string]string) // why, unless a permission is the reason
	needs := make(map[string]string)
	for i := range l.Objects {
		o := &l.Objects[i]
		w := health.Workload{ID: o.ID, Verdict: health.Verdict{Word: health.NotObserved}}
		judged := health.Judged(o.group(), o.Kind)
		switch {
		case !judged && !o.unjudged(), o.State == Absent && l.Set.Phase == Leaving:
			continue
		case o.State == Absent && o.expires:
			o.Reason = "It may have finished: Kubernetes removes this Job some time after that."
			gaps[o.ID] = o.Kind + "/" + o.Name + " is not there. " + o.Reason
		case o.State == Absent && l.Set.Phase == Arriving:
			w.Word = health.Progressing
		case o.State == Absent:
			w.Word = health.Missing
		case !judged:
			l.NotJudged = append(l.NotJudged, o.ID)
			continue
		case o.State == Denied:
			needs[o.ID] = o.Needs
		case o.State != Observed:
			gaps[o.ID] = o.Reason
		case o.Unfollowed && o.gap.needs != "":
			needs[o.ID] = o.gap.needs
		case o.Unfollowed:
			gaps[o.ID] = o.gap.reason
		case o.Owner == Other:
			gaps[o.ID] = o.Kind + "/" + o.Name + " belongs to " + l.Set.Of + " " + o.ClaimedBy + "."
		case o.Health.Word == health.NotObserved:
			gaps[o.ID] = "Kubernetes does not know the state of " + o.Kind + "/" + o.Name + "."
		default:
			w.Verdict = *o.Health
			if o.Owner == Unmarked {
				l.Unmarked++
			}
		}
		workloads = append(workloads, w)
	}
	if l.Set.More != 0 || l.Set.Cut || l.Set.Skipped != 0 {
		const id = "manifest"
		gaps[id] = "The manifest was not read to its end."
		if l.Set.More == 0 && !l.Set.Cut {
			gaps[id] = "Part of the manifest names no object, so nobody could look for it."
		}
		workloads = append(workloads, health.Workload{ID: id, Verdict: health.Verdict{Word: health.NotObserved}})
	}
	l.Health = health.Sum(workloads)
	switch {
	case l.Health.Word == health.NoWorkloads && len(l.NotJudged) != 0:
		l.Unknown = "Nothing here can judge what this " + l.Set.Of + " runs."
	case l.Health.Word == health.NotObserved:
		first := l.Health.Unobserved[0]
		l.Needs, l.Unknown = needs[first], gaps[first]
	}
}
