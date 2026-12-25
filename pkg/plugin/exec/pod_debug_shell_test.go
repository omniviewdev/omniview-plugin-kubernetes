package exec

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/debugwait"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
)

func debuggedPod(state corev1.ContainerState) *corev1.Pod {
	pod := shellTargetFixture()
	pod.Spec.EphemeralContainers = []corev1.EphemeralContainer{{EphemeralContainerCommon: corev1.EphemeralContainerCommon{Name: "debugger-1a2b", Image: "busybox:nope"}, TargetContainerName: "app"}}
	pod.Status.EphemeralContainerStatuses = []corev1.ContainerStatus{{Name: "debugger-1a2b", ContainerID: "runtime://debugger", State: state}}
	return pod
}

var running = corev1.ContainerState{Running: &corev1.ContainerStateRunning{}}

func TestPodShellOpensInARunningDebugContainer(t *testing.T) {
	err := verifyPodShellTarget(t.Context(), fake.NewSimpleClientset(debuggedPod(running)), "debug-test", "app", "original-uid", "debugger-1a2b", "runtime://debugger", "0")
	require.NoError(t, err)
	waiting := corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "ContainerCreating"}}
	err = verifyPodShellTarget(t.Context(), fake.NewSimpleClientset(debuggedPod(waiting)), "debug-test", "app", "original-uid", "debugger-1a2b", "runtime://debugger", "0")
	require.Equal(t, "RESET_REQUIRED", resourcev2.ErrorCode(err))
}

func TestWaitForDebugShellAnswersTheRunningIncarnation(t *testing.T) {
	// The container is not in the Pod yet: the page adds it after it opened the terminal.
	client := fake.NewSimpleClientset(shellTargetFixture())
	done := make(chan error, 1)
	var id string
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	go func() {
		status, err := waitForDebugShell(ctx, client, "debug-test", "app", "original-uid", "debugger-1a2b", nil, nil)
		id = status.ContainerID
		done <- err
	}()
	_, err := client.CoreV1().Pods("debug-test").Update(ctx, debuggedPod(running), metav1.UpdateOptions{})
	require.NoError(t, err)
	require.NoError(t, <-done)
	assert.Equal(t, "runtime://debugger", id)
}

func TestWaitForDebugShellSaysInPlainWordsWhyNoShellCanOpen(t *testing.T) {
	for _, test := range []struct {
		name  string
		pod   func() *corev1.Pod
		words string
	}{
		{"image pull", func() *corev1.Pod {
			return debuggedPod(corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "ErrImagePull", Message: "remote text"}})
		}, `The image "busybox:nope" could not be pulled`},
		{"ended at once", func() *corev1.Pod {
			return debuggedPod(corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{Reason: "StartError", ExitCode: 128, Message: "remote text"}})
		}, "The image may have no sh"},
		{"cannot start", func() *corev1.Pod {
			return debuggedPod(corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "RunContainerError"}})
		}, "could not start (RunContainerError)"},
		{"replaced", func() *corev1.Pod { pod := debuggedPod(running); pod.UID = "another"; return pod }, "The Pod was replaced"},
		{"ending", func() *corev1.Pod { pod := debuggedPod(running); pod.Status.Phase = corev1.PodSucceeded; return pod }, "The Pod is ending"},
	} {
		t.Run(test.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			_, err := waitForDebugShell(ctx, fake.NewSimpleClientset(test.pod()), "debug-test", "app", "original-uid", "debugger-1a2b", nil, nil)
			require.ErrorContains(t, err, test.words)
			assert.NotContains(t, err.Error(), "remote text")
		})
	}
}

// A terminal is opened before the debug container is added, in the person's own press. It is established at once, says that it waits, and ends with the words of a refused addition, which is no failure.
func TestDebugShellIsEstablishedBeforeTheContainerAndEndsWithARefusal(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if err := json.NewEncoder(w).Encode(shellTargetFixture()); err != nil {
			t.Errorf("write Pod: %v", err)
		}
	}))
	t.Cleanup(srv.Close)
	cfg := &rest.Config{Host: srv.URL}
	client, err := kubernetes.NewForConfig(cfg)
	require.NoError(t, err)
	borrow := func(ctx context.Context, _ resourcev2.AccessRoute, use func(context.Context, *clients.ClientSet) error) error {
		return use(ctx, &clients.ClientSet{Clientset: client, StreamingClientset: client, RESTConfig: cfg})
	}
	read, write, err := os.Pipe()
	require.NoError(t, err)
	t.Cleanup(func() { _ = read.Close(); _ = write.Close() })
	options := podShellOptionsFixture()
	options.Params = map[string]string{"container": "debugger-1a2b", "containerID": "pending", "containerRestart": "0"}
	stop := make(chan error, 1)
	require.NoError(t, podExecHandler(borrow).TTYHandler(testPluginContext(), options, write, stop, nil))

	require.NoError(t, read.SetReadDeadline(time.Now().Add(5*time.Second)))
	lines := bufio.NewReader(read)
	line, err := lines.ReadString('\n')
	require.NoError(t, err)
	assert.Contains(t, line, "Waiting for the debug container debugger-1a2b")
	debugwait.Refused(debugwait.Key{Connection: "test", Namespace: "debug-test", Pod: "app", Container: "debugger-1a2b"}, "You may not add a debug container to this Pod.")
	select {
	case end := <-stop:
		require.NoError(t, end)
	case <-time.After(5 * time.Second):
		t.Fatal("the session did not end")
	}
	line, err = lines.ReadString('\n')
	require.NoError(t, err)
	assert.Equal(t, "You may not add a debug container to this Pod.\r\n", line)
}

// A refusal the plugin never hears of (the host's) leaves a Pod with no such container. The wait for it ends after the
// longest the host lets the question and the action take; a container that is in the Pod is waited for with no bound.
func TestTheWaitForADebugContainerThatWasNeverAddedEnds(t *testing.T) {
	assert.Equal(t, 2*time.Minute+5*time.Second+30*time.Second, debugAddLimit)
	old := debugAddLimit
	debugAddLimit = 10 * time.Millisecond
	t.Cleanup(func() { debugAddLimit = old })
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	_, err := waitForDebugShell(ctx, fake.NewSimpleClientset(shellTargetFixture()), "debug-test", "app", "original-uid", "debugger-1a2b", nil, nil)
	require.EqualError(t, err, "No debug container was added, so no shell was opened.")

	waiting := debuggedPod(corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "ContainerCreating"}})
	short, stop := context.WithTimeout(t.Context(), 700*time.Millisecond)
	defer stop()
	_, err = waitForDebugShell(short, fake.NewSimpleClientset(waiting), "debug-test", "app", "original-uid", "debugger-1a2b", nil, nil)
	require.ErrorIs(t, err, context.DeadlineExceeded)
}

func TestTheWaitForADebugContainerNamesItsImageOnce(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 1200*time.Millisecond)
	defer cancel()
	var said []string
	waiting := debuggedPod(corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "ContainerCreating"}})
	_, err := waitForDebugShell(ctx, fake.NewSimpleClientset(waiting), "debug-test", "app", "original-uid", "debugger-1a2b", nil, func(image string) { said = append(said, image) })
	require.ErrorIs(t, err, context.DeadlineExceeded)
	assert.Equal(t, []string{"busybox:nope"}, said)
}
