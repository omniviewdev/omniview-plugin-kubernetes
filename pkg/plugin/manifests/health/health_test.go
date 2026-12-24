package health

import (
	"testing"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"sigs.k8s.io/yaml"
)

func parsed(t *testing.T, text string) *unstructured.Unstructured {
	t.Helper()
	data, err := yaml.YAMLToJSON([]byte(text))
	if err != nil {
		t.Fatal(err)
	}
	object := new(unstructured.Unstructured)
	if err := object.UnmarshalJSON(data); err != nil {
		t.Fatal(err)
	}
	return object
}

// The first three were read from a local kind cluster. The Kubernetes plugin called the first one Available 1/1.
func TestWorkloads(t *testing.T) {
	for name, test := range map[string]struct {
		object  string
		word    Word
		problem bool
		reason  string
		ready   int64
		desired int64
	}{
		"shop/checkout, an upgrade that stopped while the old Pod serves": {`
apiVersion: apps/v1
kind: Deployment
metadata: {name: checkout, generation: 2}
spec: {replicas: 1}
status:
  availableReplicas: 1
  conditions:
  - {type: Available, status: "True", reason: MinimumReplicasAvailable, lastTransitionTime: "2026-12-23T19:01:10Z"}
  - {type: Progressing, status: "False", reason: ProgressDeadlineExceeded, message: 'ReplicaSet "checkout-cf999fb6b" has timed out progressing.', lastTransitionTime: "2026-12-23T19:11:12Z"}
  observedGeneration: 2
  readyReplicas: 1
  replicas: 2
  unavailableReplicas: 1
  updatedReplicas: 1`, Progressing, true, "ProgressDeadlineExceeded", 1, 1},
		"shop/pull-broken, an install that never served": {`
apiVersion: apps/v1
kind: Deployment
metadata: {name: pull-broken, generation: 1}
spec: {replicas: 1}
status:
  conditions:
  - {type: Available, status: "False", reason: MinimumReplicasUnavailable}
  - {type: Progressing, status: "False", reason: ProgressDeadlineExceeded}
  observedGeneration: 1
  replicas: 1
  unavailableReplicas: 1
  updatedReplicas: 1`, Degraded, true, "ProgressDeadlineExceeded", 0, 1},
		"shop/storefront": {`
apiVersion: apps/v1
kind: Deployment
metadata: {name: storefront, generation: 6}
spec: {replicas: 2}
status:
  availableReplicas: 2
  conditions:
  - {type: Progressing, status: "True", reason: NewReplicaSetAvailable}
  observedGeneration: 6
  readyReplicas: 2
  replicas: 2
  updatedReplicas: 2`, Ready, false, "", 2, 2},
		"a status about an older spec proves nothing": {`
apiVersion: apps/v1
kind: Deployment
metadata: {name: a, generation: 3}
spec: {replicas: 2}
status: {observedGeneration: 2, readyReplicas: 2, updatedReplicas: 2, conditions: [{type: Progressing, status: "False", reason: ProgressDeadlineExceeded}]}`, Progressing, false, "", 2, 2},
		"a rollout that runs": {`
apiVersion: apps/v1
kind: Deployment
metadata: {name: a, generation: 1}
spec: {replicas: 3}
status: {observedGeneration: 1, readyReplicas: 1, updatedReplicas: 3, unavailableReplicas: 2, conditions: [{type: Progressing, status: "True", reason: ReplicaSetUpdated}]}`, Progressing, false, "", 1, 3},
		"Pods that fail after the rollout ended": {`
apiVersion: apps/v1
kind: Deployment
metadata: {name: a, generation: 1}
spec: {replicas: 3}
status: {observedGeneration: 1, readyReplicas: 2, updatedReplicas: 3, unavailableReplicas: 1, conditions: [{type: Progressing, status: "True", reason: NewReplicaSetAvailable}, {type: Available, status: "True", reason: MinimumReplicasAvailable}]}`, Degraded, false, "", 2, 3},
		"a quota that refuses Pods": {`
apiVersion: apps/v1
kind: Deployment
metadata: {name: a, generation: 1}
spec: {replicas: 1}
status: {observedGeneration: 1, conditions: [{type: Progressing, status: "True", reason: ReplicaSetUpdated}, {type: ReplicaFailure, status: "True", reason: FailedCreate}]}`, Degraded, true, "FailedCreate", 0, 1},
		"scaled to zero, whatever stopped before": {`
apiVersion: apps/v1
kind: Deployment
metadata: {name: a, generation: 1}
spec: {replicas: 0}
status: {observedGeneration: 1, conditions: [{type: Progressing, status: "False", reason: ProgressDeadlineExceeded}]}`, ScaledToZero, false, "", 0, 0},
		"no replicas stated means one": {`
apiVersion: apps/v1
kind: Deployment
metadata: {name: a, generation: 1}
spec: {}
status: {observedGeneration: 1}`, Progressing, false, "", 0, 1},
		"a stateful set": {`
apiVersion: apps/v1
kind: StatefulSet
metadata: {name: a, generation: 1}
spec: {replicas: 3}
status: {observedGeneration: 1, replicas: 3, readyReplicas: 3, updatedReplicas: 3, currentRevision: a-1, updateRevision: a-1}`, Ready, false, "", 3, 3},
		"a stateful set in a rollout": {`
apiVersion: apps/v1
kind: StatefulSet
metadata: {name: a, generation: 2}
spec: {replicas: 3}
status: {observedGeneration: 2, replicas: 3, readyReplicas: 2, updatedReplicas: 1, currentRevision: a-1, updateRevision: a-2}`, Progressing, false, "", 2, 3},
		"a stateful set that lost a Pod": {`
apiVersion: apps/v1
kind: StatefulSet
metadata: {name: a, generation: 1}
spec: {replicas: 3}
status: {observedGeneration: 1, replicas: 3, readyReplicas: 2, updatedReplicas: 3, currentRevision: a-1, updateRevision: a-1}`, Degraded, false, "", 2, 3},
		"a partition keeps two Pods on purpose": {`
apiVersion: apps/v1
kind: StatefulSet
metadata: {name: a, generation: 2}
spec: {replicas: 3, updateStrategy: {type: RollingUpdate, rollingUpdate: {partition: 2}}}
status: {observedGeneration: 2, replicas: 3, readyReplicas: 3, updatedReplicas: 1, currentRevision: a-1, updateRevision: a-2}`, Ready, false, "", 3, 3},
		"a daemon set with a broken node": {`
apiVersion: apps/v1
kind: DaemonSet
metadata: {name: a, generation: 1}
status: {observedGeneration: 1, desiredNumberScheduled: 3, currentNumberScheduled: 3, updatedNumberScheduled: 3, numberReady: 2, numberUnavailable: 1}`, Degraded, false, "", 2, 3},
		"paused with all Pods new: nothing progresses": {`
apiVersion: apps/v1
kind: Deployment
metadata: {name: a, generation: 3}
spec: {replicas: 3, paused: true}
status: {observedGeneration: 3, replicas: 3, updatedReplicas: 3, readyReplicas: 1, unavailableReplicas: 2, conditions: [{type: Progressing, status: Unknown, reason: DeploymentPaused}, {type: Available, status: "False", reason: MinimumReplicasUnavailable}]}`, Degraded, false, "MinimumReplicasUnavailable", 1, 3},
		"no progress deadline, so no rollout is reported": {`
apiVersion: apps/v1
kind: Deployment
metadata: {name: a, generation: 1}
spec: {replicas: 3}
status: {observedGeneration: 1, replicas: 3, updatedReplicas: 3, unavailableReplicas: 3, conditions: [{type: Available, status: "False", reason: MinimumReplicasUnavailable}]}`, Degraded, false, "MinimumReplicasUnavailable", 0, 3},
		"a deployment that is being deleted": {`
apiVersion: apps/v1
kind: Deployment
metadata: {name: a, generation: 2, deletionTimestamp: "2026-12-23T19:01:10Z"}
spec: {replicas: 1}
status: {observedGeneration: 2, replicas: 1, updatedReplicas: 1, readyReplicas: 1, conditions: [{type: Progressing, status: "True", reason: NewReplicaSetAvailable}]}`, Progressing, false, "Terminating", 1, 1},
		"a stateful set whose Pods are ready and not yet available": {`
apiVersion: apps/v1
kind: StatefulSet
metadata: {name: a, generation: 1}
spec: {replicas: 3, minReadySeconds: 600}
status: {observedGeneration: 1, replicas: 3, readyReplicas: 3, availableReplicas: 0, updatedReplicas: 3, currentRevision: x, updateRevision: x}`, Progressing, false, "", 3, 3},
		"a stateful set rolled back before the end": {`
apiVersion: apps/v1
kind: StatefulSet
metadata: {name: a, generation: 3}
spec: {replicas: 3}
status: {observedGeneration: 3, replicas: 3, readyReplicas: 3, availableReplicas: 3, updatedReplicas: 2, currentRevision: x, updateRevision: x}`, Progressing, false, "", 3, 3},
		"a partition counts from the first ordinal": {`
apiVersion: apps/v1
kind: StatefulSet
metadata: {name: a, generation: 2}
spec: {replicas: 3, ordinals: {start: 5}, updateStrategy: {type: RollingUpdate, rollingUpdate: {partition: 6}}}
status: {observedGeneration: 2, replicas: 3, readyReplicas: 3, availableReplicas: 3, updatedReplicas: 0, currentRevision: x, updateRevision: y}`, Progressing, false, "", 3, 3},
		"a daemon set that no node matches": {`
apiVersion: apps/v1
kind: DaemonSet
metadata: {name: a, generation: 1}
status: {observedGeneration: 1, desiredNumberScheduled: 0}`, NoNodes, false, "", 0, 0},
		"a Pod on a lost node": {`
apiVersion: v1
kind: Pod
metadata: {name: a}
status: {phase: Unknown}`, NotObserved, false, "", 0, 0},
		"a job that failed": {`
apiVersion: batch/v1
kind: Job
metadata: {name: a}
status: {conditions: [{type: Failed, status: "True", reason: BackoffLimitExceeded}]}`, Degraded, true, "BackoffLimitExceeded", 0, 0},
		"a job that ended": {`
apiVersion: batch/v1
kind: Job
metadata: {name: a}
status: {conditions: [{type: Complete, status: "True"}]}`, Ready, false, "", 0, 0},
	} {
		got, ok := Of(parsed(t, test.object))
		if !ok || got.Word != test.word || got.Problem != test.problem || got.Reason != test.reason || got.Ready != test.ready || got.Desired != test.desired {
			t.Errorf("%s: %+v", name, got)
		}
	}
}

func TestUnavailableIsCountedAndNeverInvented(t *testing.T) {
	status := "status: {observedGeneration: 1, replicas: 3, readyReplicas: 1, availableReplicas: 1, updatedReplicas: 3, currentRevision: x, updateRevision: x}"
	set, _ := Of(parsed(t, "apiVersion: apps/v1\nkind: StatefulSet\nmetadata: {name: a, generation: 1}\nspec: {replicas: 3}\n"+status))
	if set.Unavailable != 2 || set.NoUpdated || set.Updated != 3 {
		t.Errorf("%+v", set)
	}
	replicas, _ := Of(parsed(t, "apiVersion: apps/v1\nkind: ReplicaSet\nmetadata: {name: a, generation: 1}\nspec: {replicas: 3}\n"+status))
	if replicas.Unavailable != 2 || !replicas.NoUpdated {
		t.Errorf("%+v", replicas)
	}
	if sum := Sum([]Workload{{"a", set}, {"b", replicas}}); sum.Unavailable != 4 || !sum.NoUpdated {
		t.Errorf("%+v", sum)
	}
}

func TestOnlyTheSentencesOfKubernetesAreTold(t *testing.T) {
	for text, want := range map[string]string{
		`ReplicaSet "checkout-cf999fb6b" has timed out progressing.`:                               `ReplicaSet "checkout-cf999fb6b" has timed out progressing.`,
		"Deployment does not have minimum availability.":                                           "Deployment does not have minimum availability.",
		`admission webhook "policy" denied the request: env DB_PASSWORD="hunter2x" is not allowed`: "An admission webhook refused Pods. Details withheld.",
		`pods "a-1" is forbidden: exceeded quota: hunter2x, requested: pods=1`:                     "A quota of the namespace refused Pods. Details withheld.",
		"hunter2x":                               "Details withheld.",
		"Deployment is paused. hunter2x":         "Details withheld.",
		`ReplicaSet "a" is progressing.` + "\nx": "Details withheld.",
		"":                                       "",
	} {
		if got := message(text); got != want {
			t.Errorf("%q: %q", text, got)
		}
	}
	if word("hunter 2x") != "Unknown" || word("FailedCreate") != "FailedCreate" {
		t.Error("a reason is one word")
	}
}

func TestOnlyKnownWorkloadsAreJudged(t *testing.T) {
	for _, text := range []string{
		"{apiVersion: v1, kind: Service, metadata: {name: a}}",
		"{apiVersion: kafka.strimzi.io/v1, kind: Kafka, metadata: {name: a}, status: {conditions: [{type: Ready, status: 'True'}]}}",
		"{apiVersion: example.com/v1, kind: Deployment, metadata: {name: a}, spec: {replicas: 1}, status: {readyReplicas: 1}}",
	} {
		if got, ok := Of(parsed(t, text)); ok {
			t.Errorf("%s: %+v", text, got)
		}
	}
}

func TestTheWorstWorkloadWinsAndAGapIsNeverReady(t *testing.T) {
	ready := Workload{"ready", Verdict{Word: Ready, Counted: true, Counts: Counts{Ready: 2, Desired: 2}}}
	waits := Workload{"waits", Verdict{Word: Progressing, Counted: true, Counts: Counts{Ready: 1, Desired: 2}}}
	stopped := Workload{"stopped", Verdict{Word: Progressing, Problem: true, Reason: "ProgressDeadlineExceeded", Counted: true, Counts: Counts{Ready: 1, Desired: 1}}}
	degraded := Workload{"degraded", Verdict{Word: Degraded, Counted: true, Counts: Counts{Desired: 1}}}
	job := Workload{"job", Verdict{Word: Ready}}
	zero := Workload{"zero", Verdict{Word: ScaledToZero, Counted: true}}
	denied := Workload{"denied", Verdict{Word: NotObserved}}
	missing := Workload{"missing", Verdict{Word: Missing}}
	for _, test := range []struct {
		name    string
		of      []Workload
		word    Word
		counted bool
		ready   int64
		desired int64
		failing int
	}{
		{"nothing runs", nil, NoWorkloads, false, 0, 0, 0},
		{"all ready", []Workload{ready, ready, job}, Ready, true, 4, 4, 0},
		{"only a job", []Workload{job}, Ready, false, 0, 0, 0},
		{"one waits", []Workload{ready, waits}, Progressing, true, 3, 4, 0},
		{"a named problem before ordinary waiting", []Workload{waits, stopped}, Progressing, true, 2, 3, 1},
		{"degraded before all", []Workload{ready, stopped, degraded}, Degraded, true, 3, 4, 2},
		{"all at zero", []Workload{zero}, ScaledToZero, true, 0, 0, 0},
		{"one at zero", []Workload{zero, ready}, Ready, true, 2, 2, 0},
		{"denied is never ready", []Workload{ready, denied, waits}, NotObserved, false, 0, 0, 0},
		{"a proven problem stays, without a partial sum", []Workload{denied, stopped}, Progressing, false, 0, 0, 1},
		{"missing", []Workload{ready, missing, denied}, Missing, false, 0, 0, 1},
	} {
		got := Sum(test.of)
		if got.Word != test.word || got.Counted != test.counted || got.Ready != test.ready || got.Desired != test.desired || len(got.Failing) != test.failing {
			t.Errorf("%s: %+v", test.name, got)
		}
	}
	if got := Sum([]Workload{waits, stopped}); got.Reason != "ProgressDeadlineExceeded" || !got.Problem || got.Failing[0] != "stopped" {
		t.Errorf("%+v", got)
	}
}
