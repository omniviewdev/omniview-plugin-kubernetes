// Package health says how workloads stand. It reads nothing: it judges objects
// that somebody else read, and never fills a gap with a guess.
package health

import (
	"cmp"
	"regexp"
	"slices"
	"strings"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

type Word string

const (
	Ready        Word = "ready"
	Progressing  Word = "progressing"
	Degraded     Word = "degraded"
	Missing      Word = "missing" // the manifest has it and the cluster does not
	ScaledToZero Word = "scaledToZero"
	NoWorkloads  Word = "noWorkloads"
	NoNodes      Word = "noNodes" // a DaemonSet that no node matches
	NotObserved  Word = "notObserved"
)

// Counts are the replicas of a workload.
type Counts struct {
	Ready, Desired, Updated, Unavailable int64
	// NoUpdated says that the kind does not count what is up to date.
	NoUpdated bool
}

// Verdict is the word for one workload.
type Verdict struct {
	Word Word
	// Problem marks a named condition, not ordinary waiting.
	Problem bool
	// Reason and Message are the ones Kubernetes reported, never our own reading of them.
	Reason, Message string
	// Since is when the condition changed, which is not when its cause began.
	Since string
	// Counted is false for a workload that has no replicas to count, such as a Job.
	Counted bool
	Counts
}

type kind struct{ group, kind string }

// rules are the kinds that this package judges, by the name of their collection too.
var rules = map[kind]struct {
	resource string
	judge    func(*unstructured.Unstructured) Verdict
}{
	{"apps", "Deployment"}:        {"deployments", deployment},
	{"apps", "StatefulSet"}:       {"statefulsets", statefulSet},
	{"apps", "DaemonSet"}:         {"daemonsets", daemonSet},
	{"apps", "ReplicaSet"}:        {"replicasets", replicaSet},
	{"", "ReplicationController"}: {"replicationcontrollers", replicaSet},
	{"batch", "Job"}:              {"jobs", job},
	{"", "Pod"}:                   {"pods", pod},
}

// Of judges one workload object. The second answer is false for a kind that runs no Pods or that no rule knows.
func Of(object *unstructured.Unstructured) (Verdict, bool) {
	group, _, named := strings.Cut(object.GetAPIVersion(), "/")
	if !named {
		group = ""
	}
	rule, ok := rules[kind{group, object.GetKind()}]
	if !ok {
		return Verdict{}, false
	}
	return rule.judge(object), true
}

// Judged says that Of has a rule for the kind, so its absence or a refused read matters.
func Judged(group, name string) bool {
	_, ok := rules[kind{group, name}]
	return ok
}

// JudgedResource is Judged by the name of a collection.
func JudgedResource(group, resource string) bool {
	for kind, rule := range rules {
		if kind.group == group && rule.resource == resource {
			return true
		}
	}
	return false
}

func number(object *unstructured.Unstructured, fallback int64, path ...string) int64 {
	n, ok, err := unstructured.NestedInt64(object.Object, path...)
	if !ok || err != nil {
		return fallback
	}
	return n
}

type condition struct{ status, reason, message, since string }

func conditionOf(object *unstructured.Unstructured, name string) condition {
	for _, item := range listAt(object.Object, "status", "conditions") {
		fields, _ := item.(map[string]any)
		if text(fields, "type") == name {
			return condition{text(fields, "status"), text(fields, "reason"), text(fields, "message"), text(fields, "lastTransitionTime")}
		}
	}
	return condition{}
}

// listAt reads a list without a copy: the object is shared, and nobody here changes it.
func listAt(fields map[string]any, path ...string) []any {
	value, _, _ := unstructured.NestedFieldNoCopy(fields, path...)
	list, _ := value.([]any)
	return list
}

func text(fields map[string]any, name string) string {
	value, _ := fields[name].(string)
	return value
}

func (v Verdict) told(c condition, problem bool) Verdict {
	v.Problem, v.Reason, v.Message, v.Since = problem, word(c.reason), message(c.message), c.since
	return v
}

// A message can quote anything: an admission webhook repeats the object that it refused. Only the
// sentences of Kubernetes itself are told, with the names of objects in them.
var (
	reasonWord = regexp.MustCompile(`^[A-Z][A-Za-z0-9]{0,63}$`)
	sentences  = regexp.MustCompile(`^(?:ReplicaSet "[a-z0-9.-]{1,253}" (?:has timed out progressing|is progressing|has successfully progressed)\.|` +
		`Deployment (?:has minimum availability|does not have minimum availability|is paused|is resumed)\.?|Created new replica set "[a-z0-9.-]{1,253}"|` +
		`Job has reached the specified backoff limit|Job was active longer than specified deadline|Job suspended|` +
		`containers with (?:unready|incomplete) status: \[[a-z0-9 -]{0,253}\]|` +
		`The node was low on resource: (?:memory|ephemeral-storage|pids|inodes)\.|Pod was active on the node longer than the specified deadline)$`)
	causes = []struct{ holds, told string }{
		{"exceeded quota", "A quota of the namespace refused Pods."},
		{"admission webhook", "An admission webhook refused Pods."},
		{"violates PodSecurity", "The Pod security level of the namespace refused Pods."},
		{"is forbidden", "The API server refused Pods."},
	}
)

const withheld = "Details withheld."

func word(reason string) string {
	if reason != "" && !reasonWord.MatchString(reason) {
		return "Unknown"
	}
	return reason
}

func message(text string) string {
	if text == "" || sentences.MatchString(text) {
		return text
	}
	for _, cause := range causes {
		if strings.Contains(text, cause.holds) {
			return cause.told + " " + withheld
		}
	}
	return withheld
}

// stale is rule 1: the controller has not seen the newest spec, so its status describes an older one.
func stale(object *unstructured.Unstructured) bool {
	return number(object, 0, "status", "observedGeneration") < object.GetGeneration()
}

// settle applies the rules after the named problems. waiting says that a rollout still runs.
func (v Verdict) settle(object *unstructured.Unstructured, waiting bool) Verdict {
	switch {
	case object.GetDeletionTimestamp() != nil:
		v.Word, v.Reason = Progressing, "Terminating"
	case stale(object):
		v.Word = Progressing
	case v.Desired == 0 && v.Ready == 0:
		v.Word = ScaledToZero
	case v.Ready < v.Desired && !waiting:
		v.Word = Degraded
	case v.Ready < v.Desired, v.Updated < v.Desired, v.Unavailable > 0:
		v.Word = Progressing
	default:
		v.Word = Ready
	}
	return v
}

func deployment(object *unstructured.Unstructured) Verdict {
	v := Verdict{
		Counted: true, Counts: Counts{
			Desired: number(object, 1, "spec", "replicas"), Ready: number(object, 0, "status", "readyReplicas"),
			Updated: number(object, 0, "status", "updatedReplicas"), Unavailable: number(object, 0, "status", "unavailableReplicas"),
		},
	}
	progress := conditionOf(object, "Progressing")
	// A paused Deployment, and one without a deadline, report no rollout: then only the counts say whether one runs.
	waiting := v.Updated < v.Desired || slices.Contains([]string{"NewReplicaSetCreated", "FoundNewReplicaSet", "ReplicaSetUpdated"}, progress.reason)
	// A status about an older spec proves no problem of the newest one.
	if !stale(object) && v.Desired > 0 {
		failed := conditionOf(object, "ReplicaFailure")
		switch {
		case progress.status == "False":
			return v.stopped(progress)
		case failed.status == "True":
			return v.stopped(failed)
		case progress.reason == "DeploymentPaused" && v.Updated < v.Desired:
			v.Word = Progressing
			return v.told(progress, true)
		}
	}
	v = v.settle(object, waiting)
	if available := conditionOf(object, "Available"); v.Word == Degraded && available.status == "False" {
		return v.told(available, false)
	}
	return v
}

// stopped is a rollout with a named problem. The Pods that it did not replace can all be ready.
func (v Verdict) stopped(c condition) Verdict {
	v.Word = Progressing
	if v.Ready < v.Desired {
		v.Word = Degraded
	}
	return v.told(c, true)
}

// unavailable counts the replicas that do not serve. A controller that is too old to count the available
// ones leaves the ready ones, unless a Pod has to stay ready for some time first.
func unavailable(object *unstructured.Unstructured, desired, ready int64) int64 {
	if number(object, 0, "spec", "minReadySeconds") > 0 {
		ready = 0
	}
	return max(0, desired-number(object, ready, "status", "availableReplicas"))
}

func statefulSet(object *unstructured.Unstructured) Verdict {
	v := Verdict{Counted: true, Counts: Counts{Desired: number(object, 1, "spec", "replicas"), Ready: number(object, 0, "status", "readyReplicas")}}
	v.Updated, v.Unavailable = number(object, 0, "status", "updatedReplicas"), unavailable(object, v.Desired, v.Ready)
	current, _, _ := unstructured.NestedString(object.Object, "status", "currentRevision")
	update, _, _ := unstructured.NestedString(object.Object, "status", "updateRevision")
	strategy, _, _ := unstructured.NestedString(object.Object, "spec", "updateStrategy", "type")
	// Pods that the person chose to leave on the old revision are not a rollout that waits. A partition is
	// the first ordinal to update, and ordinals need not start at 0.
	kept := max(0, number(object, 0, "spec", "updateStrategy", "rollingUpdate", "partition")-number(object, 0, "spec", "ordinals", "start"))
	switch {
	case strategy == "OnDelete":
		kept = v.Desired
	case current == update:
		kept = 0 // Every Pod belongs on the one revision.
	}
	expected := v.Desired - min(kept, v.Desired)
	waiting := number(object, 0, "status", "replicas") < v.Desired || v.Updated < expected
	settled := v
	if v.Updated >= expected {
		settled.Updated = v.Desired
	}
	settled = settled.settle(object, waiting)
	v.Word, v.Reason = settled.Word, settled.Reason
	return v
}

func daemonSet(object *unstructured.Unstructured) Verdict {
	v := Verdict{
		Counted: true, Counts: Counts{
			Desired: number(object, 0, "status", "desiredNumberScheduled"), Ready: number(object, 0, "status", "numberReady"),
			Updated: number(object, 0, "status", "updatedNumberScheduled"), Unavailable: number(object, 0, "status", "numberUnavailable"),
		},
	}
	settled := v
	if strategy, _, _ := unstructured.NestedString(object.Object, "spec", "updateStrategy", "type"); strategy == "OnDelete" {
		settled.Updated = v.Desired
	}
	waiting := settled.Updated < v.Desired || number(object, 0, "status", "currentNumberScheduled") < v.Desired
	settled = settled.settle(object, waiting)
	if v.Word, v.Reason = settled.Word, settled.Reason; v.Word == ScaledToZero {
		v.Word = NoNodes
	}
	return v
}

func replicaSet(object *unstructured.Unstructured) Verdict {
	v := Verdict{Counted: true, Counts: Counts{Desired: number(object, 1, "spec", "replicas"), Ready: number(object, 0, "status", "readyReplicas"), NoUpdated: true}}
	v.Updated, v.Unavailable = v.Desired, unavailable(object, v.Desired, v.Ready)
	if failed := conditionOf(object, "ReplicaFailure"); failed.status == "True" && !stale(object) && v.Desired > 0 {
		return v.stopped(failed)
	}
	v = v.settle(object, number(object, 0, "status", "replicas") < v.Desired)
	v.Updated = 0
	return v
}

// A Job counts tries, not replicas, so it never adds to the replicas of the whole.
func job(object *unstructured.Unstructured) Verdict {
	if failed := conditionOf(object, "Failed"); failed.status == "True" {
		return Verdict{Word: Degraded}.told(failed, true)
	}
	if conditionOf(object, "Complete").status == "True" {
		return Verdict{Word: Ready}
	}
	if suspended := conditionOf(object, "Suspended"); suspended.status == "True" {
		return Verdict{Word: ScaledToZero}.told(suspended, false)
	}
	return Verdict{Word: Progressing}
}

func pod(object *unstructured.Unstructured) Verdict {
	phase, _, _ := unstructured.NestedString(object.Object, "status", "phase")
	ready := conditionOf(object, "Ready")
	v := Verdict{Counted: true, Counts: Counts{Desired: 1, Unavailable: 1, NoUpdated: true}}
	switch {
	case phase == "Succeeded":
		return Verdict{Word: Ready}
	case phase == "Unknown": // The node does not answer.
		return Verdict{Word: NotObserved}
	case phase == "Failed":
		v.Word, v.Problem = Degraded, true
		reason, _, _ := unstructured.NestedString(object.Object, "status", "reason")
		text, _, _ := unstructured.NestedString(object.Object, "status", "message")
		v.Reason, v.Message, v.Since = word(reason), message(text), ready.since
	case object.GetDeletionTimestamp() != nil:
		v.Word, v.Reason = Progressing, "Terminating"
	case ready.status == "True":
		v.Word, v.Ready, v.Unavailable = Ready, 1, 0
	case phase == "Running":
		v.Word = Degraded
		return v.told(ready, false)
	default:
		v.Word = Progressing
		return v.told(ready, false)
	}
	return v
}

// Unnamed says that replicas are missing and nothing says why.
func (v Verdict) Unnamed() bool { return v.Word == Degraded && !v.Problem }

// Hopeful is the same workload on its way up.
func (v Verdict) Hopeful() Verdict {
	v.Word, v.Reason, v.Message, v.Since = Progressing, "", "", ""
	return v
}

// After corrects a verdict by the one before it. A Deployment that gets more replicas reports no rollout, and
// nor does the last Pod of a StatefulSet, so the counts alone look as if Pods were lost.
func (v Verdict) After(before Verdict) Verdict {
	more := v.Desired > before.Desired && v.Ready >= before.Ready && before.Word != Degraded
	if v.Unnamed() && before.Counted && !before.Problem && (before.Word == Progressing || more) {
		return v.Hopeful()
	}
	return v
}

// Workload is a judged object. ID is whatever the caller names objects by.
type Workload struct {
	ID string
	Verdict
}

// Total is one word for all workloads: the worst of them.
type Total struct {
	Word    Word
	Problem bool
	// Counted is false when no controller has replicas, or when one was not read: a partial sum looks whole.
	Counted bool
	Counts
	// Reason, Message and Since are those of the first failing workload.
	Reason, Message, Since string
	// Failing names what to open first. Unobserved names the workloads that nobody could judge.
	Failing, Unobserved []string
}

func Sum(workloads []Workload) Total {
	out := Total{Word: NoWorkloads}
	if len(workloads) == 0 {
		return out
	}
	rows := slices.Clone(workloads)
	slices.SortStableFunc(rows, func(a, b Workload) int { return cmp.Compare(a.rank(), b.rank()) })
	worst := rows[0]
	out.Word, out.Problem = worst.Word, worst.Problem
	complete := true
	for _, w := range rows {
		out.Ready, out.Desired = out.Ready+w.Ready, out.Desired+w.Desired
		out.Updated, out.Unavailable = out.Updated+w.Updated, out.Unavailable+w.Unavailable
		out.Counted, out.NoUpdated = out.Counted || w.Counted, out.NoUpdated || w.NoUpdated
		switch w.Word {
		case NotObserved:
			out.Unobserved = append(out.Unobserved, w.ID)
			complete = false
		case Missing:
			out.Failing = append(out.Failing, w.ID)
			complete = false
		case Degraded:
			out.Failing = append(out.Failing, w.ID)
		case Progressing:
			if w.Problem {
				out.Failing = append(out.Failing, w.ID)
			}
		}
	}
	if len(out.Failing) != 0 {
		out.Reason, out.Message, out.Since = worst.Reason, worst.Message, worst.Since
	}
	if out.Counted = out.Counted && complete; !out.Counted {
		out.Counts = Counts{}
	}
	return out
}

// rank orders from the worst to the best. A proven problem stays true whatever else was not
// read, and a sum with something that was not read can never end as Ready.
func (w Workload) rank() int {
	switch {
	case w.Word == Degraded && w.Problem:
		return 0
	case w.Word == Degraded:
		return 1
	case w.Word == Missing:
		return 2
	case w.Problem:
		return 3
	case w.Word == NotObserved:
		return 4
	case w.Word == Progressing:
		return 5
	case w.Word == Ready:
		return 6
	}
	return 7
}
