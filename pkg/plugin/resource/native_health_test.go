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
		{"a Node short of memory", "", "nodes", node("", condition("Ready", "True")+","+condition("MemoryPressure", "True")), healthy, "Ready"},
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
		{"running and not ready", "", "pods", pod("", `"phase":"Running","conditions":[`+condition("Ready", "False")+`],"containerStatuses":[{"name":"app","ready":false,"state":{"running":{}}}]`), healthy, "Running"},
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
