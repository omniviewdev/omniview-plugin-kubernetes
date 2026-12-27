package facts

import (
	"slices"
	"strings"
	"sync"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// The workloads that their Pods do not explain, and the Pods that stay, for the checks of the workload pack. As for the cluster pack, a fact holds the times of the
// object, and one whose time cannot be read has none.
const (
	StuckCreating    = "stuckCreating"
	StuckTerminating = "stuckTerminating"
	FailedPod        = "failedPod"
	Rollout          = "rollout"
	Outcome          = "outcome"
	LastRun          = "lastRun"
)

// stuckCreating says whether a Pending Pod was given a node and only waits for its containers to be made, which container, and since when: since it was scheduled,
// or since its last init container ended. A Pod whose init container is at work or restarting waits for that. One whose kubelet has reported no container waits
// too.
func stuckCreating(object, status map[string]any) (container, since string, ok bool) {
	conditions, _ := status["conditions"].([]any)
	scheduled := false
	for _, value := range conditions {
		if condition, _ := value.(map[string]any); condition["type"] == "PodScheduled" {
			scheduled, since = condition["status"] == "True", readableTime(condition["lastTransitionTime"])
			break
		}
	}
	if !scheduled {
		return "", "", false
	}
	initStatuses, _ := status["initContainerStatuses"].([]any)
	var sidecars []string
	if len(initStatuses) > 0 {
		spec, _ := object["spec"].(map[string]any)
		declared, _ := spec["initContainers"].([]any)
		for _, value := range declared {
			if init, _ := value.(map[string]any); init["restartPolicy"] == "Always" {
				sidecars = append(sidecars, text(init, "name"))
			}
		}
	}
	for _, value := range initStatuses {
		init, _ := value.(map[string]any)
		state, _ := init["state"].(map[string]any)
		restarts, _ := count(init, "restartCount")
		sidecar := slices.Contains(sidecars, text(init, "name"))
		ended, done := state["terminated"].(map[string]any)
		exit, _ := count(ended, "exitCode")
		// One that is at work, or restarting, is waited for. One that restarted and then ended well is not.
		if state["running"] != nil && !sidecar || restarts > 0 && state["running"] == nil && (!done || exit != 0) {
			return "", "", false
		}
		if done && !sidecar {
			if finished := readableTime(ended["finishedAt"]); finished == "" {
				since = ""
			} else if since != "" {
				since = max(since, finished)
			}
		}
	}
	statuses, _ := status["containerStatuses"].([]any)
	for _, value := range statuses {
		each, _ := value.(map[string]any)
		state, _ := each["state"].(map[string]any)
		waiting, _ := state["waiting"].(map[string]any)
		if reason := text(waiting, "reason"); reason == "ContainerCreating" || reason == "PodInitializing" {
			return text(each, "name"), since, true
		}
	}
	return "", since, len(statuses) == 0 && len(initStatuses) == 0
}

// stuckTerminating puts a Pod that is being deleted. The API server writes into deletionTimestamp when the grace time ends.
func stuckTerminating(metadata map[string]any, facts map[string]resource.FactValue) {
	var finalizers []string
	declared, _ := metadata["finalizers"].([]any)
	for _, value := range declared {
		if name, _ := value.(string); name != "" {
			finalizers = append(finalizers, name)
		}
	}
	held := strings.Join(finalizers, ", ")
	if held == "" {
		held = "none"
	}
	putProblem(facts, StuckTerminating, map[string]string{"finalizers": held, "since": readableTime(metadata["deletionTimestamp"])})
	podOwner(metadata, facts)
}

// failedPod puts a Pod that failed and stays. One of a Job is the Job's to say, and one of another controller is replaced, unless it was evicted.
func failedPod(status, metadata map[string]any, facts map[string]resource.FactValue) {
	controller := controllerKind(metadata)
	reason := text(status, "reason")
	if controller == "Job" || controller != "" && reason != "Evicted" {
		return
	}
	// The Pod ended when the last of what says so did.
	ended := ""
	conditions, _ := status["conditions"].([]any)
	for _, value := range conditions {
		if condition, _ := value.(map[string]any); condition["type"] == "Ready" || condition["type"] == "DisruptionTarget" {
			ended = max(ended, readableTime(condition["lastTransitionTime"]))
		}
	}
	cause := "Error"
	statuses, _ := status["containerStatuses"].([]any)
	for _, value := range statuses {
		container, _ := value.(map[string]any)
		state, _ := container["state"].(map[string]any)
		terminated, _ := state["terminated"].(map[string]any)
		ended = max(ended, readableTime(terminated["finishedAt"]))
		if terminated["reason"] == "OOMKilled" {
			cause = "OOMKilled"
		}
	}
	// A Pod that its node turned away has no condition and no container: it ended when it was taken.
	if ended == "" {
		ended = readableTime(status["startTime"])
	}
	if reason == "" {
		reason = cause
	}
	putProblem(facts, FailedPod, map[string]string{"reason": reason, "since": ended})
	podOwner(metadata, facts)
}

// controllerKind is the kind of the owner that controls an object, or empty.
func controllerKind(metadata map[string]any) string {
	owners, _ := metadata["ownerReferences"].([]any)
	for _, value := range owners {
		if owner, _ := value.(map[string]any); owner["controller"] == true {
			return text(owner, "kind")
		}
	}
	return ""
}

func deploymentProblems(object, metadata map[string]any, facts map[string]resource.FactValue) {
	spec, _ := object["spec"].(map[string]any)
	if replicas, present := spec["replicas"]; metadata["deletionTimestamp"] != nil || present && replicas == int64(0) {
		return
	}
	refused, _ := conditionSaid(object, "ReplicaFailure")
	progressing, _ := conditionSaid(object, "Progressing")
	// FailedDelete refuses no new Pod.
	cannot := refused.status == "True" && refused.reason != "FailedDelete"
	// What refuses the Pods is why the rollout does not end, and says more.
	stuck := !cannot && spec["paused"] != true && progressing.status == "False" && progressing.reason == "ProgressDeadlineExceeded"
	if !cannot && !stuck {
		return
	}
	values := map[string]string{"cannotCreate": "false", "stuck": "false"}
	if cannot {
		values["cannotCreate"], values["cannotCreateSince"], values["refusal"] = "true", refused.since, refusal(object, "ReplicaFailure")
	}
	if stuck {
		values["stuck"] = "true"
	}
	putProblem(facts, Rollout, values)
}

// refusal is the cluster's words of why it refused a Pod, without the Pod's name, which is new at each try.
func refusal(object map[string]any, kind string) string {
	status, _ := object["status"].(map[string]any)
	conditions, _ := status["conditions"].([]any)
	for _, value := range conditions {
		if condition, _ := value.(map[string]any); condition["type"] == kind {
			message := text(condition, "message")
			if _, after, ok := strings.Cut(message, "is forbidden: "); ok {
				return after
			}
			if message == "" {
				return text(condition, "reason")
			}
			return message
		}
	}
	return ""
}

func jobProblems(object, metadata map[string]any, facts map[string]resource.FactValue) {
	// The Job of a CronJob is the CronJob's to say, but one that a person ran by hand, of which the CronJob's times say nothing.
	annotations, _ := metadata["annotations"].(map[string]any)
	if metadata["deletionTimestamp"] != nil || controllerKind(metadata) == "CronJob" && annotations["cronjob.kubernetes.io/instantiate"] != "manual" {
		return
	}
	if failed, ok := conditionSaid(object, "Failed"); ok && failed.status == "True" {
		putProblem(facts, Outcome, map[string]string{"reason": reasonOf(failed), "since": failed.since})
	}
}

// cronRuns is what is remembered of a CronJob whose latest run has not succeeded. Its object holds the time of its latest run only, and the one before tells a
// failure from a run that is under way.
type cronRuns struct {
	// first is when the first run that was seen not to have succeeded was scheduled, and last and before the two latest.
	first, before, last string
}

// maxCronJobs bounds what is remembered. A CronJob that is deleted is not told of, so what is remembered of it stays until then.
const maxCronJobs = 4096

var cronJobs = struct {
	sync.Mutex
	byUID map[string]cronRuns
}{byUID: map[string]cronRuns{}}

// runsOf takes the latest run of a CronJob into what is remembered of it, or forgets the CronJob where it has succeeded since.
func runsOf(uid, scheduled, succeeded string) cronRuns {
	cronJobs.Lock()
	defer cronJobs.Unlock()
	// The API writes every time in one form, so the earlier one is the lesser text.
	if succeeded >= scheduled {
		delete(cronJobs.byUID, uid)
		return cronRuns{}
	}
	runs := cronJobs.byUID[uid]
	switch {
	case runs.first == "" || succeeded >= runs.first:
		runs = cronRuns{first: scheduled, last: scheduled}
	case scheduled > runs.last:
		runs.before, runs.last = runs.last, scheduled
	}
	if len(cronJobs.byUID) >= maxCronJobs {
		clear(cronJobs.byUID)
	}
	cronJobs.byUID[uid] = runs
	return runs
}

// cronJobProblems puts a CronJob whose latest runs did not succeed, with when the first of them was scheduled. A run that has ended without success is one; while
// a run is under way, the one before it is: its success would have come after it was scheduled. So the fault stays through the runs that follow it, at any
// schedule, and no schedule is read.
func cronJobProblems(object, metadata map[string]any, facts map[string]resource.FactValue) {
	spec, _ := object["spec"].(map[string]any)
	status, _ := object["status"].(map[string]any)
	scheduled := text(status, "lastScheduleTime")
	if metadata["deletionTimestamp"] != nil || spec["suspend"] == true || scheduled == "" {
		return
	}
	if readableTime(scheduled) == "" {
		putProblem(facts, LastRun, map[string]string{})
		return
	}
	succeeded := text(status, "lastSuccessfulTime")
	runs := runsOf(text(metadata, "uid"), scheduled, succeeded)
	active, _ := status["active"].([]any)
	if runs.first == "" || len(active) > 0 && (runs.before == "" || succeeded >= runs.before) {
		return
	}
	putProblem(facts, LastRun, map[string]string{"since": runs.first})
}
