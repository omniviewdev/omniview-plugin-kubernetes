package exec

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	k8stypes "k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
	clienttesting "k8s.io/client-go/testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/omniviewdev/plugin-sdk/pkg/v1/exec"
)

const nsenterNoBash = "nsenter: can't execute '/bin/bash': No such file or directory\n"

func status(code int32, reason metav1.StatusReason, message string) error {
	return &apierrors.StatusError{ErrStatus: metav1.Status{Status: metav1.StatusFailure, Code: code, Reason: reason, Message: message}}
}

func ended(code int32, message string) corev1.ContainerStatus {
	return corev1.ContainerStatus{State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{ExitCode: code, Message: message}}}
}

func waiting(reason string) corev1.ContainerStatus {
	return corev1.ContainerStatus{State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: reason}}}
}

// told runs a start with a terminal that is a pipe, and returns the lines the terminal was shown and what the start returned.
func told(t *testing.T, native *clients.ClientSet, closed bool) (lines []string, result error) {
	t.Helper()
	return toldOn(t, t.Context(), native, closed)
}

func toldOn(t *testing.T, ctx context.Context, native *clients.ClientSet, closed bool) (lines []string, result error) {
	t.Helper()
	r, w, err := os.Pipe()
	require.NoError(t, err)
	if closed {
		require.NoError(t, w.Close())
	}
	pc := &types.PluginContext{Context: ctx, PluginConfig: nodeShellProvider(t, nil)}
	result = runNodeShell(ctx, pc, native, "worker-1", w, attachedTab(), func() {})
	_ = w.Close()
	shown, err := io.ReadAll(r)
	require.NoError(t, err)
	if len(shown) > 0 {
		lines = strings.Split(strings.TrimSuffix(string(shown), "\r\n"), "\r\n")
	}
	return lines, result
}

// The server's words say whether a 403 is RBAC or admission, and remoteerr.Sanitize drops them: the label is read before.
func TestCreateLabelReadsWhatTheServerSaid(t *testing.T) {
	rbac := `pods is forbidden: User "system:serviceaccount:default:x" cannot create resource "pods" in API group "" in the namespace "kube-system"`
	psa := `pods "p" is forbidden: violates PodSecurity "baseline:latest": host namespaces (hostNetwork=true, hostPID=true), privileged (container "debug" must not set securityContext.privileged=true)`
	for _, tc := range []struct {
		err  error
		want string
	}{
		{status(403, metav1.StatusReasonForbidden, rbac), "Not allowed · pods in kube-system"},
		{status(403, metav1.StatusReasonForbidden, psa), "Blocked by policy · kube-system"},
		{status(403, metav1.StatusReasonForbidden, `admission webhook "w" denied the request: no`), "Blocked by policy · kube-system"},
		{status(403, metav1.StatusReasonForbidden, `pods "p" is forbidden: exceeded quota: q`), "Blocked by policy · kube-system"},
		{status(404, metav1.StatusReasonNotFound, `namespaces "kube-system" not found`), "No namespace · kube-system"},
		{status(500, metav1.StatusReasonInternalError, "boom"), "Did not start · busybox:1.37.0"},
		{errors.New("dial tcp 10.0.0.1:443: connection refused"), "Did not start · busybox:1.37.0"},
	} {
		assert.Equal(t, tc.want, createLabel(tc.err, "kube-system", "busybox:1.37.0"), tc.err)
	}
}

func TestPodStartReadsTheStatusOfThePod(t *testing.T) {
	running := corev1.ContainerStatus{ContainerID: "containerd://c", State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{}}}
	for name, tc := range map[string]struct {
		phase    corev1.PodPhase
		statuses []corev1.ContainerStatus
		label    string
	}{
		"creating":           {corev1.PodPending, []corev1.ContainerStatus{waiting("ContainerCreating")}, ""},
		"not yet reported":   {corev1.PodPending, nil, ""},
		"pull fails":         {corev1.PodPending, []corev1.ContainerStatus{waiting("ErrImagePull")}, "Image not pulled · img"},
		"pull backs off":     {corev1.PodPending, []corev1.ContainerStatus{waiting("ImagePullBackOff")}, "Image not pulled · img"},
		"invalid image":      {corev1.PodPending, []corev1.ContainerStatus{waiting("InvalidImageName")}, "Image not pulled · img"},
		"no bash":            {corev1.PodFailed, []corev1.ContainerStatus{ended(127, nsenterNoBash)}, "No /bin/bash on node"},
		"127 of another way": {corev1.PodFailed, []corev1.ContainerStatus{ended(127, `exec: "nsenter": executable file not found in $PATH`)}, "Did not start · img"},
		"start error":        {corev1.PodFailed, []corev1.ContainerStatus{ended(128, "failed to create containerd task")}, "Did not start · img"},
		"exited":             {corev1.PodSucceeded, []corev1.ContainerStatus{ended(0, "")}, "Did not start · img"},
		"ended before phase": {corev1.PodRunning, []corev1.ContainerStatus{ended(1, "")}, "Did not start · img"},
		"evicted":            {corev1.PodFailed, nil, "Did not start · img"},
		"running":            {corev1.PodRunning, []corev1.ContainerStatus{running}, ""},
	} {
		label, up := podStart(&corev1.Pod{Status: corev1.PodStatus{Phase: tc.phase, ContainerStatuses: tc.statuses}}, "img")
		assert.Equal(t, tc.label, label, name)
		assert.Equal(t, name == "running", up != nil, name)
	}
}

// A start that cannot run is one label after the line that names the Pod, and the Pod is gone: not an error for the host to show as "could not start",
// and not a wait of 60 s.
func TestAStartThatCannotRunIsToldAtOnce(t *testing.T) {
	ready := workerNode(corev1.ConditionTrue)
	for name, tc := range map[string]struct {
		node   *corev1.Node
		status corev1.PodStatus
		want   string
		made   []string
	}{
		"no such node":        {nil, corev1.PodStatus{}, "No such node · worker-1", nil},
		"node not ready":      {workerNode(corev1.ConditionUnknown), corev1.PodStatus{}, "Node not ready · worker-1", nil},
		"node never reported": {&corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "worker-1"}}, corev1.PodStatus{}, "Node not ready · worker-1", nil},
		"image":               {ready, corev1.PodStatus{ContainerStatuses: []corev1.ContainerStatus{waiting("ErrImagePull")}}, "Image not pulled · busybox:1.37.0", []string{"create kube-system", "delete kube-system"}},
		"no bash":             {ready, corev1.PodStatus{Phase: corev1.PodFailed, ContainerStatuses: []corev1.ContainerStatus{ended(127, nsenterNoBash)}}, "No /bin/bash on node", []string{"create kube-system", "delete kube-system"}},
	} {
		t.Run(name, func(t *testing.T) {
			kube := fake.NewSimpleClientset()
			if tc.node != nil {
				require.NoError(t, kube.Tracker().Add(tc.node))
			}
			var live bool
			reads := 0
			kube.PrependReactor("get", "pods", func(action clienttesting.Action) (bool, runtime.Object, error) {
				if reads++; reads == 1 { // a read that fails does not end the wait
					return true, nil, apierrors.NewInternalError(errors.New("a read that fails once"))
				}
				name := action.(clienttesting.GetAction).GetName()
				_, live = liveShells.Load(name)
				return true, &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: name}, Status: tc.status}, nil
			})
			began := time.Now()
			lines, err := told(t, &clients.ClientSet{KubeClient: kube}, false)
			require.NoError(t, err)
			require.Len(t, lines, 2)
			assert.Regexp(t, "^omniview-node-shell-[0-9a-f]{8} · kube-system · busybox:1.37.0$", lines[0])
			assert.Equal(t, tc.want, lines[1])
			assert.Equal(t, tc.made, changes(kube))
			assert.Equal(t, tc.made != nil, live, "the Pod is the process's own while it is waited for")
			liveShells.Range(func(name, _ any) bool { t.Errorf("%v is live after its shell has ended", name); return true })
			assert.Less(t, time.Since(began), 5*time.Second)
		})
	}
}

func TestAPodThatNeverRunsTimesOut(t *testing.T) {
	was := debugPodTimeout
	debugPodTimeout = time.Second
	t.Cleanup(func() { debugPodTimeout = was })
	kube := fake.NewSimpleClientset(workerNode(corev1.ConditionTrue))
	lines, err := told(t, &clients.ClientSet{KubeClient: kube}, false)
	require.NoError(t, err)
	assert.Equal(t, "Timed out", lines[len(lines)-1])
	assert.Equal(t, []string{"create kube-system", "delete kube-system"}, changes(kube))
}

// Nobody may need to read Nodes to open a shell: only a Node that is gone or down refuses it.
func TestANodeThatCannotBeReadIsNotARefusal(t *testing.T) {
	kube := fake.NewSimpleClientset()
	kube.PrependReactor("get", "nodes", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(corev1.Resource("nodes"), "worker-1", errors.New("no"))
	})
	require.Error(t, startNeverRunning(t, kube, kube, nodeShellProvider(t, nil)))
	assert.Equal(t, []string{"create kube-system", "delete kube-system"}, changes(kube))
}

// The host attaches before the tab's first resize: nothing is done before it, though the handler has returned; a caller that sends no size is not waited for long,
// and a tab that closes while the start waits ends it with nothing done.
func TestAStartWaitsForTheHostToAttach(t *testing.T) {
	was := attachGrace
	t.Cleanup(func() { attachGrace = was })
	for _, mode := range []string{"sends a size", "sends none", "is closed"} {
		kube := fake.NewSimpleClientset(workerNode(corev1.ConditionTrue))
		tab, started, done := make(chan exec.SessionResizeInput), make(chan int), make(chan struct{})
		ctx, cancel := context.WithCancel(t.Context())
		attachGrace = time.Hour
		if mode == "sends none" {
			attachGrace = 100 * time.Millisecond
		}
		pc := &types.PluginContext{Context: ctx, PluginConfig: nodeShellProvider(t, nil)}
		go func() {
			defer close(done)
			_ = runNodeShell(ctx, pc, &clients.ClientSet{KubeClient: kube}, "worker-1", nil, tab, func() { started <- len(kube.Actions()) })
		}()
		select {
		case actions := <-started:
			require.Zero(t, actions, "the handler returns before anything is done")
		case <-time.After(2 * time.Second):
			t.Fatal("the handler did not return")
		}
		switch mode {
		case "sends a size":
			require.Never(t, func() bool { return len(kube.Actions()) > 0 }, 200*time.Millisecond, 10*time.Millisecond, "work began before the host attached")
			tab <- exec.SessionResizeInput{Rows: 24, Cols: 80}
		case "is closed":
			cancel()
			select {
			case <-done:
			case <-time.After(2 * time.Second):
				t.Fatal("a start that was closed went on")
			}
			assert.Empty(t, kube.Actions())
			continue
		}
		require.Eventually(t, func() bool { return len(kube.Actions()) > 0 }, 2*time.Second, 10*time.Millisecond, mode)
		cancel()
		<-done
	}
}

// The exec is by name, so it is made only into the Pod this shell created: a Pod of that name with another UID is refused before any exec reaches the server.
func TestTheExecIsMadeOnlyIntoThePodThatWasCreated(t *testing.T) {
	for name, tc := range map[string]struct {
		uid   string
		execs bool
	}{"the Pod created": {"created", true}, "a Pod that took its name": {"replaced", false}} {
		t.Run(name, func(t *testing.T) {
			var execs atomic.Int32
			srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				answer := func(object any) { _ = json.NewEncoder(w).Encode(object) }
				switch path := r.URL.Path; {
				case strings.HasSuffix(path, "/exec"):
					execs.Add(1)
					http.Error(w, "refused", http.StatusForbidden)
				case strings.HasSuffix(path, "/nodes/worker-1"):
					answer(workerNode(corev1.ConditionTrue))
				case r.Method == http.MethodPost: // the create: the server gives the Pod its UID
					var pod corev1.Pod
					_ = json.NewDecoder(r.Body).Decode(&pod)
					pod.UID = "created"
					answer(&pod)
				case r.Method == http.MethodGet && strings.HasSuffix(path, "/pods"):
					answer(&corev1.PodList{})
				case r.Method == http.MethodGet:
					answer(&corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: path[strings.LastIndex(path, "/")+1:], Namespace: debugPodNamespace, UID: k8stypes.UID(tc.uid)},
						Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "debug"}}}, Status: corev1.PodStatus{Phase: corev1.PodRunning,
							ContainerStatuses: []corev1.ContainerStatus{{Name: "debug", ContainerID: "containerd://c", State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{}}}}}})
				default:
					answer(&metav1.Status{Status: metav1.StatusSuccess})
				}
			}))
			t.Cleanup(srv.Close)
			config := &rest.Config{Host: srv.URL, QPS: -1, TLSClientConfig: rest.TLSClientConfig{Insecure: true}}
			kube, err := kubernetes.NewForConfig(config)
			require.NoError(t, err)

			lines, err := told(t, &clients.ClientSet{Clientset: kube, KubeClient: kube, StreamingClientset: kube, RESTConfig: config}, false)

			require.NoError(t, err)
			assert.Equal(t, "Did not start · busybox:1.37.0", lines[len(lines)-1], "the exec is refused by the server, or never made")
			assert.Equal(t, tc.execs, execs.Load() > 0)
		})
	}
}

// Past the deadline and a margin a Pod goes whatever its phase, since the kubelet of a dead node never ends it. A younger one never goes by its age, whichever
// window or app runs it, and neither does one this process runs.
func TestTheSweepTakesAPodThatOutlivedItsDeadlineWhateverItsPhase(t *testing.T) {
	aged := func(name string, phase corev1.PodPhase, age time.Duration, labels map[string]string) *corev1.Pod {
		pod := shellPod(debugPodPrefix+name, "shells", phase, labels)
		pod.CreationTimestamp = metav1.NewTime(time.Now().Add(-age))
		return pod
	}
	liveShells.Store(debugPodPrefix+"ours", struct{}{})
	t.Cleanup(func() { liveShells.Delete(debugPodPrefix + "ours") })
	kube := fake.NewSimpleClientset(
		aged("running", corev1.PodRunning, 5*time.Hour, shellLabels), aged("unknown", corev1.PodUnknown, 5*time.Hour, shellLabels), aged("pending", corev1.PodPending, 5*time.Hour, shellLabels),
		aged("ours", corev1.PodRunning, 5*time.Hour, shellLabels), aged("another-window", corev1.PodRunning, time.Hour, shellLabels),
		aged("inside-the-margin", corev1.PodRunning, 4*time.Hour+5*time.Minute, shellLabels), aged("unlabelled", corev1.PodRunning, 9*time.Hour, nil))
	require.NoError(t, sweepEnded(t.Context(), kube.CoreV1().Pods("shells"), debugPodStale))
	var kept []string
	for _, name := range podNames(t, kube) {
		kept = append(kept, strings.TrimPrefix(name, debugPodPrefix))
	}
	assert.ElementsMatch(t, []string{"ours", "another-window", "inside-the-margin", "unlabelled"}, kept)
}

// A Pod that could not be deleted is told in the terminal while it is open, and by the end of the session when it is closed. One that is already gone is not left.
func TestAFailedCleanupIsTold(t *testing.T) {
	forbidden, gone := apierrors.NewForbidden(corev1.Resource("pods"), "p", errors.New("secret server words")), apierrors.NewNotFound(corev1.Resource("pods"), "p")
	for _, tc := range []struct {
		closed bool
		err    error
	}{{false, forbidden}, {true, forbidden}, {false, gone}, {true, gone}} {
		kube := fake.NewSimpleClientset(workerNode(corev1.ConditionTrue))
		kube.PrependReactor("get", "pods", func(action clienttesting.Action) (bool, runtime.Object, error) {
			return true, &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: action.(clienttesting.GetAction).GetName()}, Status: corev1.PodStatus{Phase: corev1.PodFailed, ContainerStatuses: []corev1.ContainerStatus{ended(127, nsenterNoBash)}}}, nil
		})
		kube.PrependReactor("delete", "pods", func(clienttesting.Action) (bool, runtime.Object, error) { return true, nil, tc.err })
		lines, err := told(t, &clients.ClientSet{KubeClient: kube}, tc.closed)
		const left = `^Pod left running · omniview-node-shell-[0-9a-f]{8} · kube-system$`
		switch {
		case tc.err == gone:
			require.NoError(t, err)
			assert.LessOrEqual(t, len(lines), 2)
		case tc.closed:
			var end *exec.ExecError
			require.ErrorAs(t, err, &end)
			assert.Regexp(t, left, end.Error())
			assert.Equal(t, "Pod left running", end.Title)
		default:
			require.NoError(t, err)
			require.Len(t, lines, 3)
			assert.Equal(t, "No /bin/bash on node", lines[1])
			assert.Regexp(t, left, lines[2])
			assert.NotContains(t, strings.Join(lines, "\n"), "secret server words")
		}
	}
}
