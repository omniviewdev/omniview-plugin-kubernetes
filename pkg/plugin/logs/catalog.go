package logs

import (
	"maps"
	"slices"
	"strings"
	"sync"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/watch"

	siglogs "github.com/omniviewdev/plugin-sdk/pkg/signals/logs"
)

// catalog is the sources of one session as the plugin has told them to the SDK, and what the plugin
// has seen of the cluster that decides which sources it tells. One goroutine feeds it and sends the
// events it returns. Only that goroutine uses it, except that a kind may ask it, from any goroutine,
// what the end of the stream of a container means (fate): the pods it has seen are guarded for that.
//
// A pod is a source of the session while the workload controls it: its controller owner reference
// is the workload (a StatefulSet, a DaemonSet, a ReplicaSet or a Job), or a ReplicaSet that the
// workload controls (a Deployment), or a Job that it controls (a CronJob). A pod that only matches the workload's selector, an orphan or
// a pod of another workload, is not. Membership is decided again whenever the pod changes, a list
// is taken, and, for a Deployment, whenever its set of ReplicaSets changes.
type catalog struct {
	resource string
	name     string
	uid      types.UID

	// owned is the ReplicaSets that a Deployment controls, by UID, and whether each was deleted. A
	// ReplicaSet that was deleted is kept, as a tombstone, for as long as a pod seen points to it: the
	// garbage collector deletes the ReplicaSets of a Deployment that is deleted before their pods, which
	// spend their grace period terminating, and what they write then is what says why.
	owned map[types.UID]bool
	// byName says that the ReplicaSets of a Deployment cannot be listed or watched (the user's role does
	// not allow it): a pod is then the Deployment's when its controller is a ReplicaSet named as the
	// Deployment controller names the ReplicaSets of a Deployment, <deployment>-<pod-template-hash>.
	byName bool
	// pods is every pod seen, whoever controls it, by name: the workload's selector and its
	// ReplicaSets' arrive on two watches that nothing orders, so a pod is kept until its owner is known.
	// A seen pod is never changed, only replaced; mu guards the map against fate.
	pods map[string]*seenPod
	mu   sync.RWMutex
	// told is what the SDK was told, by pod name and then source ID.
	told map[string]map[string]siglogs.LogSource
	// had says that the catalog has had a source since the last time it was found empty (drained).
	had bool
	// note, where a session of signals has it, is told the Pod of each source, and an empty one of a source that goes.
	note func(source string, pod types.UID)
	// runs is, for each instance that the SDK was told, how many containers had run before it; lastRead, where a kind reads the sources, is the
	// instance of a source that was last read.
	runs     map[string]int32
	lastRead func(source string) string
}

// seenPod is what the catalog keeps of a pod: its UID, its controller, and its containers as the
// sources they would be. replicaSet is the name of the controller when it is a ReplicaSet, and hash is the
// pod-template-hash label, which the name of a Deployment's ReplicaSet ends with.
type seenPod struct {
	uid        types.UID
	controller types.UID
	replicaSet string
	hash       string
	sources    []podSource
}

// newCatalog is the catalog of a session on resource. A Pod resource reads the pod called name; the
// other resources read the pods of the workload called name, whose UID is uid.
func newCatalog(resource, name string, uid types.UID) *catalog {
	return &catalog{
		resource: resource, name: name, uid: uid,
		owned: map[types.UID]bool{}, pods: map[string]*seenPod{}, told: map[string]map[string]siglogs.LogSource{}, runs: map[string]int32{},
	}
}

// podChanged takes in what the cluster says about one pod, and returns the events that tell the SDK
// what the catalog has become.
func (c *catalog) podChanged(typ watch.EventType, pod *corev1.Pod) []siglogs.SourceEvent {
	switch typ {
	case watch.Added, watch.Modified:
		seen := c.observe(pod)
		c.mu.Lock()
		c.pods[pod.Name] = seen
		c.mu.Unlock()
	case watch.Deleted:
		// The deletion of a pod that has been replaced under its name is not the new pod's.
		if seen := c.pods[pod.Name]; seen == nil || seen.uid != pod.UID {
			return nil
		}
		c.mu.Lock()
		delete(c.pods, pod.Name)
		c.mu.Unlock()
	default:
		return nil
	}
	events := c.reconcile(pod.Name)
	c.forgetBuried()
	return events
}

// podsListed takes in the pods of a list, which replace every pod seen before.
func (c *catalog) podsListed(pods []corev1.Pod) []siglogs.SourceEvent {
	next := make(map[string]*seenPod, len(pods))
	for i := range pods {
		next[pods[i].Name] = c.observe(&pods[i])
	}
	names := slices.Collect(maps.Keys(c.pods))
	names = append(names, slices.Collect(maps.Keys(next))...)
	c.mu.Lock()
	c.pods = next
	c.mu.Unlock()
	events := c.reconcile(names...)
	c.forgetBuried()
	return events
}

// fate is what the end of the follow stream of the container of a pod means, as the catalog last saw
// the pod, and whether the catalog has seen the pod and the container. It is the one method of a
// catalog that any goroutine may call.
func (c *catalog) fate(pod, container string) (containerFate, bool) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	seen := c.pods[pod]
	if seen == nil {
		return containerFate{}, false
	}
	for i := range seen.sources {
		if seen.sources[i].Labels[dimContainer] == container {
			return seen.sources[i].fate, true
		}
	}
	return containerFate{}, false
}

// replicaSetChanged takes in what the cluster says about one ReplicaSet of a Deployment. A ReplicaSet
// that is deleted leaves its pods in the catalog, which go when they do; one that the Deployment lets go
// of (its owner reference is taken off) takes them with it.
func (c *catalog) replicaSetChanged(typ watch.EventType, rs metav1.Object) []siglogs.SourceEvent {
	uid := rs.GetUID()
	_, was := c.owned[uid]
	switch controls := c.controls(rs); {
	case controls && typ == watch.Deleted:
		c.bury(uid)
	case controls:
		c.owned[uid] = false
	default:
		delete(c.owned, uid)
	}
	if _, now := c.owned[uid]; now == was {
		return nil
	}
	return c.reconcile(c.podsOf(uid)...)
}

// bury turns the ReplicaSet with this UID, if the catalog holds it, into a tombstone, or forgets it when no
// pod seen points to it.
func (c *catalog) bury(uid types.UID) {
	if _, held := c.owned[uid]; !held {
		return
	}
	if len(c.podsOf(uid)) == 0 {
		delete(c.owned, uid)
		return
	}
	c.owned[uid] = true
}

// forgetBuried forgets the tombstones that no pod seen points to any more.
func (c *catalog) forgetBuried() {
	var inUse map[types.UID]struct{}
	for uid, gone := range c.owned {
		if !gone {
			continue
		}
		if inUse == nil {
			inUse = make(map[types.UID]struct{}, len(c.pods))
			for _, pod := range c.pods {
				inUse[pod.controller] = struct{}{}
			}
		}
		if _, used := inUse[uid]; !used {
			delete(c.owned, uid)
		}
	}
}

// replicaSetsListed takes in the ReplicaSets of a list, which replace every one seen before. A
// ReplicaSet that the list does not have was deleted; one that it has, and that the Deployment does not
// control, was let go of.
func (c *catalog) replicaSetsListed(sets []metav1.Object) []siglogs.SourceEvent {
	listed := make(map[types.UID]struct{}, len(sets))
	next := map[types.UID]bool{}
	for _, set := range sets {
		listed[set.GetUID()] = struct{}{}
		if c.controls(set) {
			next[set.GetUID()] = false
		}
	}
	var names []string
	for uid := range c.owned {
		if _, kept := next[uid]; kept {
			continue
		}
		if _, letGo := listed[uid]; letGo {
			names = append(names, c.podsOf(uid)...)
		} else if len(c.podsOf(uid)) > 0 {
			next[uid] = true // deleted, with pods that are still there
		}
	}
	for uid := range next {
		if _, was := c.owned[uid]; !was {
			names = append(names, c.podsOf(uid)...)
		}
	}
	c.owned = next
	return c.reconcile(names...)
}

// replicaSetsDenied takes in that the ReplicaSets of the Deployment cannot be listed or watched: from
// now on the pods are told by the name of their ReplicaSet.
func (c *catalog) replicaSetsDenied() []siglogs.SourceEvent {
	c.byName = true
	c.owned = map[types.UID]bool{}
	return c.reconcile(slices.Collect(maps.Keys(c.pods))...)
}

// drained says that the catalog has no source, and had one since the last time it said so: it becomes
// empty once each time its sources go. A workload that is deleted and made again under its name leaves
// the catalog like that, with nothing that points to the workload it follows.
func (c *catalog) drained() bool {
	if len(c.told) > 0 || !c.had {
		return false
	}
	c.had = false
	return true
}

// sources is the catalog as the SDK has been told it, in the order of the IDs.
func (c *catalog) sources() []siglogs.LogSource {
	var out []siglogs.LogSource
	for _, sources := range c.told {
		out = slices.AppendSeq(out, maps.Values(sources))
	}
	slices.SortFunc(out, func(a, b siglogs.LogSource) int { return strings.Compare(a.ID, b.ID) })
	return out
}

// observe is what the catalog keeps of a pod.
func (c *catalog) observe(pod *corev1.Pod) *seenPod {
	seen := &seenPod{uid: pod.UID, hash: pod.Labels["pod-template-hash"], sources: containerSources(c.resource, pod)}
	if ref := metav1.GetControllerOf(pod); ref != nil {
		seen.controller = ref.UID
		if ref.Kind == "ReplicaSet" {
			seen.replicaSet = ref.Name
		}
	}
	return seen
}

// controls says whether rs is a ReplicaSet of the Deployment of the catalog, or a Job of its CronJob.
func (c *catalog) controls(rs metav1.Object) bool {
	ref := metav1.GetControllerOf(rs)
	return ref != nil && ref.UID == c.uid
}

// belongs says whether the pod called name is a pod of the workload.
func (c *catalog) belongs(name string, pod *seenPod) bool {
	if c.resource == resourcePods {
		// A Pod that was named with its UID is that object: one made again under its name is another.
		return name == c.name && (c.uid == "" || pod.uid == c.uid)
	}
	workload := Workload{Resource: c.resource, Name: c.name, UID: c.uid, ReplicaSets: c.owned, ByName: c.byName}
	return workload.Owns(pod.controller, pod.replicaSet, pod.hash)
}

// podsOf is the names of the pods that the controller with this UID controls.
func (c *catalog) podsOf(controller types.UID) []string {
	var names []string
	for name, pod := range c.pods {
		if pod.controller == controller {
			names = append(names, name)
		}
	}
	return names
}

// reconcile compares the sources the pods called names should have with what the SDK was told, and
// returns the events that bring the two together, pod by pod in the order of their names. A source
// is updated when what the SDK holds of it differs from what it should be; a source that has a new
// instance carries the reason the container it replaces ended.
func (c *catalog) reconcile(names ...string) []siglogs.SourceEvent {
	slices.Sort(names)
	var events []siglogs.SourceEvent
	for _, name := range slices.Compact(names) {
		events = append(events, c.reconcilePod(name)...)
	}
	return events
}

func (c *catalog) reconcilePod(name string) []siglogs.SourceEvent {
	var want []podSource
	if seen := c.pods[name]; seen != nil && c.belongs(name, seen) {
		want = seen.sources
	}
	have := c.told[name]
	next := make(map[string]siglogs.LogSource, len(want))
	var events []siglogs.SourceEvent
	for _, source := range want {
		old, known := have[source.ID]
		if c.readsOn(source, old) {
			source.Instance = old.Instance
		}
		next[source.ID] = source.LogSource
		if c.note != nil {
			c.note(source.ID, c.pods[name].uid)
		}
		if source.Instance != "" {
			c.runs[source.Instance] = source.fate.runs
		}
		switch {
		case !known:
			events = append(events, siglogs.SourceEvent{Type: siglogs.SourceAdded, Source: source.LogSource})
		case !sourceEqual(old, source.LogSource):
			event := siglogs.SourceEvent{Type: siglogs.SourceUpdated, Source: source.LogSource}
			if old.Instance != "" && old.Instance != source.Instance {
				event.Reason = c.restartOf(source)
			}
			events = append(events, event)
		}
	}
	for _, id := range slices.Sorted(maps.Keys(have)) {
		if _, kept := next[id]; !kept {
			events = append(events, siglogs.SourceEvent{Type: siglogs.SourceRemoved, Source: siglogs.LogSource{ID: id}})
			if c.note != nil {
				c.note(id, "")
			}
		}
	}
	if len(next) == 0 {
		delete(c.told, name)
	} else {
		c.told[name] = next
		c.had = true
	}
	return events
}

// readsOn says whether source, which opensAfresh gave no instance, is told with the one it had, because the stream of that instance was opened. A source
// whose instance changes is another to the SDK, which cuts the old stream after siglogs.ReplaceGrace, and a pod may take longer to end.
func (c *catalog) readsOn(source podSource, old siglogs.LogSource) bool {
	return source.Instance == "" && old.Instance != "" && old.Instance == source.fate.instance &&
		c.lastRead != nil && c.lastRead(source.ID) == old.Instance
}

// missingRun is added to the reason of a restart where a container ran between the one that was last read and the new one.
const missingRun = "some lines may be missing"

// restartOf is why source has a new instance: how the container before it ended, and, where more than one has run since the one
// that was last read, that lines are missing.
func (c *catalog) restartOf(source podSource) string {
	if c.lastRead == nil {
		return source.restart
	}
	before, known := c.runs[c.lastRead(source.ID)]
	switch {
	case !known || source.fate.runs <= before+1:
		return source.restart
	case source.restart == "":
		return missingRun
	}
	return source.restart + "; " + missingRun
}

func sourceEqual(a, b siglogs.LogSource) bool {
	return a.ID == b.ID && a.Kind == b.Kind && a.Label == b.Label && a.Default == b.Default && a.Instance == b.Instance &&
		maps.Equal(a.Labels, b.Labels) && slices.Equal(a.Rank, b.Rank)
}
