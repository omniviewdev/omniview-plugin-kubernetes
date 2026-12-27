package logs

import (
	"slices"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/types"
)

// containerFate is what the end of the follow stream of a container means, from the pod as the plugin
// last saw it.
//
// The kubelet ends a follow when the container exits, and a proxy or a restart of the kubelet or the API
// server ends it too, with the container still running. The first is the end of the source only when
// nothing starts the container again: a pod that restarts its containers gives the source a new
// container, a few seconds to five minutes later (a back-off). The SDK frees the slot of a source whose
// stream ends cleanly, and the source then waits behind the sources that rank below it when its new
// container comes; it keeps the slot of a source whose stream fails with a transient class. A stream that
// ends while its container goes on therefore fails, with the class UNAVAILABLE, and the SDK opens it again.
type containerFate struct {
	// instance is the ID of the container the pod's status holds.
	instance string
	// running says that the container runs under that ID.
	running bool
	// restarts says that the container, which does not run, will be started again: its pod is not being
	// deleted and has not ended, and its restart policy, or the rules of the container's own, say so for
	// the way it ended.
	restarts bool
	// previous is the ID of the container that ran before it under the name, and previousEnded when it ended.
	previous      string
	previousEnded time.Time
	// runs is how many containers ran under the name before this one.
	runs int32
	// restarted says that the status holds an earlier end under the name, and started when this container started.
	restarted bool
	started   time.Time
	// pod is the UID of the Pod that the status is of.
	pod types.UID
}

// goesOn says whether the end of the stream of the container with this ID is not the end of its source:
// the container still runs, or another container has replaced it, or it will be started again.
func (f containerFate) goesOn(instance string) bool {
	return f.instance != instance || f.running || f.restarts
}

// fate is the fate of the container c of pod, from its status.
func (c podContainer) fate(pod *corev1.Pod) containerFate {
	fate := containerFate{instance: c.status.ContainerID, running: c.status.State.Running != nil, pod: pod.UID, runs: c.status.RestartCount}
	switch state := c.status.State; {
	case state.Running != nil:
		fate.started = state.Running.StartedAt.Time
	case state.Terminated != nil:
		fate.started = state.Terminated.StartedAt.Time
	}
	if ended := c.status.LastTerminationState.Terminated; ended != nil {
		fate.restarted = true
		// In a back-off the last state is that of the container the status still holds, which nothing has replaced.
		if ended.ContainerID != fate.instance {
			fate.previous, fate.previousEnded = ended.ContainerID, ended.FinishedAt.Time
		} else if fate.started.IsZero() {
			fate.started = ended.StartedAt.Time
		}
	}
	if fate.running || pod.DeletionTimestamp != nil || terminal(pod) {
		return fate
	}
	code, known := exitCode(c.status)
	fate.restarts = c.restartsAfter(pod.Spec.RestartPolicy, code, known)
	return fate
}

// fateInPod is the fate of the container called name of pod, and whether the pod has such a container
// with a status.
func fateInPod(pod *corev1.Pod, name string) (containerFate, bool) {
	containers := containersOf(pod)
	i := slices.IndexFunc(containers, func(c podContainer) bool { return c.name == name && c.status != nil })
	if i < 0 {
		return containerFate{}, false
	}
	return containers[i].fate(pod), true
}

// terminal says that the pod has ended: nothing in it runs or will.
func terminal(pod *corev1.Pod) bool {
	return pod.Status.Phase == corev1.PodSucceeded || pod.Status.Phase == corev1.PodFailed
}

// exitCode is the exit code of the container that a status holds, and whether the status says it: the
// container is terminated, or the status waits for the kubelet to start it again (a back-off) and its
// last state is that of the container the status still holds.
func exitCode(status *corev1.ContainerStatus) (code int32, known bool) {
	if ended := status.State.Terminated; ended != nil {
		return ended.ExitCode, true
	}
	if ended := status.LastTerminationState.Terminated; ended != nil && (ended.ContainerID == "" || ended.ContainerID == status.ContainerID) {
		return ended.ExitCode, true
	}
	return 0, false
}

// restartsAfter says whether the kubelet starts the container again after it ended with this exit code
// (unknown, when the status does not say, counts as a failure), in a pod with this restart policy. A rule
// of the container that matches the exit code restarts it. Otherwise the policy decides: the container's own
// when it has one, else the pod's, which an init container that is not a sidecar takes as "on failure"
// when it is "always", since the kubelet runs it again only when it fails. An ephemeral container is
// never started again.
func (c podContainer) restartsAfter(podPolicy corev1.RestartPolicy, code int32, known bool) bool {
	if c.class == ephemeralContainer {
		return false
	}
	if known && slices.ContainsFunc(c.rules, func(rule corev1.ContainerRestartRule) bool { return exitMatches(rule.ExitCodes, code) }) {
		return true
	}
	policy := corev1.ContainerRestartPolicy(podPolicy)
	switch {
	case c.policy != nil:
		policy = *c.policy
	case policy == "":
		policy = corev1.ContainerRestartPolicyAlways
	}
	if c.class == initContainer && c.policy == nil && policy == corev1.ContainerRestartPolicyAlways {
		policy = corev1.ContainerRestartPolicyOnFailure
	}
	switch policy {
	case corev1.ContainerRestartPolicyAlways:
		return true
	case corev1.ContainerRestartPolicyOnFailure:
		return !known || code != 0
	}
	return false
}

// exitMatches says whether the exit code is one that the condition of a rule is about.
func exitMatches(condition *corev1.ContainerRestartRuleOnExitCodes, code int32) bool {
	if condition == nil {
		return false
	}
	listed := slices.Contains(condition.Values, code)
	switch condition.Operator {
	case corev1.ContainerRestartRuleOnExitCodesOpIn:
		return listed
	case corev1.ContainerRestartRuleOnExitCodesOpNotIn:
		return !listed
	}
	return false
}
