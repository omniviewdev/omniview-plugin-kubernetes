package logs

import (
	"io"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	corev1 "k8s.io/api/core/v1"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	logsv2 "github.com/omniviewdev/plugin-sdk/pkg/v2/logs"
	"github.com/omniviewdev/plugin-sdk/pkg/v2/logs/logtest"
)

// The follow stream of a container ends cleanly when the container exits, and the kubelet says so within a
// second. Whether that is the end of the source or only of this container is the plugin's to say, from the
// pod as its own catalog last saw it: a container that the kubelet starts again, or that still runs and
// whose stream was cut, is not the end of its source. The SDK keeps the slot of a source whose stream
// fails with a transient class, and frees it when the stream ends.

func TestAContainerThatRestartsAtTheLimitKeepsItsSlotAndTheWaitingPodIsNotPromoted(t *testing.T) {
	// With a limit of one, web-1 streams. web-2 is not ready, so it ranks below web-1 and waits.
	r := newWorkloadRig(t, webPod("web-1"), webPod("web-2", notReady))
	c := r.kubelet.container("ns", "web-1", "app")
	r.kubelet.writeNumbered(c, "first", 1, 2)
	r.kubelet.writeNumbered(r.kubelet.container("ns", "web-2", "app"), "other", 1, 1)
	id, waiting := idOf("web-1", "app"), idOf("web-2", "app")

	r.start(resourceDeployments, "web", logtest.WithLimit(1))
	pods := r.api.watcher("pods")
	require.Len(t, r.deliver(id, 2), 2)
	require.Equal(t, logsv2.StateWaiting, r.h.State(waiting))

	// The container dies. The kubelet ends the stream, and the pod says the container is in a back-off:
	// its new container comes much later.
	dead := c.current
	pods.Modify(webPod("web-1", crashLooping("app", "OOMKilled", 137), scheduled("node-2")))
	r.shows(id, "node-2")
	dead.exit()

	state := r.settles(id, logsv2.StateReconnecting, logsv2.StateEnded)
	require.Equal(t, "reconnecting", logtest.StateName(state), "the source keeps its slot: it is not the end of the source")
	assert.Equal(t, logsv2.StateWaiting, r.h.State(waiting), "and the waiting pod is not promoted into it")

	// The back-off goes on: the source keeps trying and keeps its slot. The watch may be late, so a try asks the Pod who has the name, once: the tries that
	// follow bring nothing new and are not made until the back-off of that is over. Only the reads of the Pod are counted: a watch of the catalog may still be
	// on its way here.
	podReads := func() int {
		return len(slices.DeleteFunc(r.api.calls(), func(call string) bool { return call != "get pods" }))
	}
	for range 8 {
		r.h.Advance(30 * time.Second)
		r.h.WaitState(id, logsv2.StateReconnecting)
	}
	r.advances("a try to ask the Pod", func() bool { return podReads() > 0 })
	assert.Equal(t, 1, podReads())
	assert.Equal(t, logsv2.StateWaiting, r.h.State(waiting))

	// The kubelet starts the new container: a new log and a new ID, and the status says why the old one ended.
	r.kubelet.rotate(c)
	r.kubelet.writeNumbered(c, "second", 1, 2)
	pods.Modify(webPod("web-1", restarted("app", 2, "OOMKilled", 137), scheduled("node-3")))
	r.shows(id, "node-3")

	assert.Equal(t, []string{
		"first 000001", "first 000002", "restarted: OOMKilled (exit code 137)", "second 000001", "second 000002",
	}, r.deliver(id, 5), "the new container opens as a restart of the same source, with its marker")
	assert.Equal(t, logsv2.StateStreaming, r.h.State(id))
	assert.Equal(t, logsv2.StateWaiting, r.h.State(waiting), "the waiting pod never took the slot")
	assert.Empty(t, r.reads("web-2"), "and was never opened")
	// The pod is read by the streams, to know whose log the name stands for, and a bounded number of times.
	assert.LessOrEqual(t, podReads(), 6)
}

func TestAContainerOfACompletedJobPodEndsAndFreesItsSlot(t *testing.T) {
	// A Job's pods stay in the default selection when they complete. batch-b waits for the slot of batch-a.
	onFailure := withRestartPolicy(corev1.RestartPolicyOnFailure)
	r := newJobRig(t, jobPod("batch-a", onFailure), jobPod("batch-b", onFailure, notReady))
	c := r.kubelet.container("ns", "batch-a", "app")
	r.kubelet.writeNumbered(c, "work", 1, 2)
	r.kubelet.writeNumbered(r.kubelet.container("ns", "batch-b", "app"), "other", 1, 1)
	a, b := idOf("batch-a", "app"), idOf("batch-b", "app")

	r.start(resourceJobs, "batch", logtest.WithLimit(1))
	pods := r.api.watcher("pods")
	require.Len(t, r.deliver(a, 2), 2)
	require.Equal(t, logsv2.StateWaiting, r.h.State(b))

	// The container exits with 0, which is the end of it for a pod that restarts on failure only.
	done := c.current
	pods.Modify(jobPod("batch-a", onFailure, inPhase(corev1.PodSucceeded), exited("app", 0), scheduled("node-2")))
	r.shows(a, "node-2")
	done.exit()

	r.h.WaitState(a, logsv2.StateEnded)
	r.h.WaitState(b, logsv2.StateStreaming)
	assert.Equal(t, logsv2.StateEnded, r.h.State(a), "the source ended: nothing will give it another container")
	assert.Equal(t, []string{"work 000001", "work 000002"}, r.h.Texts(a))
	assert.NotEmpty(t, r.reads("batch-b"), "its slot went to the waiting pod")
}

func TestAStreamThatIsCutWhileItsContainerRunsIsResumedWithoutDuplicateLines(t *testing.T) {
	r := newWorkloadRig(t, webPod("web-1"))
	c := r.kubelet.container("ns", "web-1", "app")
	r.kubelet.writeNumbered(c, "line", 1, 3)
	id := idOf("web-1", "app")

	r.start(resourceDeployments, "web")
	r.api.watcher("pods")
	require.Len(t, r.deliver(id, 3), 3)

	// A proxy between the API server and the client cuts the stream. It ends cleanly while the container
	// runs on and writes more. The same stream of the source reads on: nothing is missing, so nothing is said.
	c.current.end()
	r.advances("the log to be read again", func() bool { return len(r.reads("web-1")) == 2 })
	r.kubelet.writeNumbered(c, "line", 4, 2)

	want := []string{"line 000001", "line 000002", "line 000003", "line 000004", "line 000005"}
	assert.Equal(t, want, r.deliver(id, len(want)))
	r.h.Advance(time.Minute)
	assert.Equal(t, want, r.h.Texts(id), "every line once, and in order")
	reads := r.reads("web-1")
	require.Len(t, reads, 2)
	assert.Equal(t, "2026-11-22T10:00:00Z", reads[1].Query.Get("sinceTime"), "the second stream goes on from the second the first stopped in")
	assert.Equal(t, "true", reads[1].Query.Get("follow"))
	assert.Equal(t, logsv2.StateStreaming, r.h.State(id))
}

func TestTheEndOfAFollowStreamIsTheEndOfTheSourceOnlyWhenItsContainerWillNotRun(t *testing.T) {
	inits := withContainers([]string{"setup"}, []string{"app"}, nil)
	debug := withContainers(nil, []string{"app"}, []string{"debug"})
	onFailure := withRestartPolicy(corev1.RestartPolicyOnFailure)
	never := withRestartPolicy(corev1.RestartPolicyNever)
	for _, tc := range []struct {
		name      string
		pod       *corev1.Pod // what the API server holds; nil: no pod
		container string
		goesOn    bool
	}{
		{"it still runs under its ID: the stream was cut", testPod("web-1"), "app", true},
		{"it still runs and its pod is being deleted: the stream was cut in its grace period", testPod("web-1", deleting), "app", true},
		{"it exited and the pod restarts its containers", testPod("web-1", exited("app", 137)), "app", true},
		{"it exited with 0 and the pod restarts its containers whatever they exit with", testPod("web-1", exited("app", 0)), "app", true},
		{"it waits to be started again in a back-off", testPod("web-1", crashLooping("app", "Error", 1)), "app", true},
		{"a new container has replaced it", testPod("web-1", restarted("app", 2, "Error", 1)), "app", true},
		{"a new container has replaced it and the log of the one before is gone: the gap is said", testPod("web-1", restarted("app", 2, "Error", 1)), "app", false},
		{"it failed and the pod restarts the containers that fail", testPod("web-1", onFailure, exited("app", 1)), "app", true},
		{"it succeeded and the pod restarts the containers that fail", testPod("web-1", onFailure, exited("app", 0)), "app", false},
		{"it failed and the pod never restarts its containers", testPod("web-1", never, exited("app", 1)), "app", false},
		{"it exited and its pod is being deleted", testPod("web-1", deleting, exited("app", 0)), "app", false},
		{"it exited and its pod has succeeded", testPod("web-1", inPhase(corev1.PodSucceeded), exited("app", 0)), "app", false},
		{"it exited and its pod has failed", testPod("web-1", inPhase(corev1.PodFailed), exited("app", 1)), "app", false},
		{"its own policy is never, in a pod that restarts", testPod("web-1", containerPolicy("app", corev1.ContainerRestartPolicyNever), exited("app", 1)), "app", false},
		{"its own policy is never but a rule restarts it on this code", testPod("web-1", containerPolicy("app", corev1.ContainerRestartPolicyNever), restartOnExit("app", 42), exited("app", 42)), "app", true},
		{"its own policy is never and the rule is for another code", testPod("web-1", containerPolicy("app", corev1.ContainerRestartPolicyNever), restartOnExit("app", 42), exited("app", 1)), "app", false},
		{"an init container that completed", testPod("web-1", inits, exited("setup", 0)), "setup", false},
		{"an init container that failed is run again", testPod("web-1", inits, exited("setup", 1)), "setup", true},
		{"an init container that failed in a pod that never restarts", testPod("web-1", inits, never, exited("setup", 1)), "setup", false},
		{"a native sidecar is started again whatever it exited with", testPod("web-1", inits, sidecar("setup"), exited("setup", 0)), "setup", true},
		{"an ephemeral container is never started again", testPod("web-1", debug, exited("debug", 1)), "debug", false},
		{"the pod is gone", nil, "app", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := newKindRig(t)
			c := r.kubelet.container("ns", "web-1", tc.container)
			r.kubelet.writeNumbered(c, "line", 1, 2)
			stream, err := r.open(r.request("web-1", tc.container))
			require.NoError(t, err)
			// The stream was opened while the container ran: what the API server says of the Pod is what became of it.
			if tc.pod != nil {
				r.kubelet.setPod(tc.pod)
			}
			followed := c.current
			// A container that has another under its name has a previous log, unless the case says it is gone.
			if tc.name == "a new container has replaced it" {
				r.kubelet.rotate(c)
			}
			followed.exit()

			body, err := io.ReadAll(stream)

			assert.Contains(t, string(body), "line 000002", "the lines of the stream are read in either case")
			if tc.goesOn {
				require.Error(t, err)
				assert.Equal(t, "UNAVAILABLE", resourcev2.ErrorCode(err), "transient: the source keeps its slot and tries again")
				var coded *resourcev2.ResourceOperationError
				require.ErrorAs(t, err, &coded)
				assert.Empty(t, coded.Message, "it carries its class and no text")
			} else {
				require.NoError(t, err, "the end of the stream is the end of the source")
				if strings.HasSuffix(tc.name, "the gap is said") {
					assert.Contains(t, string(body), lostText)
				}
			}
			assert.LessOrEqual(t, len(r.kubelet.Gets()), 8, "the pod is read a bounded number of times")
			require.NoError(t, stream.Close())
			assert.Zero(t, r.leases.held.Load())
		})
	}
}

func TestTheEndOfAStreamThatIsNotAFollowOfTheCurrentContainerIsNeverAskedAbout(t *testing.T) {
	for _, tc := range []struct {
		name   string
		mutate []func(*logsv2.OpenRequest)
	}{
		{"a finite read", []func(*logsv2.OpenRequest){finite}},
		{"the previous container", []func(*logsv2.OpenRequest){previous}},
		{"the previous container, finite", []func(*logsv2.OpenRequest){finite, previous}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := newKindRig(t)
			c := r.kubelet.container("ns", "web-1", "app")
			c.previous = newFakeLog()
			r.kubelet.writeNumbered(c, "now", 1, 2)
			c.previous.append(fakeLine{at: r.kubelet.stamp(), text: "before"})
			r.kubelet.setPod(testPod("web-1")) // a pod whose container runs: a follow of it would go on

			stream, err := r.open(r.request("web-1", "app", tc.mutate...))
			require.NoError(t, err)
			_, err = io.ReadAll(stream)

			require.NoError(t, err, "its end is the end of the log")
			assert.Empty(t, r.kubelet.Gets())
			require.NoError(t, stream.Close())
		})
	}
}
