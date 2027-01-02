package logs

import (
	"context"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	appsv1 "k8s.io/api/apps/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"

	logsv2 "github.com/omniviewdev/plugin-sdk/pkg/v2/logs"
)

// recreated is the Deployment "web" as it is when it was deleted and made again under its name.
func recreated() *appsv1.Deployment {
	web := testDeployment("web", webLabels)
	web.UID = types.UID("uid-Deployment-web-again")
	return web
}

// replace makes the cluster hold the Deployment "web" with another UID, which is what a deletion and a
// creation under the same name leaves.
func (a *fakeAPI) replace(web *appsv1.Deployment) {
	a.t.Helper()
	_, err := a.kube.AppsV1().Deployments("ns").Update(context.Background(), web, metav1.UpdateOptions{})
	require.NoError(a.t, err)
}

func (a *fakeAPI) gets(resource string) int {
	n := 0
	for _, call := range a.calls() {
		if call == "get "+resource {
			n++
		}
	}
	return n
}

// ends shows that the events are over.
func (s *started) ends(t *testing.T) {
	t.Helper()
	select {
	case event, open := <-s.out:
		require.False(t, open, "an event came: %v", event)
	case <-time.After(mustHappen):
		t.Fatal("the events did not end")
	}
}

// webRig is a Deployment "web" with one ReplicaSet and these pods, as the engine follows it.
func webRig(t *testing.T) (*fakeAPI, *started) {
	t.Helper()
	api := newFakeAPI(t, testDeployment("web", webLabels))
	api.setReplicaSets(testReplicaSet("web-a", controlledBy("Deployment", "web"), labeledSet(webLabels)))
	api.setPods(webPod("web-a-1"), webPod("web-a-2"))
	return api, api.start(subject{resourceDeployments, "web", "ns", ""})
}

func TestTheEventsEndWhenTheWorkloadWasMadeAgainUnderItsName(t *testing.T) {
	api, run := webRig(t)
	pods, sets := api.watcher("pods"), api.watcher("replicasets")

	// The garbage collector deletes the ReplicaSets of the Deployment that is gone, then their pods. The
	// new Deployment has other ReplicaSets, which are not its predecessor's.
	api.replace(recreated())
	sets.Delete(testReplicaSet("web-a", controlledBy("Deployment", "web"), labeledSet(webLabels)))
	pods.Delete(webPod("web-a-1"))
	assert.Equal(t, "removed ns/web-a-1/app", run.nextSaid(t))
	assert.Equal(t, 1, api.gets("deployments"), "the Deployment is not read again while the catalog has sources")
	pods.Delete(webPod("web-a-2"))
	assert.Equal(t, "removed ns/web-a-2/app", run.nextSaid(t))

	run.ends(t)
	assert.Equal(t, 2, api.gets("deployments"), "one read, when the catalog became empty")
}

func TestTheEventsEndWhenTheWorkloadIsGone(t *testing.T) {
	api, run := webRig(t)
	pods := api.watcher("pods")
	require.NoError(t, api.kube.AppsV1().Deployments("ns").Delete(context.Background(), "web", metav1.DeleteOptions{}))

	pods.Delete(webPod("web-a-1"))
	pods.Delete(webPod("web-a-2"))
	run.nextSaid(t)
	run.nextSaid(t)

	run.ends(t)
}

func TestTheEventsGoOnWhenTheWorkloadHasNoPodsAndIsTheSame(t *testing.T) {
	api, run := webRig(t)
	pods := api.watcher("pods")

	// Scaled to zero: the catalog is empty and the Deployment is the one it was.
	pods.Delete(webPod("web-a-1"))
	pods.Delete(webPod("web-a-2"))
	run.nextSaid(t)
	run.nextSaid(t)
	assert.Eventually(t, func() bool { return api.gets("deployments") == 2 }, mustHappen, time.Millisecond, "it was asked")

	pods.Add(webPod("web-a-3"))
	assert.Equal(t, "added ns/web-a-3/app", run.nextSaid(t), "and the events go on")
	pods.Delete(webPod("web-a-3"))
	run.nextSaid(t)
	assert.Eventually(t, func() bool { return api.gets("deployments") == 3 }, mustHappen, time.Millisecond, "each time it becomes empty")
	pods.Add(webPod("web-a-4"))
	assert.Equal(t, "added ns/web-a-4/app", run.nextSaid(t))
}

func TestTheEventsGoOnWhenTheWorkloadCannotBeReadToTellIfItWasMadeAgain(t *testing.T) {
	for name, err := range map[string]error{
		"the user may not read it": forbidden(),
		"the API server is down":   apierrors.NewServiceUnavailable("secret-down"),
		"the API server fails":     apierrors.NewInternalError(context.DeadlineExceeded),
	} {
		t.Run(name, func(t *testing.T) {
			api, run := webRig(t)
			pods := api.watcher("pods")
			api.replace(recreated())
			api.failGet("deployments", err)
			api.failList("deployments", err)

			pods.Delete(webPod("web-a-1"))
			pods.Delete(webPod("web-a-2"))
			run.nextSaid(t)
			run.nextSaid(t)
			require.Eventually(t, func() bool { return api.gets("deployments") == 2 }, mustHappen, time.Millisecond)

			pods.Add(webPod("web-a-3"))
			assert.Equal(t, "added ns/web-a-3/app", run.nextSaid(t), "it is not known that it was: the catalog is followed")
		})
	}
}

func TestAPodIsNeverTakenForTheEndOfItsCatalog(t *testing.T) {
	api := newFakeAPI(t)
	api.setPods(testPod("web-1"))
	run := api.start(subject{resourcePods, "web-1", "ns", ""})
	pods := api.watcher("pods")

	pods.Delete(testPod("web-1"))
	assert.Equal(t, "removed ns/web-1/app", run.nextSaid(t))
	pods.Add(testPod("web-1"))
	assert.Equal(t, "added ns/web-1/app", run.nextSaid(t), "a Pod made again under its name is a source made again")
	assert.Zero(t, api.gets("pods"))
}

func TestASessionReportsThatItsCatalogStoppedWhenItsWorkloadWasMadeAgain(t *testing.T) {
	r := newWorkloadRig(t, webPod("web-a-1"))
	r.start(resourceDeployments, "web")
	pods := r.api.watcher("pods")
	r.api.watcher("replicasets")
	r.h.WaitState(idOf("web-a-1", "app"), logsv2.StateStreaming)
	assert.False(t, r.h.Summary().CatalogStopped)

	r.api.replace(recreated())
	pods.Delete(webPod("web-a-1"))

	r.h.WaitUntil("the summary to say that the catalog stopped", func() bool { return r.h.Summary().CatalogStopped })
	assert.Equal(t, logsv2.StateRemoved, r.h.State(idOf("web-a-1", "app")), "the sources it had were told gone first")
}
