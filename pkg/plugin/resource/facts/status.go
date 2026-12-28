package facts

import (
	"math"
	"slices"
	"time"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// Status is the word of the list. A resource's health is told from it and its
// role (GetHealth), so that both say the same of one object.

// defaultReplicas is the desired count of a Deployment or a StatefulSet whose
// manifest leaves spec.replicas out.
const defaultReplicas = 1

var (
	// The word can change on every retry. Keep it with the version an actual
	// change of role (or another tracked fact) makes.
	wordFields = []resource.FactField{
		{Name: Status, Kind: resource.FactKindString, Track: resource.FactTrackLatest, Description: "The state word shown in the list."},
		{Name: StatusRole, Kind: resource.FactKindString, Track: resource.FactTrackChanges, Description: "The list's role for the state word, absent for a word without a role."},
	}
	// Status, Phase and Restarts, and DesiredReplicas and ReadyReplicas of a Deployment below, are fields of the sets the point package publishes to other
	// plugins (ui/extension-points/index.ts): what each means is fixed for the set's major, not only its name and kind.
	//
	// A phase is a state with a few values, and each change of it is an event
	// worth a timeline. The restarts are a counter that grows with every crash
	// loop: the last count is what a person looks for, so a version keeps it.
	podStatusFields = slices.Concat(wordFields, []resource.FactField{
		{Name: Phase, Kind: resource.FactKindString, Track: resource.FactTrackChanges, Description: "Phase of the Pod as the Pods table shows it: Terminating once the Pod is being deleted, else status.phase."},
		{Name: Restarts, Kind: resource.FactKindNumber, Track: resource.FactTrackLatest, Description: "Restarts of the regular containers, summed; absent until each of them has reported its own."},
		{Name: Ready, Kind: resource.FactKindBool, Track: resource.FactTrackChanges, Description: "Whether all regular containers are ready, once container statuses are reported."},
		{Name: StartedAt, Kind: resource.FactKindNumber, Track: resource.FactTrackChanges, Description: "Pod status.startTime, in Unix milliseconds."},
		{Name: PodReady, Kind: resource.FactKindBool, Track: resource.FactTrackChanges, Description: "Whether the Pod's PodReady condition is True, which readiness gates can hold false while every container is ready. Absent while the Pod reports no such condition: unknown, never false."},
	})
	// The binding extractor also makes the grants links, in the same pass.
	bindingFields = []resource.FactField{
		{Name: Subjects, Kind: resource.FactKindStrings, Track: resource.FactTrackChanges, Description: "Up to 64 binding subjects as Kind/namespace/name, in declaration order."},
		{Name: SubjectCount, Kind: resource.FactKindNumber, Track: resource.FactTrackChanges, Description: "How many entries the binding's subjects hold, whatever the subjects fact kept (an entry with no kind or no name counts: it is missing from the fact)."},
		{Name: SubjectsCut, Kind: resource.FactKindBool, Track: resource.FactTrackChanges, Description: "True when an entry of the binding's subjects is missing from the subjects fact (more than 64, a text over the bound, no room in the recorded size, or an entry with no kind or no name)."},
	}
	// History's sensitive policy overrides the track: this time is available on
	// the observation only. No data key or value is read.
	configMapFields = []resource.FactField{
		{Name: DataChangedAt, Kind: resource.FactKindNumber, Track: resource.FactTrackChanges, Description: "Latest managedFields time of a manager of data, in Unix milliseconds."},
	}
	// Scaling and readiness are the events of a workload: how many replicas it
	// wants and how many are ready, at each moment.
	replicaFields = slices.Concat(wordFields, []resource.FactField{
		{Name: DesiredReplicas, Kind: resource.FactKindNumber, Track: resource.FactTrackChanges, Description: "Replicas the workload wants: spec.replicas (1 when it is left out) of a Deployment or StatefulSet, the nodes that should run a Pod for a DaemonSet."},
		{Name: ReadyReplicas, Kind: resource.FactKindNumber, Track: resource.FactTrackChanges, Description: "Replicas that are ready: status.readyReplicas, or status.numberReady for a DaemonSet."},
	})
	// A node that is not ready is the event of a node.
	nodeStatusFields = slices.Concat(wordFields, []resource.FactField{
		{Name: Ready, Kind: resource.FactKindBool, Track: resource.FactTrackChanges, Description: "Whether the Ready condition of the node is True; false when it is False or Unknown."},
	})
)

// statusFunc adds the status facts of one object to facts.
type statusFunc func(object map[string]any, facts map[string]resource.FactValue)

type statusKind struct {
	fields []resource.FactField
	derive statusFunc
}

// statusKinds are the kinds that declare status facts.
var statusKinds = map[groupResource]statusKind{
	pods:                     {podStatusFields, podStatus},
	{"apps", "deployments"}:  {replicaFields, replicatedStatus(deployment)},
	{"apps", "statefulsets"}: {replicaFields, replicatedStatus(statefulSetWorkload)},
	{"apps", "replicasets"}:  {wordFields, replicatedStatus(replicaSet)},
	{"apps", "daemonsets"}:   {replicaFields, daemonSetStatus},
	{"", "nodes"}:            {nodeStatusFields, nodeStatus},
	{"batch", "jobs"}:        {wordFields, jobStatus},
	{"batch", "cronjobs"}:    {wordFields, cronJobStatus},
	{"autoscaling", "horizontalpodautoscalers"}: {wordFields, autoscalerStatus},
	{"", "namespaces"}:                          {wordFields, phaseStatus},
	{"", "persistentvolumes"}:                   {wordFields, phaseStatus},
	{"", "persistentvolumeclaims"}:              {wordFields, phaseStatus},
	configMaps:                                  {configMapFields, configMapStatus},
}

// StatusOf is the word the list shows for an object of a kind and the role of that word, each empty where the object does not say. ok is false for a kind that has
// no state word.
func StatusOf(group, resourceName string, object map[string]any) (word, role string, ok bool) {
	kind := statusKinds[groupResource{group, resourceName}]
	if !slices.ContainsFunc(kind.fields, func(field resource.FactField) bool { return field.Name == Status }) {
		return "", "", false
	}
	found := map[string]resource.FactValue{}
	kind.derive(object, found)
	if key := (groupResource{group, resourceName}); !ownDeletion[key] {
		metadata, _ := object["metadata"].(map[string]any)
		leaving(metadata, found)
	}
	if said := found[Status].String; said != nil {
		word = *said
	}
	if said := found[StatusRole].String; said != nil {
		role = *said
	}
	return word, role, true
}

// Observations share the facts of a status that is a few words or small whole
// numbers, which a status-only update derives again and again: they are read-only.
const sharedNumbers = 256

var (
	smallNumbers = func() (numbers [sharedNumbers]resource.FactValue) {
		for i := range numbers {
			numbers[i] = resource.NumberFact(float64(i))
		}
		return numbers
	}()
	readyFact, notReadyFact = resource.BoolFact(true), resource.BoolFact(false)
)

func numberFact(n int64) resource.FactValue {
	if n >= 0 && n < sharedNumbers {
		return smallNumbers[n]
	}
	return resource.NumberFact(float64(n))
}

// integer reads a whole number of an unstructured object. The API machinery
// yields int64, and a test or another decoder may yield int or float64.
func integer(value any) (int64, bool) {
	switch n := value.(type) {
	case int64:
		return n, true
	case int:
		return int64(n), true
	case int32:
		return int64(n), true
	case float64:
		if n == math.Trunc(n) && math.Abs(n) < 1<<53 {
			return int64(n), true
		}
	}
	return 0, false
}

// count reads a status counter. The API leaves out a counter that is zero, so an
// absent one is zero; one that is present and is not a whole number of at least
// zero says nothing.
func count(status map[string]any, key string) (int64, bool) {
	value, present := status[key]
	if !present {
		return 0, true
	}
	n, ok := integer(value)
	return n, ok && n >= 0
}

func timestamp(value any) (int64, bool) {
	text, _ := value.(string)
	if text == "" {
		return 0, false
	}
	t, err := time.Parse(time.RFC3339, text)
	return t.UnixMilli(), err == nil
}

// configMapStatus reads field ownership, not the data or the names of its keys.
// Several managers can own parts of data; the entries are not time ordered.
func configMapStatus(object map[string]any, facts map[string]resource.FactValue) {
	metadata, _ := object["metadata"].(map[string]any)
	managers, _ := metadata["managedFields"].([]any)
	var latest int64
	var found bool
	for _, value := range managers {
		manager, _ := value.(map[string]any)
		fields, _ := manager["fieldsV1"].(map[string]any)
		if _, owns := fields["f:data"].(map[string]any); !owns {
			continue
		}
		if ms, ok := timestamp(manager["time"]); ok && (!found || ms > latest) {
			latest, found = ms, true
		}
	}
	if found {
		facts[DataChangedAt] = numberFact(latest)
	}
}

type replicaKind uint8

const (
	deployment replicaKind = iota
	statefulSetWorkload
	replicaSet
)

// replicatedStatus reads each count once. The numeric facts use the API's
// default for omitted spec.replicas. The list waits for a reported count and
// status before showing a word, and a ReplicaSet has only the word.
func replicatedStatus(kind replicaKind) statusFunc {
	return func(object map[string]any, facts map[string]resource.FactValue) {
		spec, _ := object["spec"].(map[string]any)
		status, _ := object["status"].(map[string]any)
		value, set := spec["replicas"]
		desired, valid := integer(value)
		ready, known := count(status, "readyReplicas")
		if kind != replicaSet {
			if !set {
				facts[DesiredReplicas] = numberFact(defaultReplicas)
			} else if valid && desired >= 0 {
				facts[DesiredReplicas] = numberFact(desired)
			}
			if status != nil && known {
				facts[ReadyReplicas] = numberFact(ready)
			}
		}
		if status == nil || !valid || desired < 0 || !known {
			return
		}
		available, _ := count(status, "availableReplicas")
		if kind == replicaSet {
			putStatus(facts, replicaSetState(desired, ready, available))
			return
		}
		paused, _ := spec["paused"].(bool)
		updated, _ := count(status, "updatedReplicas")
		putStatus(facts, workloadState(kind == deployment && paused, desired, ready, available, updated))
	}
}

func replicaSetState(desired, ready, available int64) string {
	switch {
	case desired == 0:
		return "Scaled to zero"
	case available == 0:
		return "Unavailable"
	case ready < desired:
		return "Partially ready"
	default:
		return "Ready"
	}
}

func workloadState(paused bool, desired, ready, available, updated int64) string {
	if paused {
		return "Paused"
	}
	if state := replicaSetState(desired, ready, available); state != "Ready" {
		return state
	}
	if updated < desired {
		return "Progressing"
	}
	return "Available"
}

// daemonSetStatus derives the nodes that should run a Pod of a DaemonSet and the
// ones that do. A DaemonSet no controller has reported on has neither to tell.
func daemonSetStatus(object map[string]any, facts map[string]resource.FactValue) {
	status, ok := object["status"].(map[string]any)
	if !ok {
		return
	}
	desired, hasDesired := count(status, "desiredNumberScheduled")
	ready, hasReady := count(status, "numberReady")
	if hasDesired {
		facts[DesiredReplicas] = numberFact(desired)
	}
	if hasReady {
		facts[ReadyReplicas] = numberFact(ready)
	}
	// Unlike numberAvailable and updatedNumberScheduled the API always
	// reports these two counts, even when zero. The list requires both.
	if !hasDesired || !hasReady || status["desiredNumberScheduled"] == nil || status["numberReady"] == nil {
		return
	}
	available, _ := count(status, "numberAvailable")
	updated, _ := count(status, "updatedNumberScheduled")
	putStatus(facts, workloadState(false, desired, ready, available, updated))
}

// nodeStatus derives whether the Ready condition of a node is True. A node that
// reports no Ready condition has no readiness to tell.
func nodeStatus(object map[string]any, facts map[string]resource.FactValue) {
	status, _ := object["status"].(map[string]any)
	conditions, _ := status["conditions"].([]any)
	if status == nil {
		return
	}
	for _, value := range conditions {
		condition, _ := value.(map[string]any)
		if kind, _ := condition["type"].(string); kind != "Ready" {
			continue
		}
		word := "NotReady"
		switch state, _ := condition["status"].(string); state {
		case "True":
			facts[Ready] = readyFact
			word = "Ready"
			spec, _ := object["spec"].(map[string]any)
			if cordoned, _ := spec["unschedulable"].(bool); cordoned {
				word = "Scheduling disabled"
			}
		case "False", "Unknown":
			facts[Ready] = notReadyFact
		}
		putStatus(facts, word)
		return
	}
	putStatus(facts, "Unknown")
}
