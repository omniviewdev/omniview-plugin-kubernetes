package logs

import (
	logsv2 "github.com/omniviewdev/plugin-sdk/pkg/v2/logs"
	corev1 "k8s.io/api/core/v1"
)

// The resources the plugin serves logs for, under the keys the host knows them by.
const (
	resourcePods         = "k8s:/pods"
	resourceDeployments  = "k8s:apps/deployments"
	resourceStatefulSets = "k8s:apps/statefulsets"
	resourceDaemonSets   = "k8s:apps/daemonsets"
	resourceReplicaSets  = "k8s:apps/replicasets"
	resourceJobs         = "k8s:batch/jobs"
)

// kindContainer is the one kind of log source of the plugin: a container of a Pod.
const kindContainer = "container"

// The dimensions of a container source, which are the keys of its labels.
const (
	dimPod       = "pod"
	dimContainer = "container"
	dimNode      = "node"
)

// podSource is a container of a Pod, described as the log source it is.
type podSource struct {
	logsv2.LogSource
	// restart says how the previous instance of the container ended, as its status tells it
	// ("OOMKilled (exit code 137)"), and is empty when the status says nothing. It is the text of
	// the event that gives the source a new instance.
	restart string
}

// containerSources describes the containers of pod as the log sources of a session on resource.
func containerSources(resource string, pod *corev1.Pod) []podSource {
	return nil
}
