package resource

import (
	"testing"
	"time"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// Health is the word and the role that the list shows, as a status of health: one judge, the facts'. The cases are those of the judges it replaced.
func TestNativeHealthAnswersWithTheListsWord(t *testing.T) {
	condition := func(kind, status string) string {
		return `{"type":"` + kind + `","status":"` + status + `","reason":"R","message":"m","lastTransitionTime":"2026-12-01T00:00:00Z"}`
	}
	node := func(spec, conditions string) string {
		return `{"spec":{` + spec + `},"status":{"conditions":[` + conditions + `]}}`
	}
	workload := func(spec, status string) string { return `{"spec":{` + spec + `},"status":{` + status + `}}` }
	counts := func(ready, updated string) string {
		return `"readyReplicas":` + ready + `,"availableReplicas":` + ready + `,"updatedReplicas":` + updated
	}
	daemons := func(desired, ready string) string {
		return `{"status":{"desiredNumberScheduled":` + desired + `,"numberReady":` + ready + `,"numberAvailable":` + ready + `,"updatedNumberScheduled":` + desired + `}}`
	}
	pod := func(metadata, status string) string {
		return `{"metadata":{` + metadata + `},"spec":{"containers":[{"name":"app"}]},"status":{` + status + `}}`
	}
	waiting := func(phase, reason string) string {
		return `"phase":"` + phase + `","containerStatuses":[{"name":"app","ready":false,"restartCount":3,"state":{"waiting":{"reason":"` + reason + `"}}}]`
	}
	const (
		healthy, degraded = resourcev2.HealthHealthy, resourcev2.HealthDegraded
		unhealthy, unsaid = resourcev2.HealthUnhealthy, resourcev2.HealthUnknown
	)

	for _, tc := range []struct {
		name, group, resource, body string
		want                        resourcev2.HealthStatus
		word                        string
	}{
		{"a ready Node", "", "nodes", node("", condition("Ready", "True")), healthy, "Ready"},
		{"a Node that is not ready", "", "nodes", node("", condition("Ready", "False")), unhealthy, "NotReady"},
		{"a Node that does not answer", "", "nodes", node("", condition("Ready", "Unknown")), unhealthy, "NotReady"},
		{"a cordoned Node", "", "nodes", node(`"unschedulable":true`, condition("Ready", "True")), healthy, "Scheduling disabled"},
		{"a Node short of memory", "", "nodes", node("", condition("Ready", "True")+","+condition("MemoryPressure", "True")), degraded, "Ready"},
		{"a Node short of disk", "", "nodes", node("", condition("Ready", "True")+","+condition("DiskPressure", "True")), degraded, "Ready"},
		{"a Node short of process ids", "", "nodes", node("", condition("Ready", "True")+","+condition("PIDPressure", "True")), degraded, "Ready"},
		{"a Node short of memory that is not ready", "", "nodes", node("", condition("Ready", "False")+","+condition("MemoryPressure", "True")), unhealthy, "NotReady"},
		{"a Node with no conditions", "", "nodes", node("", ""), unsaid, "Unknown"},

		{"all replicas there", "apps", "deployments", workload(`"replicas":3`, counts("3", "3")), healthy, "Available"},
		{"some replicas there", "apps", "deployments", workload(`"replicas":3`, counts("1", "3")), degraded, "Partially ready"},
		{"no replica there", "apps", "deployments", workload(`"replicas":3`, counts("0", "3")), unhealthy, "Unavailable"},
		{"no count of replicas, which the API server always writes", "apps", "deployments", workload("", counts("1", "1")), unsaid, ""},
		{"scaled to zero", "apps", "deployments", workload(`"replicas":0`, counts("0", "0")), healthy, "Scaled to zero"},
		{"a paused Deployment with none there", "apps", "deployments", workload(`"replicas":3,"paused":true`, counts("0", "0")), healthy, "Paused"},
		{"a rollout under way", "apps", "deployments", workload(`"replicas":3`, counts("3", "1")), degraded, "Progressing"},
		{"a StatefulSet with all there", "apps", "statefulsets", workload(`"replicas":3`, counts("3", "3")), healthy, "Available"},
		{"a StatefulSet with some there", "apps", "statefulsets", workload(`"replicas":3`, counts("1", "3")), degraded, "Partially ready"},
		{"a StatefulSet with none there", "apps", "statefulsets", workload(`"replicas":3`, counts("0", "3")), unhealthy, "Unavailable"},
		{"a StatefulSet held at a partition", "apps", "statefulsets", workload(`"replicas":3,"updateStrategy":{"type":"RollingUpdate","rollingUpdate":{"partition":2}}`, counts("3", "1")), healthy, "Progressing"},
		{"a StatefulSet still updating above its partition", "apps", "statefulsets", workload(`"replicas":3,"updateStrategy":{"type":"RollingUpdate","rollingUpdate":{"partition":1}}`, counts("3", "1")), degraded, "Progressing"},
		{"a StatefulSet that updates on delete", "apps", "statefulsets", workload(`"replicas":3,"updateStrategy":{"type":"OnDelete"}`, counts("3", "1")), healthy, "Progressing"},
		{"a StatefulSet held at a partition with one missing", "apps", "statefulsets", workload(`"replicas":3,"updateStrategy":{"rollingUpdate":{"partition":2}}`, counts("1", "1")), degraded, "Partially ready"},
		{"a DaemonSet that updates on delete", "apps", "daemonsets", `{"spec":{"updateStrategy":{"type":"OnDelete"}},"status":{"desiredNumberScheduled":3,"numberReady":3,"numberAvailable":3,"updatedNumberScheduled":1}}`, healthy, "Progressing"},
		{"a DaemonSet on all its nodes", "apps", "daemonsets", daemons("3", "3"), healthy, "Available"},
		{"a DaemonSet on some", "apps", "daemonsets", daemons("3", "1"), degraded, "Partially ready"},
		{"a DaemonSet on none", "apps", "daemonsets", daemons("3", "0"), unhealthy, "Unavailable"},
		{"a DaemonSet with no node to run on", "apps", "daemonsets", daemons("0", "0"), healthy, "Scaled to zero"},

		{"a running Pod", "", "pods", pod("", `"phase":"Running"`), healthy, "Running"},
		{"a Pod that succeeded", "", "pods", pod("", `"phase":"Succeeded"`), healthy, "Succeeded"},
		{"a pending Pod", "", "pods", pod("", `"phase":"Pending"`), degraded, "Pending"},
		{"a failed Pod", "", "pods", pod("", `"phase":"Failed","message":"gone"`), unhealthy, "Failed"},
		{"a crash loop", "", "pods", pod("", waiting("Running", "CrashLoopBackOff")), unhealthy, "CrashLoopBackOff"},
		{"an image that cannot be pulled", "", "pods", pod("", waiting("Pending", "ImagePullBackOff")), unhealthy, "ImagePullBackOff"},
		{"a container being made", "", "pods", pod("", waiting("Pending", "ContainerCreating")), degraded, "ContainerCreating"},
		{"restarted often, running", "", "pods", pod("", `"phase":"Running","containerStatuses":[{"name":"app","ready":true,"restartCount":10,"state":{"running":{}}}]`), healthy, "Running"},
		{"running and not ready", "", "pods", pod("", `"phase":"Running","conditions":[`+condition("Ready", "False")+`],"containerStatuses":[{"name":"app","ready":false,"state":{"running":{}}}]`), degraded, "Running"},
		{"running and of unknown readiness", "", "pods", pod("", `"phase":"Running","conditions":[`+condition("Ready", "Unknown")+`],"containerStatuses":[{"name":"app","ready":true,"state":{"running":{}}}]`), degraded, "Running"},
		// A failed Pod is unhealthy whatever its word says.
		{"a failed Pod whose containers were terminated", "", "pods", pod("", `"phase":"Failed","containerStatuses":[{"name":"app","state":{"terminated":{"reason":"Terminated","exitCode":0}}}]`), unhealthy, "Terminated"},
		{"a failed Pod whose container completed", "", "pods", pod("", `"phase":"Failed","containerStatuses":[{"name":"app","state":{"terminated":{"reason":"Completed","exitCode":0}}}]`), unhealthy, "Completed"},
		{"a failed Pod of unknown containers", "", "pods", pod("", `"phase":"Failed","reason":"ContainerStatusUnknown"`), unhealthy, "ContainerStatusUnknown"},
		{"a Pod its node's affinity turned away", "", "pods", pod("", `"phase":"Failed","reason":"NodeAffinity"`), unhealthy, "NodeAffinity"},
		{"a Pod that admission failed", "", "pods", pod("", `"phase":"Failed","reason":"UnexpectedAdmissionError"`), unhealthy, "UnexpectedAdmissionError"},
		{"a Pod held by a scheduling gate", "", "pods", pod("", `"phase":"Pending","conditions":[{"type":"PodScheduled","status":"False","reason":"SchedulingGated"}]`), resourcev2.HealthPending, "SchedulingGated"},
		{"a Pod being deleted", "", "pods", pod(`"deletionTimestamp":"2026-12-01T00:00:00Z"`, `"phase":"Running"`), degraded, "Terminating"},

		{"a Job that gave up", "batch", "jobs", workload("", `"conditions":[`+condition("Failed", "True")+`]`), unhealthy, "Failed"},
		{"a claim that lost its volume", "", "persistentvolumeclaims", `{"status":{"phase":"Lost"}}`, unhealthy, "Lost"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body, err := resourcev2.JSONToValue([]byte(tc.body))
			require.NoError(t, err)

			health, err := nativeHealth(tc.group, tc.resource, body)

			require.NoError(t, err)
			assert.Equal(t, tc.want, health.Status)
			assert.Equal(t, tc.word, health.Reason)
		})
	}
}

func TestNativeHealthKeepsTheConditionsOfTheObject(t *testing.T) {
	body, err := resourcev2.JSONToValue([]byte(`{"status":{"conditions":[{"type":"Ready","status":"True","reason":"KubeletReady","message":"ok","lastTransitionTime":"2026-12-01T00:00:00Z"},{"type":"DiskPressure","status":"False"}]}}`))
	require.NoError(t, err)

	health, err := nativeHealth("", "nodes", body)

	require.NoError(t, err)
	since := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	assert.Equal(t, []resourcev2.HealthCondition{{Type: "Ready", Status: "True", Reason: "KubeletReady", Message: "ok", LastTransitionTime: &since}, {Type: "DiskPressure", Status: "False"}}, health.Conditions)
}

func TestNativeHealthRefusesWhatItCannotJudge(t *testing.T) {
	object, err := resourcev2.JSONToValue([]byte(`{"status":{}}`))
	require.NoError(t, err)

	_, err = nativeHealth("", "configmaps", object)
	assert.ErrorContains(t, err, "does not assess native health")
	_, err = nativeHealth("", "nodes", resourcev2.Value{Kind: "list"})
	assert.ErrorContains(t, err, "must be an object")
}

// The counts an agent reads beside the word, and what has a Node or a Pod degraded.
func TestNativeHealthSaysTheCounts(t *testing.T) {
	said := func(group, resourceName, body string) string {
		value, err := resourcev2.JSONToValue([]byte(body))
		require.NoError(t, err)
		health, err := nativeHealth(group, resourceName, value)
		require.NoError(t, err)
		return health.Message
	}

	assert.Equal(t, "1/3 replicas available", said("apps", "deployments", `{"spec":{"replicas":3},"status":{"readyReplicas":1,"availableReplicas":1,"updatedReplicas":3}}`))
	assert.Equal(t, "0/1 replicas available", said("apps", "deployments", `{"spec":{},"status":{}}`))
	assert.Equal(t, "2/3 replicas ready", said("apps", "statefulsets", `{"spec":{"replicas":3},"status":{"readyReplicas":2}}`))
	assert.Equal(t, "1/3 nodes ready", said("apps", "daemonsets", `{"status":{"desiredNumberScheduled":3,"numberReady":1}}`))
	assert.Equal(t, "MemoryPressure, DiskPressure", said("", "nodes", `{"status":{"conditions":[{"type":"Ready","status":"True"},{"type":"MemoryPressure","status":"True"},{"type":"DiskPressure","status":"True"}]}}`))
	assert.Empty(t, said("batch", "jobs", `{"spec":{},"status":{}}`))
}
