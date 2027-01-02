package logs

import (
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/watch"

	siglogs "github.com/omniviewdev/plugin-sdk/pkg/signals/logs"
)

// said describes events in a line each: "added ns/web-1/app", "removed ns/web-1/app" and, for an
// event that has a reason, "updated ns/web-1/app: OOMKilled (exit code 137)".
func said(events []siglogs.SourceEvent) []string {
	out := []string{}
	for _, event := range events {
		line := map[siglogs.SourceEventType]string{
			siglogs.SourceAdded: "added", siglogs.SourceUpdated: "updated", siglogs.SourceRemoved: "removed",
		}[event.Type] + " " + event.Source.ID
		if event.Reason != "" {
			line += ": " + event.Reason
		}
		out = append(out, line)
	}
	return out
}

func idsOf(sources []siglogs.LogSource) []string {
	out := []string{}
	for _, source := range sources {
		out = append(out, source.ID)
	}
	return out
}

// workloadCatalog is the catalog of a session on the workload of a resource called "w", the way
// the resolver makes it.
func workloadCatalog(resource, kind string) *catalog {
	return newCatalog(resource, "w", uidOf(kind, "w"))
}

func TestAWorkloadReadsThePodsItControls(t *testing.T) {
	for _, tc := range []struct{ resource, kind string }{
		{resourceStatefulSets, "StatefulSet"},
		{resourceDaemonSets, "DaemonSet"},
		{resourceReplicaSets, "ReplicaSet"},
		{resourceJobs, "Job"},
	} {
		t.Run(tc.kind, func(t *testing.T) {
			c := workloadCatalog(tc.resource, tc.kind)
			notController := func(pod *corev1.Pod) {
				ownedBy(tc.kind, "w")(pod)
				pod.OwnerReferences[0].Controller = nil
			}

			assert.Equal(t, []string{"added ns/mine/app"}, said(c.podChanged(watch.Added, testPod("mine", ownedBy(tc.kind, "w")))))
			assert.Empty(t, c.podChanged(watch.Added, testPod("another-workloads", ownedBy(tc.kind, "other"))), "a pod of another workload of the kind")
			assert.Empty(t, c.podChanged(watch.Added, testPod("another-kinds", ownedBy("Other"+tc.kind, "w"))), "a pod of a workload of another kind with the name")
			assert.Empty(t, c.podChanged(watch.Added, testPod("an-orphan")), "an orphan: it matches the selector, nothing controls it")
			assert.Empty(t, c.podChanged(watch.Added, testPod("not-controlled", notController)), "an owner that is not the controller")
			assert.Equal(t, []string{"ns/mine/app"}, idsOf(c.sources()))
		})
	}
}

func TestADeploymentReadsThePodsOfTheReplicaSetsItControls(t *testing.T) {
	c := workloadCatalog(resourceDeployments, "Deployment")
	assert.Empty(t, c.replicaSetChanged(watch.Added, testReplicaSet("w-abc", controlledBy("Deployment", "w"))))
	assert.Empty(t, c.replicaSetChanged(watch.Added, testReplicaSet("v-abc", controlledBy("Deployment", "v"))), "a ReplicaSet of another Deployment")
	assert.Empty(t, c.replicaSetChanged(watch.Added, testReplicaSet("by-hand")), "a ReplicaSet nobody controls")

	assert.Equal(t, []string{"added ns/mine/app"}, said(c.podChanged(watch.Added, testPod("mine", ownedBy("ReplicaSet", "w-abc")))))
	assert.Empty(t, c.podChanged(watch.Added, testPod("the-others", ownedBy("ReplicaSet", "v-abc"))), "a pod of the ReplicaSet of another Deployment, whose labels overlap")
	assert.Empty(t, c.podChanged(watch.Added, testPod("by-hands", ownedBy("ReplicaSet", "by-hand"))), "a pod of a ReplicaSet that no Deployment controls")
	assert.Empty(t, c.podChanged(watch.Added, testPod("direct", ownedBy("Deployment", "w"))), "a Deployment does not control pods itself")
	assert.Empty(t, c.podChanged(watch.Added, testPod("an-orphan")))
	assert.Equal(t, []string{"ns/mine/app"}, idsOf(c.sources()))
}

func TestARolloutMovesTheCatalogToTheNewReplicaSet(t *testing.T) {
	c := workloadCatalog(resourceDeployments, "Deployment")
	old := controlledBy("Deployment", "w")
	assert.Empty(t, c.replicaSetsListed(objectsOf([]appsv1.ReplicaSet{*testReplicaSet("w-old", old)})))
	assert.Equal(t, []string{"added ns/old-1/app", "added ns/old-2/app"},
		said(c.podsListed([]corev1.Pod{*testPod("old-1", ownedBy("ReplicaSet", "w-old")), *testPod("old-2", ownedBy("ReplicaSet", "w-old"))})))

	// The Deployment creates its new ReplicaSet and the pods of it come up, one at a time.
	assert.Empty(t, c.replicaSetChanged(watch.Added, testReplicaSet("w-new", old)))
	assert.Equal(t, []string{"added ns/new-1/app"}, said(c.podChanged(watch.Added, testPod("new-1", pending, ownedBy("ReplicaSet", "w-new")))))
	assert.Equal(t, []string{"updated ns/new-1/app"}, said(c.podChanged(watch.Modified, testPod("new-1", ownedBy("ReplicaSet", "w-new")))))
	assert.Equal(t, []string{"removed ns/old-1/app"}, said(c.podChanged(watch.Deleted, testPod("old-1", ownedBy("ReplicaSet", "w-old")))))
	assert.Equal(t, []string{"added ns/new-2/app"}, said(c.podChanged(watch.Added, testPod("new-2", ownedBy("ReplicaSet", "w-new")))))
	assert.Equal(t, []string{"removed ns/old-2/app"}, said(c.podChanged(watch.Deleted, testPod("old-2", ownedBy("ReplicaSet", "w-old")))))

	// The old ReplicaSet goes after its pods did.
	assert.Empty(t, c.replicaSetChanged(watch.Deleted, testReplicaSet("w-old", old)))
	assert.Equal(t, []string{"ns/new-1/app", "ns/new-2/app"}, idsOf(c.sources()))
}

func TestAPodSeenBeforeItsReplicaSetJoinsWhenTheReplicaSetDoes(t *testing.T) {
	// The pods and the ReplicaSets of a Deployment are two watches: nothing orders them.
	c := workloadCatalog(resourceDeployments, "Deployment")
	assert.Empty(t, c.podChanged(watch.Added, testPod("new-1", ownedBy("ReplicaSet", "w-new"))), "its ReplicaSet is not known yet")
	assert.Empty(t, c.podChanged(watch.Modified, testPod("new-1", ownedBy("ReplicaSet", "w-new"))))
	assert.Empty(t, c.podChanged(watch.Added, testPod("new-2", ownedBy("ReplicaSet", "w-new"))))
	assert.Empty(t, c.sources())

	assert.Equal(t, []string{"added ns/new-1/app", "added ns/new-2/app"},
		said(c.replicaSetChanged(watch.Added, testReplicaSet("w-new", controlledBy("Deployment", "w")))))
}

func TestAReplicaSetThatIsDeletedKeepsItsPodsUntilTheyAreGone(t *testing.T) {
	setup := func() *catalog {
		c := workloadCatalog(resourceDeployments, "Deployment")
		c.replicaSetsListed(objectsOf([]appsv1.ReplicaSet{
			*testReplicaSet("w-a", controlledBy("Deployment", "w")), *testReplicaSet("w-b", controlledBy("Deployment", "w")),
		}))
		c.podsListed([]corev1.Pod{*testPod("a-1", ownedBy("ReplicaSet", "w-a")), *testPod("b-1", ownedBy("ReplicaSet", "w-b"))})
		return c
	}

	// The garbage collector deletes the ReplicaSets of a Deployment that is deleted before their pods, which
	// spend their grace period terminating: what they write then is what says why.
	deleted := setup()
	assert.Empty(t, deleted.replicaSetChanged(watch.Deleted, testReplicaSet("w-a", controlledBy("Deployment", "w"))), "its pods stay")
	assert.Equal(t, []string{"ns/a-1/app", "ns/b-1/app"}, idsOf(deleted.sources()))
	assert.Equal(t, []string{"updated ns/a-1/app"}, said(deleted.podChanged(watch.Modified, testPod("a-1", ownedBy("ReplicaSet", "w-a"), deleting))), "and are followed")
	assert.Equal(t, []string{"removed ns/a-1/app"}, said(deleted.podChanged(watch.Deleted, testPod("a-1", ownedBy("ReplicaSet", "w-a")))))
	// The ReplicaSet is forgotten with its last pod: a pod that points to it now is nobody's.
	assert.Empty(t, deleted.podChanged(watch.Added, testPod("a-2", ownedBy("ReplicaSet", "w-a"))))
	assert.Equal(t, []string{"ns/b-1/app"}, idsOf(deleted.sources()))

	// A ReplicaSet that its Deployment lets go of (its owner reference is taken off) is not one of its: its
	// pods are not the Deployment's any more, and go at once.
	released := setup()
	assert.Equal(t, []string{"removed ns/a-1/app"}, said(released.replicaSetChanged(watch.Modified, testReplicaSet("w-a"))))

	// A list that does not have a ReplicaSet says it was deleted. One that has it, with no owner, says it was released.
	listed := setup()
	assert.Empty(t, listed.replicaSetsListed(objectsOf([]appsv1.ReplicaSet{*testReplicaSet("w-a", controlledBy("Deployment", "w"))})), "w-b was deleted: its pods stay")
	assert.Equal(t, []string{"ns/a-1/app", "ns/b-1/app"}, idsOf(listed.sources()))
	assert.Equal(t, []string{"removed ns/b-1/app"}, said(listed.podsListed([]corev1.Pod{*testPod("a-1", ownedBy("ReplicaSet", "w-a"))})), "a list without the pod says it is gone")
	assert.Empty(t, listed.podChanged(watch.Added, testPod("b-2", ownedBy("ReplicaSet", "w-b"))), "the ReplicaSet is forgotten with its last pod")
	relisted := setup()
	assert.Equal(t, []string{"removed ns/b-1/app"},
		said(relisted.replicaSetsListed(objectsOf([]appsv1.ReplicaSet{*testReplicaSet("w-a", controlledBy("Deployment", "w")), *testReplicaSet("w-b")}))))
}

func TestAnAdoptedPodJoinsAndAReleasedPodLeaves(t *testing.T) {
	t.Run("a StatefulSet", func(t *testing.T) {
		c := workloadCatalog(resourceStatefulSets, "StatefulSet")
		assert.Empty(t, c.podChanged(watch.Added, testPod("p", orphaned)))
		assert.Equal(t, []string{"added ns/p/app"}, said(c.podChanged(watch.Modified, testPod("p", ownedBy("StatefulSet", "w")))), "adopted")
		assert.Equal(t, []string{"removed ns/p/app"}, said(c.podChanged(watch.Modified, testPod("p", orphaned))), "released: the controller took its owner reference off")
		assert.Empty(t, c.sources())
	})
	t.Run("a Deployment's ReplicaSet", func(t *testing.T) {
		c := workloadCatalog(resourceDeployments, "Deployment")
		c.replicaSetChanged(watch.Added, testReplicaSet("w-a", controlledBy("Deployment", "w")))
		assert.Empty(t, c.podChanged(watch.Added, testPod("p")))
		assert.Equal(t, []string{"added ns/p/app"}, said(c.podChanged(watch.Modified, testPod("p", ownedBy("ReplicaSet", "w-a")))))
		assert.Equal(t, []string{"removed ns/p/app"}, said(c.podChanged(watch.Modified, testPod("p", ownedBy("ReplicaSet", "another")))), "adopted by another ReplicaSet")
	})
}

func TestTwoWorkloadsWithOverlappingLabelsEachReadTheirOwnPods(t *testing.T) {
	// Two Deployments whose selectors match the same labels list the same pods and the same
	// ReplicaSets: each catalog keeps the ones its Deployment controls.
	web := newCatalog(resourceDeployments, "web", uidOf("Deployment", "web"))
	canary := newCatalog(resourceDeployments, "canary", uidOf("Deployment", "canary"))
	sets := []appsv1.ReplicaSet{*testReplicaSet("web-a", controlledBy("Deployment", "web")), *testReplicaSet("canary-a", controlledBy("Deployment", "canary"))}
	pods := []corev1.Pod{
		*testPod("web-a-1", ownedBy("ReplicaSet", "web-a")), *testPod("canary-a-1", ownedBy("ReplicaSet", "canary-a")),
		*testPod("stray"),
	}
	for _, c := range []*catalog{web, canary} {
		c.replicaSetsListed(objectsOf(sets))
		c.podsListed(pods)
	}
	assert.Equal(t, []string{"ns/web-a-1/app"}, idsOf(web.sources()))
	assert.Equal(t, []string{"ns/canary-a-1/app"}, idsOf(canary.sources()))

	// And a ReplicaSet of the first one that the second sees too does not move a pod.
	for _, c := range []*catalog{web, canary} {
		c.replicaSetChanged(watch.Modified, testReplicaSet("web-a", controlledBy("Deployment", "web")))
	}
	assert.Equal(t, []string{"ns/web-a-1/app"}, idsOf(web.sources()))
	assert.Equal(t, []string{"ns/canary-a-1/app"}, idsOf(canary.sources()))
}

func TestAContainerThatRestartsIsUpdatedWithHowItsPreviousInstanceEnded(t *testing.T) {
	c := workloadCatalog(resourceStatefulSets, "StatefulSet")
	own := ownedBy("StatefulSet", "w")
	assert.Equal(t, []string{"added ns/p/app"}, said(c.podChanged(watch.Added, testPod("p", own))))

	events := c.podChanged(watch.Modified, testPod("p", own, restarted("app", 2, "OOMKilled", 137)))

	assert.Equal(t, []string{"updated ns/p/app: OOMKilled (exit code 137)"}, said(events))
	require.Len(t, events, 1)
	assert.Equal(t, containerID("p", "app", 2), events[0].Source.Instance, "the new instance is the new container")

	// The same container again, with a change that is not a restart: no reason, the instance is the one it was.
	again := c.podChanged(watch.Modified, testPod("p", own, restarted("app", 2, "OOMKilled", 137), notReady))
	assert.Equal(t, []string{"updated ns/p/app"}, said(again))

	// The next restart has its own reason.
	assert.Equal(t, []string{"updated ns/p/app: Error (exit code 1)"}, said(c.podChanged(watch.Modified, testPod("p", own, restarted("app", 3, "Error", 1), notReady))))
}

func TestAPodThatIsBeingDeletedLosesItsInstanceAndItsUpdateIsNoRestart(t *testing.T) {
	c := workloadCatalog(resourceStatefulSets, "StatefulSet")
	own := ownedBy("StatefulSet", "w")
	restartedOnce := restarted("app", 2, "OOMKilled", 137)
	assert.Equal(t, []string{"added ns/p/app"}, said(c.podChanged(watch.Added, testPod("p", own, restartedOnce))))

	events := c.podChanged(watch.Modified, testPod("p", own, restartedOnce, deleting))

	// The reason of an update is how the container that the new instance replaces ended. The container of
	// this pod ends with the pod, and nothing replaces it: the update has no reason.
	assert.Equal(t, []string{"updated ns/p/app"}, said(events))
	require.Len(t, events, 1)
	assert.Empty(t, events[0].Source.Instance, "the SDK does not open it afresh")
}

// The SDK cuts the stream of a source whose instance changes after a while (ReplaceGrace), and a pod may write for longer than that before it goes.
func TestAContainerThatIsReadKeepsItsInstanceWhileItsPodIsDeleted(t *testing.T) {
	c := workloadCatalog(resourceStatefulSets, "StatefulSet")
	own := ownedBy("StatefulSet", "w")
	both := withContainers(nil, []string{"app", "side"}, nil)
	c.lastRead = func(source string) string {
		if source == "ns/p/app" {
			return containerID("p", "app", 1)
		}
		return ""
	}
	c.podChanged(watch.Added, testPod("p", own, both))

	for _, mods := range [][]func(*corev1.Pod){{own, both, deleting}, {own, both, deleting, exited("app", 0)}} {
		c.podChanged(watch.Modified, testPod("p", mods...))
		sources := c.sources()
		require.Len(t, sources, 2)
		assert.Equal(t, containerID("p", "app", 1), sources[0].Instance, "its stream is open, and is read to its end")
		assert.Empty(t, sources[1].Instance, "its stream is not, and is not opened afresh")
	}
}

func TestAPendingContainerBecomesOpenableWhenItsContainerStarts(t *testing.T) {
	c := workloadCatalog(resourceStatefulSets, "StatefulSet")
	own := ownedBy("StatefulSet", "w")

	first := c.podChanged(watch.Added, testPod("p", own, pending))
	assert.Equal(t, []string{"added ns/p/app"}, said(first))
	require.Len(t, first, 1)
	assert.Empty(t, first[0].Source.Instance, "there is nothing to open yet")
	assert.NotContains(t, first[0].Source.Labels, "node")

	scheduledOn := c.podChanged(watch.Modified, testPod("p", own, pending, scheduled("node-3")))
	assert.Equal(t, []string{"updated ns/p/app"}, said(scheduledOn))
	require.Len(t, scheduledOn, 1)
	assert.Equal(t, "node-3", scheduledOn[0].Source.Labels["node"])
	assert.Empty(t, scheduledOn[0].Source.Instance)

	started := c.podChanged(watch.Modified, testPod("p", own))
	assert.Equal(t, []string{"updated ns/p/app"}, said(started), "the first container is a start, not a restart: it has no reason")
	require.Len(t, started, 1)
	assert.Equal(t, containerID("p", "app", 1), started[0].Source.Instance)
}

func TestOnlyAChangeOfASourceIsAnEvent(t *testing.T) {
	own := ownedBy("StatefulSet", "w")
	for _, tc := range []struct {
		name string
		mod  func(*corev1.Pod)
		want []string
	}{
		{"nothing the sources show", func(pod *corev1.Pod) { pod.ResourceVersion = "2"; pod.Labels = map[string]string{"x": "y"} }, nil},
		{"the node", func(pod *corev1.Pod) { pod.Spec.NodeName = "node-9" }, []string{"updated ns/p/app"}},
		{"the pod is no longer ready", notReady, []string{"updated ns/p/app"}},
		{"the pod is ready later", readySince(t0.Add(time.Hour)), []string{"updated ns/p/app"}},
		{"the pod succeeded", inPhase(corev1.PodSucceeded), []string{"updated ns/p/app"}},
		{"the pod is being deleted", deleting, []string{"updated ns/p/app"}},
		{"a restart count", restartCount("app", 4), []string{"updated ns/p/app"}},
		{"a new container", restarted("app", 2, "Error", 1), []string{"updated ns/p/app: Error (exit code 1)"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := workloadCatalog(resourceStatefulSets, "StatefulSet")
			c.podChanged(watch.Added, testPod("p", own))
			got := said(c.podChanged(watch.Modified, testPod("p", own, tc.mod)))
			if tc.want == nil {
				assert.Empty(t, got)
				return
			}
			assert.Equal(t, tc.want, got)
		})
	}
}

func TestAPodThatIsDeletedRemovesItsSources(t *testing.T) {
	c := workloadCatalog(resourceStatefulSets, "StatefulSet")
	own := ownedBy("StatefulSet", "w")
	all := withContainers([]string{"setup"}, []string{"app", "side"}, []string{"debug"})
	assert.Len(t, c.podChanged(watch.Added, testPod("p", own, all)), 4)

	assert.Equal(t, []string{"removed ns/p/app", "removed ns/p/debug", "removed ns/p/setup", "removed ns/p/side"}, said(c.podChanged(watch.Deleted, testPod("p", own, all))))
	assert.Empty(t, c.sources())
	assert.Empty(t, c.podChanged(watch.Deleted, testPod("p", own, all)), "a pod that is gone is gone")
	assert.Empty(t, c.podChanged(watch.Deleted, testPod("never-seen", own)))
}

func TestAPodThatIsReplacedUnderItsNameKeepsTheNewOne(t *testing.T) {
	c := workloadCatalog(resourceStatefulSets, "StatefulSet")
	own := ownedBy("StatefulSet", "w")
	c.podChanged(watch.Added, testPod("p", own))

	// The new pod has the name and not the UID of the old one; the old one's deletion reaches the
	// catalog after the new one's addition.
	newer := testPod("p", own)
	newer.UID = "uid-p-newer"
	newer.Status.ContainerStatuses[0].ContainerID = "containerd://newer"
	assert.Equal(t, []string{"updated ns/p/app"}, said(c.podChanged(watch.Added, newer)))
	assert.Empty(t, c.podChanged(watch.Deleted, testPod("p", own)), "the old pod's deletion is not the new pod's")
	assert.Equal(t, []string{"ns/p/app"}, idsOf(c.sources()))
	require.Len(t, c.sources(), 1)
	assert.Equal(t, "containerd://newer", c.sources()[0].Instance)
	assert.Equal(t, []string{"removed ns/p/app"}, said(c.podChanged(watch.Deleted, newer)))
}

func TestAChangeOfAPodThatWasNeverSeenIsAnAdd(t *testing.T) {
	c := workloadCatalog(resourceStatefulSets, "StatefulSet")
	assert.Equal(t, []string{"added ns/p/app"}, said(c.podChanged(watch.Modified, testPod("p", ownedBy("StatefulSet", "w")))))
}

func TestAListTellsWhatChangedSinceTheOneBefore(t *testing.T) {
	c := workloadCatalog(resourceStatefulSets, "StatefulSet")
	own := ownedBy("StatefulSet", "w")
	assert.Equal(t, []string{"added ns/a/app", "added ns/b/app", "added ns/c/app"},
		said(c.podsListed([]corev1.Pod{*testPod("c", own), *testPod("a", own), *testPod("b", own)})))

	// a is gone, b restarted, c did not change, d is new and e is not the workload's.
	assert.Equal(t, []string{"removed ns/a/app", "updated ns/b/app: Error (exit code 2)", "added ns/d/app"},
		said(c.podsListed([]corev1.Pod{*testPod("b", own, restarted("app", 2, "Error", 2)), *testPod("c", own), *testPod("d", own), *testPod("e")})))
	assert.Equal(t, []string{"ns/b/app", "ns/c/app", "ns/d/app"}, idsOf(c.sources()))

	assert.Equal(t, []string{"removed ns/b/app", "removed ns/c/app", "removed ns/d/app"}, said(c.podsListed(nil)))
	assert.Empty(t, c.sources())
}

func TestAListChecksMembershipAgain(t *testing.T) {
	c := workloadCatalog(resourceStatefulSets, "StatefulSet")
	own := ownedBy("StatefulSet", "w")
	c.podsListed([]corev1.Pod{*testPod("kept", own), *testPod("released", own)})

	assert.Equal(t, []string{"added ns/adopted/app", "removed ns/released/app"},
		said(c.podsListed([]corev1.Pod{*testPod("kept", own), *testPod("released", orphaned), *testPod("adopted", own)})))
}

func TestThePodResourceReadsItsOnePod(t *testing.T) {
	c := newCatalog(resourcePods, "web-1", "")
	all := withContainers([]string{"setup"}, []string{"app"}, []string{"debug"})

	assert.Empty(t, c.podChanged(watch.Added, testPod("web-2", all)), "another pod")
	added := c.podChanged(watch.Added, testPod("web-1", all))
	assert.Equal(t, []string{"added ns/web-1/setup", "added ns/web-1/app", "added ns/web-1/debug"}, said(added), "a Pod has no owner to ask of: it is the pod itself")
	for _, event := range added {
		assert.True(t, event.Source.Default, "%s: a Pod's logs show every container", event.Source.ID)
	}
	// The restart count is in the rank of every container of the pod, so each is updated, and the
	// one that restarted carries why.
	assert.Equal(t, []string{"updated ns/web-1/setup", "updated ns/web-1/app: OOMKilled (exit code 137)", "updated ns/web-1/debug"},
		said(c.podChanged(watch.Modified, testPod("web-1", all, restarted("app", 2, "OOMKilled", 137)))), "it follows the container across a restart")
	assert.Equal(t, []string{"removed ns/web-1/app", "removed ns/web-1/debug", "removed ns/web-1/setup"}, said(c.podChanged(watch.Deleted, testPod("web-1", all))))

	assert.Equal(t, []string{"added ns/web-1/app"}, said(newCatalog(resourcePods, "web-1", "").podsListed([]corev1.Pod{*testPod("web-1"), *testPod("web-2")})))
}

func TestTheFateOfAContainerIsThatOfThePodAsTheCatalogLastSawIt(t *testing.T) {
	c := workloadCatalog(resourceStatefulSets, "StatefulSet")
	own := ownedBy("StatefulSet", "w")
	_, known := c.fate("p", "app")
	assert.False(t, known, "a pod the catalog has not seen")

	c.podChanged(watch.Added, testPod("p", own))
	fate, known := c.fate("p", "app")
	require.True(t, known)
	assert.Equal(t, containerFate{instance: containerID("p", "app", 1), running: true, started: t0, pod: "uid-p"}, fate)
	_, known = c.fate("p", "side")
	assert.False(t, known, "a container the pod does not have")

	c.podChanged(watch.Modified, testPod("p", own, crashLooping("app", "Error", 1)))
	fate, _ = c.fate("p", "app")
	assert.Equal(t, containerFate{instance: containerID("p", "app", 1), restarts: true, restarted: true, pod: "uid-p"}, fate, "it waits to be started again")

	c.podChanged(watch.Modified, testPod("p", own, withRestartPolicy(corev1.RestartPolicyNever), exited("app", 1)))
	fate, _ = c.fate("p", "app")
	assert.Equal(t, containerFate{instance: containerID("p", "app", 1), pod: "uid-p"}, fate, "it is over")

	c.podChanged(watch.Deleted, testPod("p", own))
	_, known = c.fate("p", "app")
	assert.False(t, known, "a pod that is gone")
}

func TestTheFateOfAContainerCanBeAskedWhileTheCatalogChanges(t *testing.T) {
	// The kind asks from the goroutine of a stream and the feeds change the catalog from theirs: the
	// race detector is what fails this test when the pods are not guarded.
	c := workloadCatalog(resourceStatefulSets, "StatefulSet")
	own := ownedBy("StatefulSet", "w")
	c.podChanged(watch.Added, testPod("p", own))
	stop := make(chan struct{})
	var asking sync.WaitGroup
	asking.Add(1)
	go func() {
		defer asking.Done()
		for {
			select {
			case <-stop:
				return
			default:
				c.fate("p", "app")
			}
		}
	}()
	for range 300 {
		c.podChanged(watch.Modified, testPod("p", own, exited("app", 1)))
		c.podChanged(watch.Deleted, testPod("p", own))
		c.podChanged(watch.Added, testPod("p", own))
		c.podsListed([]corev1.Pod{*testPod("p", own)})
	}
	close(stop)
	asking.Wait()

	_, known := c.fate("p", "app")
	assert.True(t, known)
}

func TestTheSessionsThatFollowAreAskedByTheResourceTheyFollow(t *testing.T) {
	own := ownedBy("StatefulSet", "w")
	following := workloadCatalog(resourceStatefulSets, "StatefulSet")
	following.podChanged(watch.Added, testPod("p", own, exited("app", 1)))
	key := originKey{connection: "c", resource: resourceStatefulSets, namespace: "ns", name: "w"}
	var live liveCatalogs

	_, known := live.fate(key, "p", "app")
	assert.False(t, known, "no session")
	remove := live.add(key, following)
	fate, known := live.fate(key, "p", "app")
	require.True(t, known)
	assert.True(t, fate.restarts)
	for name, other := range map[string]originKey{
		"another connection": {connection: "d", resource: resourceStatefulSets, namespace: "ns", name: "w"},
		"another namespace":  {connection: "c", resource: resourceStatefulSets, namespace: "other", name: "w"},
		"another resource":   {connection: "c", resource: resourceStatefulSets, namespace: "ns", name: "v"},
		"another kind":       {connection: "c", resource: resourceDaemonSets, namespace: "ns", name: "w"},
	} {
		_, known = live.fate(other, "p", "app")
		assert.False(t, known, name)
	}

	// A second session on the same resource that has not seen the pod does not hide what the first has.
	second := workloadCatalog(resourceStatefulSets, "StatefulSet")
	removeSecond := live.add(key, second)
	_, known = live.fate(key, "p", "app")
	assert.True(t, known)
	removeSecond()
	remove()
	_, known = live.fate(key, "p", "app")
	assert.False(t, known, "a session that ended is not asked")

	var nowhere *liveCatalogs
	_, known = nowhere.fate(key, "p", "app")
	assert.False(t, known)
	nowhere.add(key, following)()
}
