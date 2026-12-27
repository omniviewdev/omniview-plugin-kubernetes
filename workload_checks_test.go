package kubernetes_test

import (
	"strconv"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
	"github.com/omniview/kubernetes/pkg/pluginid"
	"github.com/omniviewdev/plugin-sdk/pkg/check"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// The workloads that their Pods do not explain, and the Pods that stay: what each check says, and every case that is not a fault.
func TestWorkloadsThatPodsDoNotExplain(t *testing.T) {
	const old = time.Hour
	condition := func(kind, status, reason string, since time.Duration) any {
		return map[string]any{"type": kind, "status": status, "reason": reason, "lastTransitionTime": ago(since)}
	}
	deleting := map[string]any{"deletionTimestamp": ago(time.Minute)}
	deployment := func(metadata, spec map[string]any, conditions ...any) map[string]any {
		return map[string]any{"metadata": madeAgo(old, metadata), "spec": spec, "status": map[string]any{"conditions": conditions}}
	}
	refused := condition("ReplicaFailure", "True", "FailedCreate", 2*time.Minute)
	late := condition("Progressing", "False", "ProgressDeadlineExceeded", time.Minute)

	pod := func(metadata map[string]any, status map[string]any) map[string]any {
		return map[string]any{"metadata": madeAgo(old, metadata), "status": status}
	}
	owned := func(kind string, more map[string]any) map[string]any {
		metadata := map[string]any{"ownerReferences": []any{map[string]any{"apiVersion": "v1", "kind": kind, "name": "web", "uid": "u", "controller": true}}}
		for key, value := range more {
			metadata[key] = value
		}
		return metadata
	}
	scheduled := func(since time.Duration) any { return condition("PodScheduled", "True", "", since) }
	making := func(since time.Duration, init []any, containers ...any) map[string]any {
		return map[string]any{"phase": "Pending", "conditions": []any{scheduled(since)}, "initContainerStatuses": init, "containerStatuses": containers}
	}
	failed := func(reason string, ended time.Duration) map[string]any {
		return map[string]any{"phase": "Failed", "reason": reason, "conditions": []any{condition("Ready", "False", "PodFailed", ended)}}
	}
	job := func(metadata map[string]any, conditions ...any) map[string]any {
		return map[string]any{"metadata": madeAgo(old, metadata), "status": map[string]any{"conditions": conditions}}
	}
	seen := 0
	cronjob := func(suspend bool, status map[string]any) map[string]any {
		seen++
		return map[string]any{"metadata": madeAgo(48*time.Hour, map[string]any{"uid": "cronjob-" + strconv.Itoa(seen)}), "spec": map[string]any{"suspend": suspend}, "status": status}
	}
	going := map[string]any{"name": "a"}
	run := func(scheduled, succeeded time.Duration, active ...any) map[string]any {
		status := map[string]any{"lastScheduleTime": ago(scheduled)}
		if succeeded >= 0 {
			status["lastSuccessfulTime"] = ago(succeeded)
		}
		if len(active) > 0 {
			status["active"] = active
		}
		return status
	}
	const never = -1
	manual := func(metadata map[string]any) map[string]any {
		metadata["annotations"] = map[string]any{"cronjob.kubernetes.io/instantiate": "manual"}
		return metadata
	}
	restarted := func(container any) any {
		container.(map[string]any)["restartCount"] = int64(1)
		return container
	}
	initEnded := func(since time.Duration) any {
		return map[string]any{"name": "migrate", "restartCount": int64(0), "state": map[string]any{"terminated": map[string]any{"reason": "Completed", "exitCode": int64(0), "finishedAt": ago(since)}}}
	}

	type judgedCase struct {
		object map[string]any
		want   check.Outcome
	}
	for _, kind := range []struct {
		id, group, resource, kind string
		cases                     map[string]judgedCase
	}{
		{"deployment.cannot-create-pods", "apps", "deployments", "Deployment", map[string]judgedCase{
			"refused":                 {deployment(nil, nil, refused), check.OutcomeFire},
			"refused for a moment":    {deployment(nil, nil, condition("ReplicaFailure", "True", "FailedCreate", 30*time.Second)), check.OutcomeClear},
			"scaled to zero":          {deployment(nil, map[string]any{"replicas": int64(0)}, refused), check.OutcomeClear},
			"being deleted":           {deployment(deleting, nil, refused), check.OutcomeClear},
			"Pods it cannot delete":   {deployment(nil, nil, condition("ReplicaFailure", "True", "FailedDelete", 2*time.Minute)), check.OutcomeClear},
			"nothing refused":         {deployment(nil, nil, condition("Available", "True", "MinimumReplicasAvailable", old)), check.OutcomeClear},
			"since no one knows when": {deployment(nil, nil, map[string]any{"type": "ReplicaFailure", "status": "True"}), check.OutcomeUnknown},
		}},
		{"deployment.rollout-stuck", "apps", "deployments", "Deployment", map[string]judgedCase{
			"past its deadline":            {deployment(nil, nil, late), check.OutcomeFire},
			"paused":                       {deployment(nil, map[string]any{"paused": true}, late), check.OutcomeClear},
			"and refused, which says more": {deployment(nil, nil, late, refused), check.OutcomeClear},
			"progressing":                  {deployment(nil, nil, condition("Progressing", "True", "ReplicaSetUpdated", old)), check.OutcomeClear},
			"scaled to zero":               {deployment(nil, map[string]any{"replicas": int64(0)}, late), check.OutcomeClear},
		}},
		{"pod.stuck-creating", "", "pods", "Pod", map[string]judgedCase{
			"not made for long":            {pod(nil, making(11*time.Minute, nil, waits("app", "ContainerCreating", ""))), check.OutcomeFire},
			"after its init containers":    {pod(nil, making(30*time.Minute, []any{initEnded(11 * time.Minute)}, waits("app", "PodInitializing", ""))), check.OutcomeFire},
			"just after a long init one":   {pod(nil, making(30*time.Minute, []any{initEnded(time.Minute)}, waits("app", "PodInitializing", ""))), check.OutcomeClear},
			"an init one ended unsaid":     {pod(nil, making(30*time.Minute, []any{ended("migrate", 0)}, waits("app", "PodInitializing", ""))), check.OutcomeUnknown},
			"the kubelet never reported":   {pod(nil, making(11*time.Minute, nil)), check.OutcomeFire},
			"not made for nine minutes":    {pod(nil, making(9*time.Minute, nil, waits("app", "ContainerCreating", ""))), check.OutcomeClear},
			"an init container at work":    {pod(nil, making(20*time.Minute, []any{runs("migrate", false, 20*time.Minute)}, waits("app", "PodInitializing", ""))), check.OutcomeClear},
			"an init container restarting": {pod(nil, making(20*time.Minute, []any{stopped(3, "Error", time.Minute)}, waits("app", "PodInitializing", ""))), check.OutcomeClear},
			// One that restarted and then ended well hides nothing.
			"after an init one that restarted": {pod(nil, making(30*time.Minute, []any{restarted(initEnded(11 * time.Minute))}, waits("app", "PodInitializing", ""))), check.OutcomeFire},
			"an init one waiting to restart":   {pod(nil, making(30*time.Minute, []any{restarted(waits("migrate", "CrashLoopBackOff", ""))}, waits("app", "PodInitializing", ""))), check.OutcomeClear},
			"an image it cannot pull":          {pod(nil, making(20*time.Minute, nil, waits("app", "ImagePullBackOff", ""), waits("side", "ContainerCreating", ""))), check.OutcomeClear},
			"not scheduled yet":                {pod(nil, map[string]any{"phase": "Pending", "containerStatuses": []any{waits("app", "ContainerCreating", "")}}), check.OutcomeClear},
			"since no one knows when":          {pod(nil, map[string]any{"phase": "Pending", "conditions": []any{map[string]any{"type": "PodScheduled", "status": "True"}}, "containerStatuses": []any{waits("app", "ContainerCreating", "")}}), check.OutcomeUnknown},
		}},
		{"pod.stuck-terminating", "", "pods", "Pod", map[string]judgedCase{
			"long past its grace time":  {pod(map[string]any{"deletionTimestamp": ago(6 * time.Minute)}, map[string]any{"phase": "Running"}), check.OutcomeFire},
			"just past it":              {pod(map[string]any{"deletionTimestamp": ago(4 * time.Minute)}, map[string]any{"phase": "Running"}), check.OutcomeClear},
			"a grace time of an hour":   {pod(map[string]any{"deletionTimestamp": ago(-30 * time.Minute)}, map[string]any{"phase": "Running"}), check.OutcomeClear},
			"not being deleted":         {pod(nil, map[string]any{"phase": "Running"}), check.OutcomeClear},
			"deleted no one knows when": {pod(map[string]any{"deletionTimestamp": "soon"}, map[string]any{"phase": "Running"}), check.OutcomeUnknown},
		}},
		{"pod.failed", "", "pods", "Pod", map[string]judgedCase{
			"on its own":               {pod(nil, failed("", old)), check.OutcomeFire},
			"evicted":                  {pod(owned("ReplicaSet", nil), failed("Evicted", old)), check.OutcomeFire},
			"failed a day ago":         {pod(nil, failed("", 25*time.Hour)), check.OutcomeClear},
			"of a Job":                 {pod(owned("Job", nil), failed("", old)), check.OutcomeClear},
			"an evicted Pod of a Job":  {pod(owned("Job", nil), failed("Evicted", old)), check.OutcomeClear},
			"replaced by its owner":    {pod(owned("ReplicaSet", nil), failed("", old)), check.OutcomeClear},
			"succeeded":                {pod(nil, map[string]any{"phase": "Succeeded"}), check.OutcomeClear},
			"evicted before it ran":    {pod(nil, map[string]any{"phase": "Failed", "reason": "Evicted", "startTime": ago(old)}), check.OutcomeFire},
			"failed no one knows when": {pod(nil, map[string]any{"phase": "Failed"}), check.OutcomeUnknown},
		}},
		{"job.failed", "batch", "jobs", "Job", map[string]judgedCase{
			"gave up":                 {job(nil, condition("Failed", "True", "BackoffLimitExceeded", old)), check.OutcomeFire},
			"gave up 25 hours ago":    {job(nil, condition("Failed", "True", "BackoffLimitExceeded", 25*time.Hour)), check.OutcomeClear},
			"of a CronJob":            {job(owned("CronJob", nil), condition("Failed", "True", "BackoffLimitExceeded", old)), check.OutcomeClear},
			"a run by hand":           {job(manual(owned("CronJob", nil)), condition("Failed", "True", "BackoffLimitExceeded", old)), check.OutcomeFire},
			"complete":                {job(nil, condition("Complete", "True", "", old)), check.OutcomeClear},
			"being deleted":           {job(deleting, condition("Failed", "True", "BackoffLimitExceeded", old)), check.OutcomeClear},
			"since no one knows when": {job(nil, map[string]any{"type": "Failed", "status": "True"}), check.OutcomeUnknown},
		}},
		// A CronJob that is seen once; what its runs before say is in TestCronJobRuns.
		{"cronjob.failing", "batch", "cronjobs", "CronJob", map[string]judgedCase{
			"its last run did not succeed": {cronjob(false, run(time.Hour, 119*time.Minute)), check.OutcomeFire},
			"no run ever succeeded":        {cronjob(false, run(time.Hour, never)), check.OutcomeFire},
			"succeeded":                    {cronjob(false, run(time.Hour, 59*time.Minute)), check.OutcomeClear},
			"a run under way":              {cronjob(false, run(time.Hour, 119*time.Minute, going)), check.OutcomeClear},
			"a first failure just now":     {cronjob(false, run(90*time.Second, time.Hour)), check.OutcomeClear},
			"suspended":                    {cronjob(true, run(time.Hour, 25*time.Hour)), check.OutcomeClear},
			"never ran":                    {cronjob(false, map[string]any{}), check.OutcomeClear},
			"run no one knows when":        {cronjob(false, map[string]any{"lastScheduleTime": "soon"}), check.OutcomeUnknown},
		}},
	} {
		for name, tc := range kind.cases {
			t.Run(kind.id+"/"+name, func(t *testing.T) {
				assert.Equal(t, tc.want, judged(t, kind.id, kind.group, kind.resource, kind.kind, tc.object))
			})
		}
	}
}

// A CronJob's object holds its latest run only: what is seen of the runs before tells a failure from a run that is under way.
func TestCronJobRuns(t *testing.T) {
	type seen struct {
		scheduled, succeeded time.Duration
		going                int
	}
	const never = -1
	for name, tc := range map[string]struct {
		runs []seen
		want check.Outcome
	}{
		"failing every minute, one run going":          {[]seen{{20 * time.Minute, time.Hour, 1}, {time.Minute, time.Hour, 1}, {0, time.Hour, 1}}, check.OutcomeFire},
		"failing while many of its runs are retried":   {[]seen{{8 * time.Minute, never, 1}, {time.Minute, never, 7}, {0, never, 8}}, check.OutcomeFire},
		"failing daily, while its next run goes":       {[]seen{{25 * time.Hour, 49 * time.Hour, 0}, {time.Hour, 49 * time.Hour, 1}}, check.OutcomeFire},
		"failing every minute for two minutes":         {[]seen{{2 * time.Minute, time.Hour, 1}, {time.Minute, time.Hour, 1}, {0, time.Hour, 1}}, check.OutcomeClear},
		"healthy runs that are longer than their rest": {[]seen{{10 * time.Minute, 12 * time.Minute, 1}, {5 * time.Minute, 7 * time.Minute, 1}, {0, 2 * time.Minute, 1}}, check.OutcomeClear},
		"a success after failures":                     {[]seen{{20 * time.Minute, time.Hour, 0}, {10 * time.Minute, 9 * time.Minute, 0}}, check.OutcomeClear},
		"the run after a success that followed":        {[]seen{{30 * time.Minute, time.Hour, 0}, {20 * time.Minute, 19 * time.Minute, 0}, {10 * time.Minute, 19 * time.Minute, 1}}, check.OutcomeClear},
		"failing again after a success":                {[]seen{{30 * time.Minute, time.Hour, 0}, {20 * time.Minute, 19 * time.Minute, 0}, {10 * time.Minute, 19 * time.Minute, 0}}, check.OutcomeFire},
	} {
		t.Run(name, func(t *testing.T) {
			var object map[string]any
			for _, run := range tc.runs {
				status := map[string]any{"lastScheduleTime": ago(run.scheduled), "active": make([]any, run.going)}
				if run.succeeded != never {
					status["lastSuccessfulTime"] = ago(run.succeeded)
				}
				object = map[string]any{"metadata": madeAgo(48*time.Hour, map[string]any{"uid": name}), "status": status}
				// Each is observed, as a watch gives it.
				judged(t, "cronjob.failing", "batch", "cronjobs", "CronJob", object)
			}
			assert.Equal(t, tc.want, judged(t, "cronjob.failing", "batch", "cronjobs", "CronJob", object))
		})
	}
}

// Evicted Pods of one Deployment name it, so that a host puts them in one row.
func TestEvictedPodsNameWhatTheyAreOf(t *testing.T) {
	evicted := brokenPod(time.Hour, map[string]any{"phase": "Failed", "reason": "Evicted", "conditions": []any{map[string]any{"type": "Ready", "status": "False", "lastTransitionTime": ago(time.Hour)}}})
	fired, said, _ := findings(t, evicted)

	assert.Equal(t, map[string]string{"pod.failed": "The Pod failed (Evicted)."}, fired)
	assert.Contains(t, said["pod.failed"], `"Deployment"`)
	assert.Contains(t, said["pod.failed"], `"web"`)
}

// The words of a Pod that failed for its memory, and of a refusal without the name of the Pod, which is new at each try.
func TestWorkloadFactsSayWhatIsWrong(t *testing.T) {
	said := func(group, resourceName, kind, name string, object map[string]any) map[string]string {
		native := facts.NewNative(group, resourceName, kind, facts.NewKinds(0)).For(pluginid.ResourceProvider, "cluster")
		return resource.Derive[*unstructured.Unstructured](native, &unstructured.Unstructured{Object: object}).Facts[name].StringMap
	}
	killed := map[string]any{"status": map[string]any{"phase": "Failed", "containerStatuses": []any{map[string]any{"name": "app", "state": map[string]any{"terminated": map[string]any{"reason": "OOMKilled", "finishedAt": ago(time.Hour)}}}}}}
	refused := map[string]any{"status": map[string]any{"conditions": []any{map[string]any{"type": "ReplicaFailure", "status": "True", "reason": "FailedCreate", "message": `pods "web-7d9-x2k" is forbidden: exceeded quota: shop`, "lastTransitionTime": ago(time.Hour)}}}}

	assert.Equal(t, "OOMKilled", said("", "pods", "Pod", facts.FailedPod, killed)["reason"])
	assert.Equal(t, "exceeded quota: shop", said("apps", "deployments", "Deployment", facts.Rollout, refused)["refusal"])
}
