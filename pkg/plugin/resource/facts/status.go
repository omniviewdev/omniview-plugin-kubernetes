package facts

import (
	"math"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// The status facts are the numbers and words the plugin already shows for these
// kinds, so that history keeps what a person looked at: the Phase and Restarts
// columns of the Pods table (resourcers/corev1/pod.go), the replica counts of the
// workload tables (resourcers/appsv1/definitions.go) and what the health
// assessors read (resourcers/health_assessors.go). The assessors decode typed
// objects from record bodies and these read the informer's object in place, one
// pass with no decode; TestStatusFactsAgreeWithHealth (resourcers) pins that the
// two answer alike.

// DefaultReplicas is the desired count of a Deployment or a StatefulSet whose
// manifest leaves spec.replicas out. The health assessors read the same default.
const DefaultReplicas = 1

var (
	// A phase is a state with a few values, and each change of it is an event
	// worth a timeline. The restarts are a counter that grows with every crash
	// loop: the last count is what a person looks for, so a version keeps it.
	podStatusFields = []resource.FactField{
		{Name: Phase, Kind: resource.FactKindString, Track: resource.FactTrackChanges, Description: "Phase of the Pod as the Pods table shows it: Terminating once the Pod is being deleted, else status.phase."},
		{Name: Restarts, Kind: resource.FactKindNumber, Track: resource.FactTrackLatest, Description: "Restarts of the regular containers, summed."},
	}
	// Scaling and readiness are the events of a workload: how many replicas it
	// wants and how many are ready, at each moment.
	replicaFields = []resource.FactField{
		{Name: DesiredReplicas, Kind: resource.FactKindNumber, Track: resource.FactTrackChanges, Description: "Replicas the workload wants: spec.replicas (1 when it is left out) of a Deployment or StatefulSet, the nodes that should run a Pod for a DaemonSet."},
		{Name: ReadyReplicas, Kind: resource.FactKindNumber, Track: resource.FactTrackChanges, Description: "Replicas that are ready: status.readyReplicas, or status.numberReady for a DaemonSet."},
	}
	// A node that is not ready is the event of a node.
	nodeStatusFields = []resource.FactField{
		{Name: Ready, Kind: resource.FactKindBool, Track: resource.FactTrackChanges, Description: "Whether the Ready condition of the node is True; false when it is False or Unknown."},
	}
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
	{"apps", "deployments"}:  {replicaFields, replicatedStatus},
	{"apps", "statefulsets"}: {replicaFields, replicatedStatus},
	{"apps", "daemonsets"}:   {replicaFields, daemonSetStatus},
	{"", "nodes"}:            {nodeStatusFields, nodeStatus},
}

// Observations share the facts of a status that is a few words or small whole
// numbers, which a status-only update derives again and again: they are read-only.
const sharedNumbers = 256

var (
	phaseTerminating = resource.StringFact("Terminating")
	phaseFacts       = map[string]resource.FactValue{
		"Pending": resource.StringFact("Pending"), "Running": resource.StringFact("Running"),
		"Succeeded": resource.StringFact("Succeeded"), "Failed": resource.StringFact("Failed"),
		"Unknown": resource.StringFact("Unknown"),
	}
	smallNumbers = func() (numbers [sharedNumbers]resource.FactValue) {
		for i := range numbers {
			numbers[i] = resource.NumberFact(float64(i))
		}
		return numbers
	}()
	nodeReady, nodeNotReady = resource.BoolFact(true), resource.BoolFact(false)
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

// podStatus derives the phase the Pods table shows, which is Terminating once
// the Pod is being deleted, and the restarts of its regular containers, as that
// table sums them. A Pod no container has reported on has no restarts to tell.
func podStatus(object map[string]any, facts map[string]resource.FactValue) {
	metadata, _ := object["metadata"].(map[string]any)
	status, _ := object["status"].(map[string]any)
	if deleting, _ := metadata["deletionTimestamp"].(string); deleting != "" {
		facts[Phase] = phaseTerminating
	} else if phase, _ := status["phase"].(string); phase != "" && len(phase) <= resource.MaxFactTextBytes {
		if shared, ok := phaseFacts[phase]; ok {
			facts[Phase] = shared
		} else {
			facts[Phase] = resource.StringFact(phase)
		}
	}
	containers, _ := status["containerStatuses"].([]any)
	if len(containers) == 0 || len(containers) > maxContainers {
		return
	}
	var restarts int64
	for _, value := range containers {
		container, _ := value.(map[string]any)
		n, _ := count(container, "restartCount")
		restarts += n
	}
	facts[Restarts] = numberFact(restarts)
}

// replicatedStatus derives the replicas a Deployment or a StatefulSet wants and
// the ones that are ready.
func replicatedStatus(object map[string]any, facts map[string]resource.FactValue) {
	spec, _ := object["spec"].(map[string]any)
	if value, set := spec["replicas"]; !set {
		facts[DesiredReplicas] = numberFact(DefaultReplicas)
	} else if n, ok := integer(value); ok && n >= 0 {
		facts[DesiredReplicas] = numberFact(n)
	}
	if status, ok := object["status"].(map[string]any); ok {
		if n, ok := count(status, "readyReplicas"); ok {
			facts[ReadyReplicas] = numberFact(n)
		}
	}
}

// daemonSetStatus derives the nodes that should run a Pod of a DaemonSet and the
// ones that do. A DaemonSet no controller has reported on has neither to tell.
func daemonSetStatus(object map[string]any, facts map[string]resource.FactValue) {
	status, ok := object["status"].(map[string]any)
	if !ok {
		return
	}
	if n, ok := count(status, "desiredNumberScheduled"); ok {
		facts[DesiredReplicas] = numberFact(n)
	}
	if n, ok := count(status, "numberReady"); ok {
		facts[ReadyReplicas] = numberFact(n)
	}
}

// maxConditions bounds a condition list worth reading; a longer one says nothing.
const maxConditions = 64

// nodeStatus derives whether the Ready condition of a node is True. A node that
// reports no Ready condition has no readiness to tell.
func nodeStatus(object map[string]any, facts map[string]resource.FactValue) {
	status, _ := object["status"].(map[string]any)
	conditions, _ := status["conditions"].([]any)
	if len(conditions) > maxConditions {
		return
	}
	for _, value := range conditions {
		condition, _ := value.(map[string]any)
		if kind, _ := condition["type"].(string); kind != "Ready" {
			continue
		}
		switch state, _ := condition["status"].(string); state {
		case "True":
			facts[Ready] = nodeReady
		case "False", "Unknown":
			facts[Ready] = nodeNotReady
		}
		return
	}
}
