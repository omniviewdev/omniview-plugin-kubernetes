package logs

import (
	"fmt"
	"math"
	"strings"
	"unicode"

	corev1 "k8s.io/api/core/v1"

	siglogs "github.com/omniviewdev/plugin-sdk/pkg/signals/logs"
)

// The resources the plugin serves logs for, under the keys the host knows them by.
const (
	resourcePods         = "k8s:/pods"
	resourceDeployments  = "k8s:apps/deployments"
	resourceStatefulSets = "k8s:apps/statefulsets"
	resourceDaemonSets   = "k8s:apps/daemonsets"
	resourceReplicaSets  = "k8s:apps/replicasets"
	resourceJobs         = "k8s:batch/jobs"
	resourceCronJobs     = "k8s:batch/cronjobs"
)

// kindContainer is the one kind of log source of the plugin: a container of a Pod.
const kindContainer = "container"

// The dimensions of a container source, which are the keys of its labels.
const (
	dimPod       = "pod"
	dimContainer = "container"
	dimNode      = "node"
)

// labelWaiting is the label of a source whose container has not started, with what it waits for: a viewer that has no line
// of it says so. It is no dimension of the sources: nothing is chosen or grouped by it.
const labelWaiting = "waiting"

// waitingPending is what a container waits for when the cluster says no word of it, and waitingRestart what one that exited
// and will be started again waits for while the status still calls it terminated.
const (
	waitingPending = "Pending"
	waitingRestart = "Restarting"
)

// maxReasonBytes bounds the part of a termination reason that is passed on: the kubelet's reason
// is a word or two, and what is longer is not one.
const maxReasonBytes = 64

// podSource is a container of a Pod, described as the log source it is.
type podSource struct {
	siglogs.LogSource
	// restart says how the previous instance of the container ended, as its status tells it
	// ("OOMKilled (exit code 137)"), and is empty when the status says nothing, and when the source has no
	// instance (see opensAfresh). It is the text of the event that gives the source a new instance.
	restart string
	// fate is what the end of the container's stream means, as the pod said it. It is the plugin's own
	// and does not travel: the SDK is told what the source is, and the kind is asked what its end means.
	fate containerFate
}

// containerClass is what a container of a Pod is for.
type containerClass int

const (
	regularContainer containerClass = iota
	initContainer
	ephemeralContainer
)

// sourceID is the ID of the source of a container: unique in the session, since a session reads the
// pods of one namespace, and the three names it is made of hold no slash.
func sourceID(namespace, pod, container string) string {
	return namespace + "/" + pod + "/" + container
}

// podContainer is a container of a pod, the same whichever list of the pod it is in.
type podContainer struct {
	name  string
	class containerClass
	// policy and rules are the restart policy and the restart rules of the container's own, and are
	// nil when it has none.
	policy *corev1.ContainerRestartPolicy
	rules  []corev1.ContainerRestartRule
	// status is the status of the container, nil while the pod has none.
	status *corev1.ContainerStatus
}

// containersOf lists the containers of pod in its order: the init containers, the regular ones and
// the ephemeral ones.
func containersOf(pod *corev1.Pod) []podContainer {
	out := make([]podContainer, 0, len(pod.Spec.InitContainers)+len(pod.Spec.Containers)+len(pod.Spec.EphemeralContainers))
	for i := range pod.Spec.InitContainers {
		c := &pod.Spec.InitContainers[i]
		out = append(out, podContainer{c.Name, initContainer, c.RestartPolicy, c.RestartPolicyRules, statusOf(pod.Status.InitContainerStatuses, c.Name)})
	}
	for i := range pod.Spec.Containers {
		c := &pod.Spec.Containers[i]
		out = append(out, podContainer{c.Name, regularContainer, c.RestartPolicy, c.RestartPolicyRules, statusOf(pod.Status.ContainerStatuses, c.Name)})
	}
	for i := range pod.Spec.EphemeralContainers {
		c := &pod.Spec.EphemeralContainers[i]
		out = append(out, podContainer{c.Name, ephemeralContainer, nil, nil, statusOf(pod.Status.EphemeralContainerStatuses, c.Name)})
	}
	return out
}

// containerSources describes the containers of pod as the log sources of a session on resource,
// in the order of the pod: the init containers, the regular ones and the ephemeral ones.
func containerSources(resource string, pod *corev1.Pod) []podSource {
	rank := podRank(pod)
	completed := pod.DeletionTimestamp == nil && terminal(pod)
	opens := opensAfresh(resource, pod)
	containers := containersOf(pod)
	out := make([]podSource, 0, len(containers))
	for _, c := range containers {
		source := podSource{LogSource: siglogs.LogSource{
			ID:      sourceID(pod.Namespace, pod.Name, c.name),
			Kind:    kindContainer,
			Label:   pod.Name + "/" + c.name,
			Labels:  map[string]string{dimPod: pod.Name, dimContainer: c.name},
			Rank:    append([]int64(nil), rank...),
			Default: inDefaultRule(resource, c.class, completed),
		}}
		if pod.Spec.NodeName != "" {
			source.Labels[dimNode] = pod.Spec.NodeName
		}
		if reason, waits := waitsFor(pod, c.status); waits {
			source.Labels[labelWaiting] = reason
		}
		if c.status != nil {
			if opens {
				source.Instance = c.status.ContainerID
				source.restart = restartReason(c.status)
			}
			source.fate = c.fate(pod)
			// The status calls an ended container "terminated" for a while before it calls it "waiting".
			if c.status.State.Terminated != nil && source.fate.restarts {
				source.Labels[labelWaiting] = waitingRestart
			}
		}
		out = append(out, source)
	}
	return out
}

// waitsFor is what the container of a status waits for before it starts, as the word Kubernetes has for it (ImagePullBackOff,
// CreateContainerConfigError, Unschedulable), and whether it waits. Only the word is passed on, never the message beside it.
func waitsFor(pod *corev1.Pod, status *corev1.ContainerStatus) (string, bool) {
	var word string
	switch {
	case terminal(pod):
		return "", false
	case status != nil:
		if status.State.Waiting == nil {
			return "", false
		}
		word = status.State.Waiting.Reason
	default:
		for _, condition := range pod.Status.Conditions {
			if condition.Type == corev1.PodScheduled && condition.Status == corev1.ConditionFalse {
				word = condition.Reason
			}
		}
	}
	if word == "" || len(word) > maxReasonBytes {
		word = waitingPending
	}
	return word, true
}

// opensAfresh says whether a session on resource may open the containers of pod that it does not read yet.
//
// A workload's session does not open those of a pod that is being deleted: they get no instance, which is
// how the SDK is told that a source is not openable. It holds such a source as pending, gives it no slot, and
// promotes none of them when a slot frees; a reader that is open is not stopped, and reads to the end of its
// stream (the last lines of a container that is killed at the end of its grace period are the ones that say
// why), after which the source is left pending. A scale-down or a rollout deletes many pods at once, and those
// that wait for a slot would otherwise take, one dying pod after another, the slots that the streams of the
// dead free, ahead of the pods that stay: the containers of a pod that has been deleted for a while are gone,
// and what the kubelet answers a request for one is a sentence and no log (see goneGuard).
//
// A Pod's session asks for that pod by name and reads it whatever it is doing: a pod that is stuck
// terminating is where one looks to see why.
func opensAfresh(resource string, pod *corev1.Pod) bool {
	return resource == resourcePods || pod.DeletionTimestamp == nil
}

// inDefaultRule says whether a container is among the sources a session selects when its
// selection is the default one. A Pod's logs show every container, as they always did. A
// workload's show the regular containers: the init and the ephemeral ones are in the picker, off.
// A pod of a workload that has completed or failed is listed and left out of the rule, unless the
// workload is a Job or a CronJob: a Job's pods complete, and the lines they wrote are what the Job is read for. A pod
// that is being deleted has not completed, whatever its phase says: since about 1.27 the kubelet moves
// every pod that is deleted to a terminal phase before it removes it, and a source that the rule left out
// is stopped, with the lines it had not delivered, which are the ones that say why the pod went.
func inDefaultRule(resource string, class containerClass, completed bool) bool {
	switch {
	case resource == resourcePods:
		return true
	case class != regularContainer:
		return false
	case resource == resourceJobs, resource == resourceCronJobs:
		return true
	}
	return !completed
}

func statusOf(statuses []corev1.ContainerStatus, name string) *corev1.ContainerStatus {
	for i := range statuses {
		if statuses[i].Name == name {
			return &statuses[i]
		}
	}
	return nil
}

// podRank orders the sources that compete for a slot: lower streams first. It is the order in which
// kubectl picks the pod that "kubectl logs deployment/x" reads, as far as the plugin has the facts:
// the pods that run and are ready come first, the one that has been ready longest first, then the ones
// that restarted the most, then the oldest. A ready pod that says no time comes after the ones that
// do. All the containers of a pod rank alike, so that the containers of a pod stream together.
func podRank(pod *corev1.Pod) []int64 {
	class := phaseClass(pod)
	var readySince, restarts, created int64
	if class == 0 {
		readySince = math.MaxInt64
		if ready := readyCondition(pod); !ready.LastTransitionTime.IsZero() {
			readySince = ready.LastTransitionTime.Unix()
		}
	}
	for _, statuses := range [][]corev1.ContainerStatus{pod.Status.InitContainerStatuses, pod.Status.ContainerStatuses, pod.Status.EphemeralContainerStatuses} {
		for _, status := range statuses {
			restarts = max(restarts, int64(status.RestartCount))
		}
	}
	if !pod.CreationTimestamp.IsZero() {
		created = pod.CreationTimestamp.Unix()
	}
	return []int64{class, readySince, -restarts, created}
}

// phaseClass is how much a pod is worth streaming: 0 for one that runs and is ready, 1 for one that
// runs, 2 for one whose phase is unknown, 3 for one that is pending, 4 for one that has succeeded or
// failed and 5 for one that is being deleted.
func phaseClass(pod *corev1.Pod) int64 {
	switch {
	case pod.DeletionTimestamp != nil:
		return 5
	case pod.Status.Phase == corev1.PodRunning && readyCondition(pod) != nil:
		return 0
	case pod.Status.Phase == corev1.PodRunning:
		return 1
	case pod.Status.Phase == corev1.PodUnknown:
		return 2
	case pod.Status.Phase == corev1.PodPending, pod.Status.Phase == "":
		return 3
	}
	return 4
}

// readyCondition is the condition that says the pod is ready, and nil when it does not say so.
func readyCondition(pod *corev1.Pod) *corev1.PodCondition {
	for i := range pod.Status.Conditions {
		if condition := &pod.Status.Conditions[i]; condition.Type == corev1.PodReady && condition.Status == corev1.ConditionTrue {
			return condition
		}
	}
	return nil
}

// restartReason says how the container that ran before the current one of a status ended, in the
// words of the status: its reason and its exit code. It is empty when the status has no such container.
func restartReason(status *corev1.ContainerStatus) string {
	ended := status.LastTerminationState.Terminated
	if ended == nil {
		return ""
	}
	code := fmt.Sprintf("exit code %d", ended.ExitCode)
	if reason := plainText(ended.Reason, maxReasonBytes); reason != "" {
		return reason + " (" + code + ")"
	}
	return code
}

// plainText is s without what is not printable, cut to at most limit bytes where a character ends.
func plainText(s string, limit int) string {
	var b strings.Builder
	for _, r := range s {
		if !unicode.IsPrint(r) {
			continue
		}
		if b.Len()+len(string(r)) > limit {
			break
		}
		b.WriteRune(r)
	}
	return b.String()
}
