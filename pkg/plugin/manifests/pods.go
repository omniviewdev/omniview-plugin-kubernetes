package manifests

import (
	"cmp"
	"slices"
	"strconv"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/health"
)

const (
	// Pods and ReplicaSets that one workload lists. The counts are always whole.
	maxPods        = 20
	maxReplicaSets = 5
)

var (
	podKind        = cluster.Kind{Resource: "pods"}
	replicaSetKind = cluster.Kind{Group: "apps", Resource: "replicasets"}
	jobKind        = cluster.Kind{Group: "batch", Resource: "jobs"}
	deploymentKind = cluster.Kind{Group: "apps", Resource: "deployments"}
	statefulKind   = cluster.Kind{Group: "apps", Resource: "statefulsets"}
	daemonSetKind  = cluster.Kind{Group: "apps", Resource: "daemonsets"}
	revisionKind   = cluster.Kind{Group: "apps", Resource: "controllerrevisions"}
)

// Pods is what runs a workload.
type Pods struct {
	gap          gap
	Total, Ready int
	// Ended counts Pods that ended and that their controller replaced. Kubernetes leaves them behind.
	Ended       int
	Items       []Pod
	ReplicaSets []ReplicaSet
	MoreSets    int
	// Served says that the template that the workload has now was fully available once.
	Served bool
	// template is that of every Pod, where no ReplicaSet has its own.
	template int
}

type Pod struct {
	Name, UID, Created, ReplicaSet, Node string
	Health                               health.Verdict
	Restarts                             int64
	Cause                                *health.Cause
	// Requests and Limits are what bounds all of it, in cores and bytes, and empty where not every container says it.
	Requests, Limits map[string]float64

	object *unstructured.Unstructured
}

// writeTemplate names the stored revision whose Pod template this is. Zero: nobody can say.
func writeTemplate(fields map[string]any, revision int) {
	if revision != 0 {
		fields["template"] = revision
	}
}

type ReplicaSet struct {
	Name, UID, Created string
	// Revision is the number that the Deployment gave it, and Newest marks the one that it rolls out.
	Revision       int64
	Newest         bool
	Ready, Desired int64
	template       int
}

func (p *Pods) fields() map[string]any {
	if !p.gap.none() {
		return p.gap.object()
	}
	items := make([]any, len(p.Items))
	for i := range p.Items {
		pod := &p.Items[i]
		fields := map[string]any{"name": pod.Name, "uid": pod.UID, "created": pod.Created, "word": string(pod.Health.Word), "restarts": pod.Restarts}
		for name, text := range map[string]string{"replicaSet": pod.ReplicaSet, "node": pod.Node} {
			if text != "" {
				fields[name] = text
			}
		}
		if pod.Cause != nil {
			cause := causeFields(*pod.Cause)
			delete(cause, "pod")
			fields["cause"] = cause
		}
		for name, amounts := range map[string]map[string]float64{"requests": pod.Requests, "limits": pod.Limits} {
			if len(amounts) != 0 {
				fields[name] = amountFields(amounts)
			}
		}
		writeTemplate(fields, p.template)
		items[i] = fields
	}
	return map[string]any{"state": "known", "value": map[string]any{"total": p.Total, "ready": p.Ready, "ended": p.Ended, "served": p.Served, "more": p.Total - len(items), "items": items}}
}

func (p *Pods) replicaSets() map[string]any {
	if !p.gap.none() {
		return p.gap.object()
	}
	items := make([]any, len(p.ReplicaSets))
	for i, set := range p.ReplicaSets {
		fields := map[string]any{
			"name": set.Name, "uid": set.UID, "created": set.Created, "revision": set.Revision, "newest": set.Newest, "ready": set.Ready, "desired": set.Desired,
		}
		writeTemplate(fields, set.template)
		items[i] = fields
	}
	return map[string]any{"state": "known", "value": map[string]any{"more": p.MoreSets, "items": items}}
}

func created(s seen) string { return textAt(s.object.Object, "metadata", "creationTimestamp") }

// explain finds the Pods of an observed workload by the UID of their owner, and the one that says why it does not serve.
func (o *LiveObject) explain(b *board) {
	if o.State != Observed || o.Health == nil || o.Owner == Other {
		return
	}
	if _, g := b.ownedBy(podKind, o.Namespace, o.UID); !g.none() {
		o.Pods = &Pods{gap: g}
		return
	}
	pods := &Pods{Served: o.servedOnce(o.body)}
	owners := []string{o.UID}
	sets := make(map[string]string)
	if o.served.Kind == deploymentKind {
		found, g := b.ownedBy(replicaSetKind, o.Namespace, o.UID)
		if !g.none() {
			o.Pods = &Pods{gap: g}
			return
		}
		for _, s := range found {
			revision, _ := strconv.ParseInt(textAt(s.object.Object, "metadata", "annotations", "deployment.kubernetes.io/revision"), 10, 64)
			pods.ReplicaSets = append(pods.ReplicaSets, ReplicaSet{
				template: b.templateIn(s, o.stored), Name: s.object.GetName(), UID: string(s.object.GetUID()), Created: created(s), Revision: revision,
				Ready: numberAt(s.object.Object, "status", "readyReplicas"), Desired: numberAt(s.object.Object, "spec", "replicas"),
			})
		}
		slices.SortFunc(pods.ReplicaSets, func(a, b ReplicaSet) int {
			return cmp.Or(cmp.Compare(b.Revision, a.Revision), cmp.Compare(b.Created, a.Created), cmp.Compare(a.Name, b.Name))
		})
		owners = owners[:0]
		for i := range pods.ReplicaSets {
			set := &pods.ReplicaSets[i]
			set.Newest = i == 0
			owners = append(owners, set.UID)
			sets[set.UID] = set.Name
		}
		// Old ones without Pods are the history of the Deployment, not its state.
		pods.ReplicaSets = slices.DeleteFunc(pods.ReplicaSets, func(s ReplicaSet) bool { return !s.Newest && s.Desired == 0 && s.Ready == 0 })
		pods.MoreSets = max(0, len(pods.ReplicaSets)-maxReplicaSets)
		pods.ReplicaSets = pods.ReplicaSets[:len(pods.ReplicaSets)-pods.MoreSets]
	}
	if len(o.stored) != 0 {
		if found, there, _ := b.find(o.served.Kind, Key{o.Namespace, o.Name}); there && o.even(found.object.Object) {
			pods.template = revisionOf(printOf(templateOf(found.object.Object)), o.stored)
		}
	}
	// The Pods of the newest ReplicaSet explain a rollout. The older ones explain only what no newer one does.
	var causes []health.Cause
	keep := func(s seen, set string) {
		job := o.served.Kind == jobKind
		if phase := textAt(s.object.Object, "status", "phase"); !job && o.served.Kind != podKind && (phase == "Failed" || phase == "Succeeded") {
			pods.Ended++
			return
		}
		pod := Pod{Name: s.object.GetName(), UID: string(s.object.GetUID()), Created: created(s), ReplicaSet: set, Node: textAt(s.object.Object, "spec", "nodeName"), object: s.object}
		pod.Health, _ = health.Of(s.object)
		pod.Restarts = health.Restarts(s.object)
		if cause, down := health.CauseOf(s.object); down {
			// Kubernetes tries a Job again, and says in the Job when it gives up.
			if job && cause.Ended {
				cause.Problem = false
			}
			pod.Cause = &cause
			causes = append(causes, cause)
		} else {
			pods.Ready++
		}
		pods.Total++
		pods.Items = append(pods.Items, pod)
	}
	if o.served.Kind == podKind {
		if found, there, _ := b.find(podKind, Key{o.Namespace, o.Name}); there {
			keep(found, "")
		}
	}
	for _, owner := range owners {
		if o.served.Kind == podKind {
			break
		}
		found, _ := b.ownedBy(podKind, o.Namespace, owner)
		before := len(causes)
		for _, s := range found {
			keep(s, sets[owner])
		}
		if o.Cause == nil && slices.ContainsFunc(causes[before:], func(c health.Cause) bool { return c.Problem }) {
			cause := health.Worst(causes[before:])
			o.Cause = &cause
		}
	}
	if o.Cause == nil && len(causes) != 0 {
		cause := health.Worst(causes)
		o.Cause = &cause
	}
	// Without a named problem the Pods know better than the counts whether the workload is on its way up.
	if o.counted.Unnamed() && !slices.ContainsFunc(causes, func(c health.Cause) bool { return c.Problem }) {
		switch {
		case slices.ContainsFunc(causes, health.Cause.Lost):
			o.Health = &o.counted
		case slices.ContainsFunc(causes, func(c health.Cause) bool { return c.Starting }):
			verdict := o.counted.Hopeful()
			o.Health = &verdict
		}
	}
	if o.Health.Word == health.Ready || o.Health.Word == health.ScaledToZero {
		o.Cause = nil // A Pod that stops, or an old one, is no cause of anything.
	}
	if o.Cause != nil {
		verdict := o.Health.Explain(*o.Cause)
		o.Health = &verdict
	}
	slices.SortStableFunc(pods.Items, func(a, b Pod) int { return podRank(a) - podRank(b) })
	pods.Items = slices.Clone(pods.Items[:min(len(pods.Items), maxPods)])
	for i := range pods.Items {
		pod := &pods.Items[i]
		pod.Requests, pod.Limits, pod.object = boundsOf(pod.object.Object, "requests"), boundsOf(pod.object.Object, "limits"), nil
	}
	o.Pods = pods
}

// templateIn answers whose template a ReplicaSet has.
func (b *board) templateIn(set seen, stored []StoredTemplate) int {
	if len(stored) == 0 {
		return 0
	}
	id := string(set.object.GetUID())
	print, ok := b.prints[id]
	if !ok {
		print = printOf(templateOf(set.object.Object))
		b.prints[id] = print
	}
	return revisionOf(print, stored)
}

func podRank(p Pod) int {
	switch {
	case p.Cause == nil:
		return 2
	case p.Cause.Problem:
		return 0
	}
	return 1
}
