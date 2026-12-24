package logs

import (
	"context"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	batchv1 "k8s.io/api/batch/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// A CronJob selects no pods: its pods are those of the Jobs it controls, the ones it makes while the session runs too.
func TestACronJobIsReadThroughItsJobs(t *testing.T) {
	jobOf := func(name, cronJob string) *batchv1.Job {
		job := testJob(name, nil)
		job.OwnerReferences = []metav1.OwnerReference{controllerRef("CronJob", cronJob)}
		return job
	}
	of := func(job string) map[string]string { return map[string]string{"job-name": job} }
	api := newFakeAPI(t,
		&batchv1.CronJob{ObjectMeta: metav1.ObjectMeta{Name: "nightly", Namespace: "ns", UID: uidOf("CronJob", "nightly")}},
		jobOf("nightly-1", "nightly"), jobOf("weekly-1", "weekly"))
	api.setPods(testPod("mine", ownedBy("Job", "nightly-1"), labeled(of("nightly-1"))), testPod("theirs", ownedBy("Job", "weekly-1"), labeled(of("weekly-1"))))

	run := api.start(subject{"k8s:batch/cronjobs", "nightly", "ns", nil, ""})

	assert.Equal(t, []string{"ns/mine/app"}, idsOf(run.sources))
	assert.Equal(t, []request{{resource: "pods", labels: "job-name"}}, api.listed("pods"), "the pods of jobs alone are listed")

	api.watcher("pods").Add(testPod("next", ownedBy("Job", "nightly-2"), labeled(of("nightly-2"))))
	_, err := api.kube.BatchV1().Jobs("ns").Create(context.Background(), jobOf("nightly-2", "nightly"), metav1.CreateOptions{})
	require.NoError(t, err)
	assert.Equal(t, "added ns/next/app", run.nextSaid(t), "the pod of the next run is the CronJob's once its Job is known")
}
