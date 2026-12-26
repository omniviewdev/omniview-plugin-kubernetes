package logs

import (
	"math"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	siglogs "github.com/omniviewdev/plugin-sdk/pkg/signals/logs"
)

// sourcesOf is the log sources of a described pod, without the restart texts.
func sourcesOf(described []podSource) []siglogs.LogSource {
	out := make([]siglogs.LogSource, 0, len(described))
	for _, d := range described {
		out = append(out, d.LogSource)
	}
	return out
}

func TestContainerSourcesDescribeEachContainerOfAPod(t *testing.T) {
	pod := testPod("web-1", withContainers([]string{"setup"}, []string{"app", "side"}, []string{"debug"}))
	rank := []int64{0, t0.Add(time.Minute).Unix(), 0, t0.Unix()}

	got := sourcesOf(containerSources(resourceDeployments, pod))

	want := func(container string, isDefault bool) siglogs.LogSource {
		return siglogs.LogSource{
			ID:       "ns/web-1/" + container,
			Kind:     "container",
			Label:    "web-1/" + container,
			Labels:   map[string]string{"pod": "web-1", "container": container, "node": "node-1"},
			Rank:     rank,
			Default:  isDefault,
			Instance: containerID("web-1", container, 1),
		}
	}
	// Init containers first, then the regular ones, then the ephemeral ones: the order of the pod.
	assert.Equal(t, []siglogs.LogSource{want("setup", false), want("app", true), want("side", true), want("debug", false)}, got)
}

// A viewer of a log that has no line says what the container waits for: the reason is a label of its source, which goes when the container runs.
func TestASourceSaysWhatItsContainerWaitsFor(t *testing.T) {
	waits := func(reason string) func(*corev1.Pod) {
		return func(pod *corev1.Pod) {
			pod.Status.ContainerStatuses[0].State = corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: reason, Message: "Back-off pulling image \"registry.example/private\""}}
		}
	}
	unschedulable := func(pod *corev1.Pod) {
		pod.Status.ContainerStatuses = nil
		pod.Status.Conditions = []corev1.PodCondition{{Type: corev1.PodScheduled, Status: corev1.ConditionFalse, Reason: corev1.PodReasonUnschedulable}}
	}
	waiting := func(mods ...func(*corev1.Pod)) string {
		return sourcesOf(containerSources(resourcePods, testPod("web-1", append([]func(*corev1.Pod){withContainers(nil, []string{"app"}, nil)}, mods...)...)))[0].Labels["waiting"]
	}

	assert.Equal(t, "ImagePullBackOff", waiting(waits("ImagePullBackOff")))
	assert.Equal(t, "CreateContainerConfigError", waiting(waits("CreateContainerConfigError")))
	assert.Equal(t, "Unschedulable", waiting(unschedulable))
	assert.Equal(t, "Pending", waiting(func(pod *corev1.Pod) { pod.Status.ContainerStatuses = nil }))
	assert.Empty(t, waiting(), "a container that runs waits for nothing")
}

// The status calls a container that exited "terminated" for a while before it calls it "waiting": one that will be started again waits for that from its end.
func TestAnEndedContainerThatWillBeStartedAgainSaysThatItWaits(t *testing.T) {
	waiting := func(policy corev1.RestartPolicy, code int32) string {
		pod := testPod("web-1", withContainers(nil, []string{"app"}, nil), func(pod *corev1.Pod) {
			pod.Spec.RestartPolicy = policy
			pod.Status.ContainerStatuses[0].State = corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{ExitCode: code, Reason: "Error"}}
		})
		return sourcesOf(containerSources(resourcePods, pod))[0].Labels["waiting"]
	}

	assert.Equal(t, "Restarting", waiting(corev1.RestartPolicyAlways, 0))
	assert.Equal(t, "Restarting", waiting(corev1.RestartPolicyOnFailure, 137))
	assert.Empty(t, waiting(corev1.RestartPolicyOnFailure, 0), "a Job's container that finished waits for nothing")
	assert.Empty(t, waiting(corev1.RestartPolicyNever, 1), "nothing starts it again")

	initDone := testPod("web-1", withContainers([]string{"setup"}, []string{"app"}, nil), func(pod *corev1.Pod) {
		pod.Status.InitContainerStatuses[0].State = corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{ExitCode: 0}}
	})
	assert.Empty(t, sourcesOf(containerSources(resourcePods, initDone))[0].Labels["waiting"], "an init container that completed is done")
}

func TestAContainerHasNoInstanceUntilItHasAContainer(t *testing.T) {
	// A pod that is not on a node yet: its containers have no container, and the pod has no node.
	unscheduled := testPod("web-1", withContainers(nil, []string{"app", "side"}, nil), pending)
	got := sourcesOf(containerSources(resourceDeployments, unscheduled))
	require.Len(t, got, 2)
	for _, source := range got {
		assert.Empty(t, source.Instance, "%s has no container to read yet", source.ID)
		assert.NotContains(t, source.Labels, "node", "%s: no node label until the pod has a node", source.ID)
		assert.Equal(t, map[string]string{"pod": "web-1", "container": source.Labels["container"], "waiting": "ContainerCreating"}, source.Labels)
	}

	// Scheduled, the containers are still being created: the node is known, the instance is not.
	onNode := sourcesOf(containerSources(resourceDeployments, testPod("web-1", withContainers(nil, []string{"app"}, nil), pending, scheduled("node-7"))))
	require.Len(t, onNode, 1)
	assert.Equal(t, "node-7", onNode[0].Labels["node"])
	assert.Empty(t, onNode[0].Instance)

	// One container has started and its sibling has not.
	mixed := testPod("web-1", withContainers(nil, []string{"app", "side"}, nil))
	mixed.Status.ContainerStatuses[1].ContainerID = ""
	instances := map[string]string{}
	for _, source := range sourcesOf(containerSources(resourceDeployments, mixed)) {
		instances[source.Labels["container"]] = source.Instance
	}
	assert.Equal(t, map[string]string{"app": containerID("web-1", "app", 1), "side": ""}, instances)
}

func TestAContainerOfAPodThatIsBeingDeletedHasNoInstanceInTheSessionOfAWorkload(t *testing.T) {
	// A source with no instance is not opened and holds no slot, and the SDK lets a reader that is open go
	// on until its stream ends: a workload does not open afresh a pod that is being deleted, and still reads
	// the last lines of the ones it reads already. The session of a Pod is the pod's own, asked for by its
	// name, and reads it whatever it is doing.
	for _, tc := range []struct {
		resource string
		opens    bool
	}{
		{resourcePods, true},
		{resourceDeployments, false}, {resourceStatefulSets, false}, {resourceDaemonSets, false},
		{resourceReplicaSets, false}, {resourceJobs, false},
	} {
		t.Run(tc.resource, func(t *testing.T) {
			all := withContainers([]string{"setup"}, []string{"app", "side"}, []string{"debug"})
			for _, source := range containerSources(tc.resource, testPod("web-1", all, deleting)) {
				want := containerID("web-1", source.Labels[dimContainer], 1)
				if tc.opens {
					assert.Equal(t, want, source.Instance, source.ID)
				} else {
					assert.Empty(t, source.Instance, "%s: not opened afresh", source.ID)
				}
				assert.Equal(t, want, source.fate.instance, "%s: what the end of its stream means is told by the container it reads", source.ID)
			}
			for _, source := range containerSources(tc.resource, testPod("web-1", all)) {
				assert.NotEmpty(t, source.Instance, "%s: a pod that is not being deleted is opened", source.ID)
			}
		})
	}
}

func TestWhichContainersAreInTheDefaultRule(t *testing.T) {
	all := withContainers([]string{"setup"}, []string{"app"}, []string{"debug"})
	for _, tc := range []struct {
		name     string
		resource string
		phase    corev1.PodPhase
		deleting bool
		want     map[string]bool
	}{
		{"a Pod: every container, as before", resourcePods, corev1.PodRunning, false, map[string]bool{"setup": true, "app": true, "debug": true}},
		{"a Pod that has completed", resourcePods, corev1.PodSucceeded, false, map[string]bool{"setup": true, "app": true, "debug": true}},
		{"a Deployment: the regular containers", resourceDeployments, corev1.PodRunning, false, map[string]bool{"setup": false, "app": true, "debug": false}},
		{"a StatefulSet", resourceStatefulSets, corev1.PodPending, false, map[string]bool{"setup": false, "app": true, "debug": false}},
		{"a DaemonSet", resourceDaemonSets, corev1.PodRunning, false, map[string]bool{"setup": false, "app": true, "debug": false}},
		{"a ReplicaSet", resourceReplicaSets, corev1.PodRunning, false, map[string]bool{"setup": false, "app": true, "debug": false}},
		{"a Deployment's pod that succeeded is listed, not defaulted", resourceDeployments, corev1.PodSucceeded, false, map[string]bool{"setup": false, "app": false, "debug": false}},
		{"a Deployment's pod that failed, an evicted one say, is listed, not defaulted", resourceReplicaSets, corev1.PodFailed, false, map[string]bool{"setup": false, "app": false, "debug": false}},
		{"a Deployment's pod that is being deleted stays in the rule, whatever its phase: its last lines are the ones that say why", resourceDeployments, corev1.PodRunning, true, map[string]bool{"setup": false, "app": true, "debug": false}},
		{"since about 1.27 the kubelet moves a pod that is deleted to a terminal phase before it removes it", resourceDeployments, corev1.PodSucceeded, true, map[string]bool{"setup": false, "app": true, "debug": false}},
		{"a failed one too", resourceStatefulSets, corev1.PodFailed, true, map[string]bool{"setup": false, "app": true, "debug": false}},
		{"a Job's completed pod is in the default selection like any other", resourceJobs, corev1.PodSucceeded, false, map[string]bool{"setup": false, "app": true, "debug": false}},
		{"a Job's failed pod too", resourceJobs, corev1.PodFailed, false, map[string]bool{"setup": false, "app": true, "debug": false}},
		{"a Job's running pod", resourceJobs, corev1.PodRunning, false, map[string]bool{"setup": false, "app": true, "debug": false}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := map[string]bool{}
			mods := []func(*corev1.Pod){all, inPhase(tc.phase)}
			if tc.deleting {
				mods = append(mods, deleting)
			}
			for _, source := range sourcesOf(containerSources(tc.resource, testPod("p", mods...))) {
				got[source.Labels["container"]] = source.Default
			}
			assert.Equal(t, tc.want, got)
		})
	}
}

func TestTheRankOfAPodSaysWhichOfItsSourcesStreamFirst(t *testing.T) {
	later := t0.Add(2 * time.Hour)
	readyWithNoTime := func(pod *corev1.Pod) { pod.Status.Conditions[0].LastTransitionTime = metav1.Time{} }
	for _, tc := range []struct {
		name string
		pod  *corev1.Pod
		want []int64 // [phase class, ready since, -most restarts, created]
	}{
		{"running and ready", testPod("p"), []int64{0, t0.Add(time.Minute).Unix(), 0, t0.Unix()}},
		{"ready later", testPod("p", readySince(later)), []int64{0, later.Unix(), 0, t0.Unix()}},
		{"ready, and no one says since when: after the pods that say", testPod("p", readyWithNoTime), []int64{0, math.MaxInt64, 0, t0.Unix()}},
		{"the most restarts of any of its containers", testPod("p", withContainers([]string{"setup"}, []string{"app", "side"}, nil), restartCount("app", 2), restartCount("side", 5)),
			[]int64{0, t0.Add(time.Minute).Unix(), -5, t0.Unix()}},
		{"an init container's restarts count too", testPod("p", withContainers([]string{"setup"}, []string{"app"}, nil), func(pod *corev1.Pod) { pod.Status.InitContainerStatuses[0].RestartCount = 7 }),
			[]int64{0, t0.Add(time.Minute).Unix(), -7, t0.Unix()}},
		{"created later", testPod("p", createdAt(later)), []int64{0, t0.Add(time.Minute).Unix(), 0, later.Unix()}},
		{"running, not ready", testPod("p", notReady), []int64{1, 0, 0, t0.Unix()}},
		{"a phase that says it does not know", testPod("p", inPhase(corev1.PodUnknown)), []int64{2, 0, 0, t0.Unix()}},
		{"pending", testPod("p", pending), []int64{3, 0, 0, t0.Unix()}},
		{"a phase that is not set yet is pending", testPod("p", inPhase("")), []int64{3, 0, 0, t0.Unix()}},
		{"succeeded", testPod("p", inPhase(corev1.PodSucceeded)), []int64{4, 0, 0, t0.Unix()}},
		{"failed", testPod("p", inPhase(corev1.PodFailed)), []int64{4, 0, 0, t0.Unix()}},
		{"running and ready, but being deleted", testPod("p", deleting), []int64{5, 0, 0, t0.Unix()}},
		{"a pending pod that is being deleted", testPod("p", pending, deleting), []int64{5, 0, 0, t0.Unix()}},
		{"a pod that ended and is being deleted", testPod("p", inPhase(corev1.PodFailed), deleting), []int64{5, 0, 0, t0.Unix()}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := containerSources(resourceDeployments, tc.pod)
			require.NotEmpty(t, got)
			for _, source := range got {
				assert.Equal(t, tc.want, source.Rank, "%s: all containers of a pod rank alike, so a pod's containers stream together", source.ID)
			}
		})
	}
}

func TestPodsRankInTheOrderKubectlPicksThemForTheirLogs(t *testing.T) {
	// What kubectl does when it picks the pod that "kubectl logs deployment/x" reads, as far as the plugin
	// has the facts: running before unknown before pending, ready before not ready, the pod that has been
	// ready longest first, then the pod with the more restarts, then the older. A pod that ended or is being
	// deleted comes last: nothing writes in it any more.
	inOrder := []*corev1.Pod{
		testPod("ready-longest-and-restarted", readySince(t0.Add(time.Minute)), restartCount("app", 3)),
		testPod("ready-longest-and-older", readySince(t0.Add(time.Minute)), createdAt(t0.Add(-time.Hour))),
		testPod("ready-longest", readySince(t0.Add(time.Minute))),
		testPod("ready-later", readySince(t0.Add(time.Hour))),
		testPod("ready-and-no-one-says-since-when", func(pod *corev1.Pod) { pod.Status.Conditions[0].LastTransitionTime = metav1.Time{} }),
		testPod("running", notReady),
		testPod("unknown", inPhase(corev1.PodUnknown)),
		testPod("pending", pending),
		testPod("succeeded", inPhase(corev1.PodSucceeded)),
		testPod("deleting", deleting),
	}
	byRank := slices.Clone(inOrder)
	slices.Reverse(byRank)
	rank := func(pod *corev1.Pod) []int64 { return containerSources(resourceDeployments, pod)[0].Rank }
	slices.SortStableFunc(byRank, func(a, b *corev1.Pod) int { return slices.Compare(rank(a), rank(b)) })

	var want, got []string
	for i := range inOrder {
		want, got = append(want, inOrder[i].Name), append(got, byRank[i].Name)
	}
	assert.Equal(t, want, got, "lower streams first: the SDK compares the ranks as they are")
}

// describedContainer is the source of one container of a pod, or fails the test when the pod has no source for it.
func describedContainer(t *testing.T, pod *corev1.Pod, container string) podSource {
	t.Helper()
	for _, source := range containerSources(resourceDeployments, pod) {
		if source.Labels["container"] == container {
			return source
		}
	}
	require.FailNow(t, "the pod has no source for the container", container)
	return podSource{}
}

func TestTheRestartOfAContainerIsTheReasonItsPreviousInstanceEnded(t *testing.T) {
	for _, tc := range []struct {
		name      string
		pod       *corev1.Pod
		container string
		want      string
	}{
		{"a container that never restarted says nothing", testPod("p"), "app", ""},
		{"the reason and the exit code", testPod("p", restarted("app", 2, "OOMKilled", 137)), "app", "OOMKilled (exit code 137)"},
		{"an error", testPod("p", restarted("app", 3, "Error", 1)), "app", "Error (exit code 1)"},
		{"an exit code with no reason", testPod("p", restarted("app", 2, "", 2)), "app", "exit code 2"},
		{"a container that is not the one that restarted", testPod("p", withContainers(nil, []string{"app", "side"}, nil), restarted("side", 2, "Error", 1)), "app", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			assert.Equal(t, tc.want, describedContainer(t, tc.pod, tc.container).restart)
		})
	}

	// The instance of a restarted container is the ID of its new container.
	pod := testPod("p", restarted("app", 2, "OOMKilled", 137))
	assert.Equal(t, containerID("p", "app", 2), describedContainer(t, pod, "app").Instance)
}

func TestTheReasonOfARestartIsShortPlainText(t *testing.T) {
	// The reason is the kubelet's word and travels to the viewer: a control character or a long
	// text is not passed on.
	pod := testPod("p", restarted("app", 2, "Out\nOf\x1bMemory", 137))
	assert.Equal(t, "OutOfMemory (exit code 137)", describedContainer(t, pod, "app").restart)

	long := testPod("p", restarted("app", 2, strings.Repeat("x", 300), 1))
	assert.LessOrEqual(t, len(describedContainer(t, long, "app").restart), 80)
}
