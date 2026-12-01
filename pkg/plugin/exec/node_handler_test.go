package exec

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	clienttesting "k8s.io/client-go/testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/plugin/resource/resourcers"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/omniviewdev/plugin-sdk/pkg/v1/exec"
	"github.com/omniviewdev/plugin-sdk/pkg/v1/exec/exectest"
	"github.com/omniviewdev/plugin-sdk/settings"
)

func nodeShellProvider(t *testing.T, set map[string]any) settings.Provider {
	t.Helper()
	provider := settings.NewProvider(settings.ProviderOpts{PluginID: "kubernetes", PluginSettings: []settings.Category{{ID: "plugin", Settings: map[string]settings.Setting{
		nodeShellImageID: NodeShellImageSetting(), nodeShellNamespaceID: NodeShellNamespaceSetting()}}}})
	require.NoError(t, provider.SetSettings(set))
	return provider
}

func shellPod(name, namespace string, phase corev1.PodPhase, labelled bool) *corev1.Pod {
	pod := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: namespace}, Status: corev1.PodStatus{Phase: phase}}
	if labelled {
		pod.Labels = map[string]string{nodeShellLabel: "true"}
	}
	return pod
}

func podNames(t *testing.T, kube *fake.Clientset) (names []string) {
	list, err := kube.CoreV1().Pods(metav1.NamespaceAll).List(t.Context(), metav1.ListOptions{})
	require.NoError(t, err)
	for _, pod := range list.Items {
		names = append(names, pod.Name)
	}
	return names
}

// Only an ended shell is swept: one that is Pending or Running may be the shell of another window.
func TestSweepEndedDeletesOnlyEndedShellPodsOfItsNamespace(t *testing.T) {
	kube := fake.NewSimpleClientset(
		shellPod("succeeded", "shells", corev1.PodSucceeded, true), shellPod("failed", "shells", corev1.PodFailed, true),
		shellPod("running", "shells", corev1.PodRunning, true), shellPod("pending", "shells", corev1.PodPending, true),
		shellPod("unknown", "shells", corev1.PodUnknown, true), shellPod("not-a-shell", "shells", corev1.PodFailed, false),
		shellPod("elsewhere", "other", corev1.PodFailed, true))
	require.NoError(t, sweepEnded(t.Context(), kube.CoreV1().Pods("shells")))
	assert.ElementsMatch(t, []string{"running", "pending", "unknown", "not-a-shell", "elsewhere"}, podNames(t, kube))
}

// The Pod is what the API server receives: every field of the spec, in the configured namespace and with the configured
// image. A start sweeps the Pods that have ended, and a shell that does not start deletes its own.
func TestRunNodeShellCreatesTheHardenedPodAndDeletesItWhenTheStartFails(t *testing.T) {
	kube := fake.NewSimpleClientset(shellPod("ended", "omniview-shell", corev1.PodFailed, true), shellPod("running", "omniview-shell", corev1.PodRunning, true),
		shellPod("ended-elsewhere", "other", corev1.PodFailed, true))
	var sent *corev1.Pod
	kube.PrependReactor("create", "pods", func(action clienttesting.Action) (bool, runtime.Object, error) {
		pod := action.(clienttesting.CreateAction).GetObject().(*corev1.Pod)
		sent = pod.DeepCopy()
		pod.Name = pod.GenerateName + "x7k2q" // the API server generates the name
		return false, nil, nil
	})
	ctx, cancel := context.WithCancel(t.Context())
	kube.PrependReactor("get", "pods", func(clienttesting.Action) (bool, runtime.Object, error) {
		cancel() // the Pod never runs: the wait ends
		return false, nil, nil
	})
	pc := &types.PluginContext{Context: ctx, PluginConfig: nodeShellProvider(t, map[string]any{nodeShellImageID: "alpine:3.22", nodeShellNamespaceID: "omniview-shell"})}

	err := runNodeShell(ctx, pc, &clients.ClientSet{KubeClient: kube}, "worker-1", nil, nil, func() { t.Error("started") })

	require.Error(t, err)
	body, merr := json.Marshal(sent)
	require.NoError(t, merr)
	assert.JSONEq(t, `{"metadata": {"generateName": "omniview-node-shell-",
		"labels": {"app.kubernetes.io/managed-by": "omniview", "omniview/node-shell": "true"}},
		"spec": {"nodeName": "worker-1", "hostPID": true, "hostNetwork": true, "restartPolicy": "Never",
			"automountServiceAccountToken": false, "enableServiceLinks": false, "activeDeadlineSeconds": 14400,
			"terminationGracePeriodSeconds": 0, "tolerations": [{"operator": "Exists"}],
			"containers": [{"name": "debug", "image": "alpine:3.22", "imagePullPolicy": "IfNotPresent", "stdin": true, "tty": true,
				"command": ["nsenter", "-t", "1", "-m", "-u", "-i", "-n", "-p", "--", "/bin/bash"],
				"securityContext": {"privileged": true}, "resources": {}}]},
		"status": {}}`, string(body))
	var verbs []string
	for _, action := range kube.Actions() {
		if action.GetVerb() == "create" || action.GetVerb() == "delete" {
			verbs = append(verbs, action.GetVerb()+" "+action.GetNamespace())
		}
	}
	assert.Equal(t, []string{"delete omniview-shell", "create omniview-shell", "delete omniview-shell"}, verbs) // the ended Pod, then the Pod of this shell
	assert.ElementsMatch(t, []string{"running", "ended-elsewhere"}, podNames(t, kube))
}

func TestNodeShellSettings(t *testing.T) {
	provider := nodeShellProvider(t, nil)
	pc := &types.PluginContext{PluginConfig: provider}
	image, namespace := nodeShellConfig(pc)
	assert.Equal(t, "busybox:1.37.0", image)
	assert.Equal(t, "kube-system", namespace)
	require.NoError(t, provider.SetSettings(map[string]any{nodeShellImageID: "alpine:3.22", nodeShellNamespaceID: "omniview-shell"}))
	image, namespace = nodeShellConfig(pc)
	assert.Equal(t, "alpine:3.22", image)
	assert.Equal(t, "omniview-shell", namespace)

	digest := "@sha256:" + strings.Repeat("a", 64)
	imageSetting, namespaceSetting := NodeShellImageSetting(), NodeShellNamespaceSetting()
	for in, want := range map[string]string{"busybox:1.37.0": "", "registry.local:5000/team/img:1.2": "", "alpine:3.22" + digest: "", "": "Required",
		"http://x/y": "Invalid image", "img@sha256:abc": "Invalid image", "user:pw@host/img": "Invalid image", "-img": "Invalid image", strings.Repeat("a", 256): "Invalid image"} {
		assert.Equal(t, want, imageSetting.Validation(in).Message, in)
	}
	for in, want := range map[string]string{"omniview-shell": "", "": "Required", "Kube": "Invalid namespace", "a_b": "Invalid namespace", strings.Repeat("a", 64): "Invalid namespace"} {
		assert.Equal(t, want, namespaceSetting.Validation(in).Message, in)
	}
}

func TestLatestSizeHoldsTheNewestUntilRead(t *testing.T) {
	in := make(chan exec.SessionResizeInput)
	out := latestSize(t.Context(), in)
	for i := int32(1); i <= 3; i++ {
		select {
		case in <- exec.SessionResizeInput{Cols: i, Rows: i}: // taken at once, though nobody reads out yet
		case <-time.After(time.Second):
			t.Fatal("the SDK drops a resize that nobody takes within 500 ms")
		}
	}
	require.Eventually(t, func() bool {
		select {
		case size := <-out:
			return size.Cols == 3
		default:
			return false
		}
	}, time.Second, time.Millisecond)
}

// A handler that declares it handles resize is fed the size; one that does not has only its own terminal resized.
func TestNodeShellIsFedTheResize(t *testing.T) {
	got := make(chan exec.SessionResizeInput, 1)
	handler := nodeExecHandler(nil)
	handler.TTYHandler = func(_ *types.PluginContext, _ exec.SessionOptions, _ *os.File, _ chan error, resize <-chan exec.SessionResizeInput) error {
		go func() { got <- <-resize }()
		return nil
	}
	harness := exectest.Mount(t, exectest.WithHandler(handler))
	_, err := harness.Manager.Stream(t.Context(), make(chan exec.StreamInput))
	require.NoError(t, err)
	session, err := harness.CreateSession(exec.SessionOptions{ID: "node-1", ResourcePlugin: handler.Plugin, ResourceKey: handler.Resource})
	require.NoError(t, err)
	require.NoError(t, harness.Manager.ResizeSession(nil, session.ID, 31, 97))
	select {
	case size := <-got:
		assert.Equal(t, exec.SessionResizeInput{Rows: 31, Cols: 97}, size)
	case <-time.After(2 * time.Second):
		t.Fatal("the resize did not reach the handler")
	}
}

func TestNodeSessionHandlerRefusals(t *testing.T) {
	named := map[string]interface{}{"metadata": map[string]interface{}{"name": "worker-1"}}
	route := &resourcev2.AccessRoute{Connection: "test"}
	borrow := func(context.Context, resourcev2.AccessRoute, func(context.Context, *clients.ClientSet) error) error {
		return errors.New("lease refused")
	}
	for name, tc := range map[string]struct {
		opts exec.SessionOptions
		want string
	}{
		"no metadata":   {exec.SessionOptions{ResourceData: execResourceData(t, map[string]interface{}{})}, "metadata is required"},
		"no node name":  {exec.SessionOptions{ResourceData: execResourceData(t, map[string]interface{}{"metadata": map[string]interface{}{}})}, "node name is required"},
		"no route":      {exec.SessionOptions{ResourceData: execResourceData(t, named)}, "The admitted Node connection is unavailable"},
		"lease refused": {exec.SessionOptions{ResourceData: execResourceData(t, named), Route: route}, "lease refused"},
	} {
		t.Run(name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second) // an error nobody delivers is a failed assertion, not a hang
			defer cancel()
			pc := testPluginContext()
			pc.Context = ctx
			err := nodeSessionHandler(borrow)(pc, tc.opts, nil, make(chan error, 1), nil)
			assert.ErrorContains(t, err, tc.want)
		})
	}
}

// TestWaitForPodRunning_DebugPod verifies WaitForPodRunning works for the
// debug pod pattern used by the Node shell.
func TestWaitForPodRunning_DebugPod(t *testing.T) {
	pod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "omniview-node-debug-test-1234",
			Namespace: debugPodNamespace,
		},
		Status: corev1.PodStatus{
			Phase: corev1.PodRunning,
		},
	}

	fakeClient := fake.NewSimpleClientset(pod)

	err := resourcers.WaitForPodRunning(
		t.Context(), fakeClient, debugPodNamespace, "omniview-node-debug-test-1234", debugPodTimeout,
	)
	require.NoError(t, err)
}

// TestWaitForPodRunning_Pending verifies WaitForPodRunning times out for pending pods.
func TestWaitForPodRunning_Pending(t *testing.T) {
	pod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "pending-debug",
			Namespace: debugPodNamespace,
		},
		Status: corev1.PodStatus{
			Phase: corev1.PodPending,
		},
	}

	fakeClient := fake.NewSimpleClientset(pod)

	err := resourcers.WaitForPodRunning(
		t.Context(), fakeClient, debugPodNamespace, "pending-debug", 3*time.Second,
	)
	require.Error(t, err)
}
