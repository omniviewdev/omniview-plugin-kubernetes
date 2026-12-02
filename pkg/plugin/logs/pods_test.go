package logs

import (
	"maps"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
)

// t0 is the instant the pods of the tests were created.
var t0 = time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)

// containerID is the ID the fixtures give the nth container a pod's container has had.
func containerID(pod, container string, n int) string {
	return "containerd://" + pod + "-" + container + "-" + string(rune('0'+n))
}

// runningState is the state of a container that runs.
func runningState() corev1.ContainerState {
	return corev1.ContainerState{Running: &corev1.ContainerStateRunning{StartedAt: metav1.NewTime(t0)}}
}

// testPod is a Pod of the namespace "ns": scheduled to node-1, running and ready since a minute
// after t0, with the one container "app" whose first container has started. Each mod changes it.
func testPod(name string, mods ...func(*corev1.Pod)) *corev1.Pod {
	pod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name: name, Namespace: "ns", UID: types.UID("uid-" + name), ResourceVersion: "1",
			CreationTimestamp: metav1.NewTime(t0),
		},
		Spec: corev1.PodSpec{NodeName: "node-1", Containers: []corev1.Container{{Name: "app"}}},
		Status: corev1.PodStatus{
			Phase: corev1.PodRunning,
			Conditions: []corev1.PodCondition{{
				Type: corev1.PodReady, Status: corev1.ConditionTrue, LastTransitionTime: metav1.NewTime(t0.Add(time.Minute)),
			}},
			ContainerStatuses: []corev1.ContainerStatus{{Name: "app", ContainerID: containerID(name, "app", 1), State: runningState()}},
		},
	}
	for _, mod := range mods {
		mod(pod)
	}
	return pod
}

// withContainers gives the pod these init, regular and ephemeral containers, each with a status
// whose container has started.
func withContainers(initNames, regular, ephemeral []string) func(*corev1.Pod) {
	return func(pod *corev1.Pod) {
		pod.Spec.InitContainers, pod.Spec.Containers, pod.Spec.EphemeralContainers = nil, nil, nil
		pod.Status.InitContainerStatuses, pod.Status.ContainerStatuses, pod.Status.EphemeralContainerStatuses = nil, nil, nil
		status := func(name string) corev1.ContainerStatus {
			return corev1.ContainerStatus{Name: name, ContainerID: containerID(pod.Name, name, 1), State: runningState()}
		}
		for _, name := range initNames {
			pod.Spec.InitContainers = append(pod.Spec.InitContainers, corev1.Container{Name: name})
			pod.Status.InitContainerStatuses = append(pod.Status.InitContainerStatuses, status(name))
		}
		for _, name := range regular {
			pod.Spec.Containers = append(pod.Spec.Containers, corev1.Container{Name: name})
			pod.Status.ContainerStatuses = append(pod.Status.ContainerStatuses, status(name))
		}
		for _, name := range ephemeral {
			pod.Spec.EphemeralContainers = append(pod.Spec.EphemeralContainers,
				corev1.EphemeralContainer{EphemeralContainerCommon: corev1.EphemeralContainerCommon{Name: name}})
			pod.Status.EphemeralContainerStatuses = append(pod.Status.EphemeralContainerStatuses, status(name))
		}
	}
}

// inPhase sets the phase of the pod and nothing else.
func inPhase(phase corev1.PodPhase) func(*corev1.Pod) {
	return func(pod *corev1.Pod) { pod.Status.Phase = phase }
}

// notReady makes the pod running but not ready.
func notReady(pod *corev1.Pod) {
	pod.Status.Conditions = []corev1.PodCondition{{
		Type: corev1.PodReady, Status: corev1.ConditionFalse, LastTransitionTime: metav1.NewTime(t0.Add(time.Minute)),
	}}
}

// readySince sets when the pod became ready.
func readySince(at time.Time) func(*corev1.Pod) {
	return func(pod *corev1.Pod) { pod.Status.Conditions[0].LastTransitionTime = metav1.NewTime(at) }
}

// createdAt sets when the pod was created.
func createdAt(at time.Time) func(*corev1.Pod) {
	return func(pod *corev1.Pod) { pod.CreationTimestamp = metav1.NewTime(at) }
}

// pending makes the pod what it is before its node starts it: no node, no condition, and
// containers that have no container yet.
func pending(pod *corev1.Pod) {
	pod.Spec.NodeName = ""
	pod.Status = corev1.PodStatus{Phase: corev1.PodPending}
	for _, c := range pod.Spec.Containers {
		pod.Status.ContainerStatuses = append(pod.Status.ContainerStatuses, corev1.ContainerStatus{
			Name: c.Name, State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "ContainerCreating"}},
		})
	}
}

// scheduled puts a pending pod on a node, its containers still without a container.
func scheduled(node string) func(*corev1.Pod) {
	return func(pod *corev1.Pod) { pod.Spec.NodeName = node }
}

// deleting marks the pod as being deleted.
func deleting(pod *corev1.Pod) {
	now := metav1.NewTime(t0.Add(time.Hour))
	pod.DeletionTimestamp = &now
}

// restarted makes the nth container of a regular container start: the restart count, the new
// container ID, and what the container that died ended with.
func restarted(container string, n int, reason string, exitCode int32) func(*corev1.Pod) {
	return func(pod *corev1.Pod) {
		for i := range pod.Status.ContainerStatuses {
			status := &pod.Status.ContainerStatuses[i]
			if status.Name != container {
				continue
			}
			status.RestartCount = int32(n - 1)
			status.ContainerID = containerID(pod.Name, container, n)
			status.LastTerminationState = corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
				Reason: reason, ExitCode: exitCode, ContainerID: containerID(pod.Name, container, n-1),
			}}
		}
	}
}

// restartCount sets the restart count of a container without changing anything else.
func restartCount(container string, count int32) func(*corev1.Pod) {
	return func(pod *corev1.Pod) {
		for i := range pod.Status.ContainerStatuses {
			if pod.Status.ContainerStatuses[i].Name == container {
				pod.Status.ContainerStatuses[i].RestartCount = count
			}
		}
	}
}

// uidOf is the UID the fixtures give a workload.
func uidOf(kind, name string) types.UID { return types.UID("uid-" + kind + "-" + name) }

// ownedBy makes the workload the controller of the pod.
func ownedBy(kind, name string) func(*corev1.Pod) {
	return func(pod *corev1.Pod) { pod.OwnerReferences = []metav1.OwnerReference{controllerRef(kind, name)} }
}

// controllerRef is the reference a controller puts on what it controls.
func controllerRef(kind, name string) metav1.OwnerReference {
	controller := true
	return metav1.OwnerReference{Kind: kind, Name: name, UID: uidOf(kind, name), Controller: &controller}
}

// orphaned takes the owners off a pod, as the controller does when it lets the pod go.
func orphaned(pod *corev1.Pod) { pod.OwnerReferences = nil }

// testReplicaSet is a ReplicaSet of the namespace "ns". Each mod changes it.
func testReplicaSet(name string, mods ...func(*appsv1.ReplicaSet)) *appsv1.ReplicaSet {
	rs := &appsv1.ReplicaSet{ObjectMeta: metav1.ObjectMeta{
		Name: name, Namespace: "ns", UID: uidOf("ReplicaSet", name), ResourceVersion: "1",
	}}
	for _, mod := range mods {
		mod(rs)
	}
	return rs
}

// controlledBy makes the workload the controller of the ReplicaSet, as a Deployment is.
func controlledBy(kind, name string) func(*appsv1.ReplicaSet) {
	return func(rs *appsv1.ReplicaSet) { rs.OwnerReferences = []metav1.OwnerReference{controllerRef(kind, name)} }
}

// labeled gives the pod these labels, which a selector selects it by.
func labeled(labels map[string]string) func(*corev1.Pod) {
	return func(pod *corev1.Pod) { pod.Labels = labels }
}

// labeledSet gives the ReplicaSet these labels, which a selector selects it by.
func labeledSet(labels map[string]string) func(*appsv1.ReplicaSet) {
	return func(rs *appsv1.ReplicaSet) { rs.Labels = labels }
}

// templateHash gives the pod the label that the Deployment controller puts on a ReplicaSet's pods, which the
// ReplicaSet's name ends with. The labels the pod had are kept (they may be shared with other pods).
func templateHash(hash string) func(*corev1.Pod) {
	return func(pod *corev1.Pod) {
		pod.Labels = maps.Clone(pod.Labels)
		if pod.Labels == nil {
			pod.Labels = map[string]string{}
		}
		pod.Labels["pod-template-hash"] = hash
	}
}

// withRestartPolicy sets the restart policy of the pod.
func withRestartPolicy(policy corev1.RestartPolicy) func(*corev1.Pod) {
	return func(pod *corev1.Pod) { pod.Spec.RestartPolicy = policy }
}

// containerStatusOf is the status of the container of a pod, whichever list it is in.
func containerStatusOf(pod *corev1.Pod, name string) *corev1.ContainerStatus {
	for _, statuses := range [][]corev1.ContainerStatus{pod.Status.InitContainerStatuses, pod.Status.ContainerStatuses, pod.Status.EphemeralContainerStatuses} {
		if status := statusOf(statuses, name); status != nil {
			return status
		}
	}
	return nil
}

// exited makes the container terminated with this exit code, under the ID it had: how the status says
// it in the moment between the end of the container and what the kubelet does next.
func exited(container string, code int32) func(*corev1.Pod) {
	return func(pod *corev1.Pod) {
		status := containerStatusOf(pod, container)
		status.State = corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{ExitCode: code, ContainerID: status.ContainerID}}
	}
}

// crashLooping makes the container wait to be started again, as a container in a back-off does: its
// status keeps the ID of the container that died and says how it ended.
func crashLooping(container, reason string, code int32) func(*corev1.Pod) {
	return func(pod *corev1.Pod) {
		status := containerStatusOf(pod, container)
		status.State = corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff"}}
		status.LastTerminationState = corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
			Reason: reason, ExitCode: code, ContainerID: status.ContainerID,
		}}
	}
}

// sidecar makes the init container one that runs for as long as the pod does: a native sidecar.
func sidecar(container string) func(*corev1.Pod) {
	return containerPolicy(container, corev1.ContainerRestartPolicyAlways)
}

// containerPolicy gives the init or regular container a restart policy of its own.
func containerPolicy(container string, policy corev1.ContainerRestartPolicy) func(*corev1.Pod) {
	return func(pod *corev1.Pod) {
		for _, containers := range [][]corev1.Container{pod.Spec.InitContainers, pod.Spec.Containers} {
			for i := range containers {
				if containers[i].Name == container {
					containers[i].RestartPolicy = &policy
				}
			}
		}
	}
}

// restartOnExit gives the container a rule that restarts it when it exits with this code.
func restartOnExit(container string, code int32) func(*corev1.Pod) {
	return func(pod *corev1.Pod) {
		for i := range pod.Spec.Containers {
			if pod.Spec.Containers[i].Name == container {
				pod.Spec.Containers[i].RestartPolicyRules = append(pod.Spec.Containers[i].RestartPolicyRules, corev1.ContainerRestartRule{
					Action:    corev1.ContainerRestartRuleActionRestart,
					ExitCodes: &corev1.ContainerRestartRuleOnExitCodes{Operator: corev1.ContainerRestartRuleOnExitCodesOpIn, Values: []int32{code}},
				})
			}
		}
	}
}
