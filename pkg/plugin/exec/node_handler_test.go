package exec

import (
	"cmp"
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
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
	typedcorev1 "k8s.io/client-go/kubernetes/typed/core/v1"
	clienttesting "k8s.io/client-go/testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/plugin/resource/resourcers"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/omniviewdev/plugin-sdk/pkg/v1/exec"
	"github.com/omniviewdev/plugin-sdk/pkg/v1/exec/exectest"
	"github.com/omniviewdev/plugin-sdk/settings"
	"github.com/omniviewdev/plugin-sdk/settings/settingstest"
)

func nodeShellProvider(t *testing.T, set map[string]any) settings.Provider {
	t.Helper()
	provider := settings.NewProvider(settings.ProviderOpts{PluginID: "kubernetes", PluginSettings: []settings.Category{{ID: "plugin", Settings: map[string]settings.Setting{
		nodeShellImageID: NodeShellImageSetting(), nodeShellNamespaceID: NodeShellNamespaceSetting()}}}})
	require.NoError(t, provider.SetSettings(set))
	return provider
}

var shellLabels = map[string]string{"app.kubernetes.io/managed-by": "omniview", nodeShellLabel: "true"}

func shellPod(name, namespace string, phase corev1.PodPhase, labels map[string]string) *corev1.Pod {
	return &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: namespace, Labels: labels}, Status: corev1.PodStatus{Phase: phase}}
}

func podNames(t *testing.T, kube *fake.Clientset) (names []string) {
	list, err := kube.CoreV1().Pods(metav1.NamespaceAll).List(t.Context(), metav1.ListOptions{})
	require.NoError(t, err)
	for _, pod := range list.Items {
		names = append(names, pod.Name)
	}
	return names
}

// startNeverRunning runs a start on a cluster whose Pod never runs: the first read of it cancels the lease, which ends the wait.
func startNeverRunning(t *testing.T, kube *fake.Clientset, client kubernetes.Interface, config settings.Provider) error {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	kube.PrependReactor("get", "pods", func(clienttesting.Action) (bool, runtime.Object, error) {
		cancel()
		return false, nil, nil
	})
	pc := &types.PluginContext{Context: ctx, PluginConfig: config}
	return runNodeShell(ctx, pc, &clients.ClientSet{KubeClient: client}, "worker-1", nil, nil, func() { t.Error("started") })
}

// changes lists what a start created and deleted, by verb and namespace.
func changes(kube *fake.Clientset) (made []string) {
	for _, action := range kube.Actions() {
		if verb := action.GetVerb(); verb == "create" || verb == "delete" {
			made = append(made, verb+" "+action.GetNamespace())
		}
	}
	return made
}

// deleteSpy records the state of the context of each Pod delete: the delete that ends a shell must not run on the lease's.
type deleteSpy struct {
	kubernetes.Interface
	done *[]error
}

func (s deleteSpy) CoreV1() typedcorev1.CoreV1Interface { return coreSpy{s.Interface.CoreV1(), s.done} }

type coreSpy struct {
	typedcorev1.CoreV1Interface
	done *[]error
}

func (s coreSpy) Pods(namespace string) typedcorev1.PodInterface {
	return podSpy{s.CoreV1Interface.Pods(namespace), s.done}
}

type podSpy struct {
	typedcorev1.PodInterface
	done *[]error
}

func (s podSpy) Delete(ctx context.Context, name string, options metav1.DeleteOptions) error {
	*s.done = append(*s.done, ctx.Err())
	return s.PodInterface.Delete(ctx, name, options)
}

// Only an ended shell is swept: one that is Pending or Running may be the shell of another window, and a Pod that merely
// carries a label, or two, or a name, is not the app's to delete.
func TestSweepEndedDeletesOnlyEndedShellPodsOfItsNamespace(t *testing.T) {
	name := func(suffix string) string { return debugPodPrefix + suffix }
	only := func(key string) map[string]string { return map[string]string{key: shellLabels[key]} }
	kube := fake.NewSimpleClientset(
		shellPod(name("succeeded"), "shells", corev1.PodSucceeded, shellLabels), shellPod(name("failed"), "shells", corev1.PodFailed, shellLabels),
		shellPod(name("running"), "shells", corev1.PodRunning, shellLabels), shellPod(name("pending"), "shells", corev1.PodPending, shellLabels),
		shellPod(name("unknown"), "shells", corev1.PodUnknown, shellLabels), shellPod(name("elsewhere"), "other", corev1.PodFailed, shellLabels),
		shellPod(name("unlabelled"), "shells", corev1.PodFailed, nil), shellPod(name("no-owner"), "shells", corev1.PodFailed, only(nodeShellLabel)),
		shellPod(name("no-marker"), "shells", corev1.PodFailed, only("app.kubernetes.io/managed-by")), shellPod("by-hand-"+debugPodPrefix+"x", "shells", corev1.PodFailed, shellLabels))
	require.NoError(t, sweepEnded(t.Context(), kube.CoreV1().Pods("shells")))
	assert.ElementsMatch(t, []string{name("running"), name("pending"), name("unknown"), name("elsewhere"), name("unlabelled"), name("no-owner"), name("no-marker"), "by-hand-" + debugPodPrefix + "x"}, podNames(t, kube))
}

func TestSweepToleratesAPodThatIsGoneButNotAFailedDelete(t *testing.T) {
	kube := fake.NewSimpleClientset(shellPod(debugPodPrefix+"x", "shells", corev1.PodFailed, shellLabels))
	var deleteErr error
	kube.PrependReactor("delete", "pods", func(clienttesting.Action) (bool, runtime.Object, error) { return true, nil, deleteErr })
	deleteErr = apierrors.NewNotFound(corev1.Resource("pods"), "x") // gone between the list and the delete
	require.NoError(t, sweepEnded(t.Context(), kube.CoreV1().Pods("shells")))
	deleteErr = apierrors.NewForbidden(corev1.Resource("pods"), "x", errors.New("no"))
	require.Error(t, sweepEnded(t.Context(), kube.CoreV1().Pods("shells")))
}

func TestASweepThatFailsDoesNotBlockTheStart(t *testing.T) {
	kube := fake.NewSimpleClientset()
	kube.PrependReactor("list", "pods", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(corev1.Resource("pods"), "", errors.New("no"))
	})
	require.Error(t, startNeverRunning(t, kube, kube, nodeShellProvider(t, nil)))
	assert.Equal(t, []string{"create kube-system", "delete kube-system"}, changes(kube))
}

// The Pod is what the API server receives: every field of the spec, in the configured namespace and with the configured image,
// under a name of the app's own. A start sweeps the Pods that have ended, and a shell that does not start deletes its own, on
// a context that the end of the lease does not cancel.
func TestRunNodeShellCreatesTheHardenedPodAndDeletesItWhenTheStartFails(t *testing.T) {
	ended, running, elsewhere := debugPodPrefix+"aaaaaaaa", debugPodPrefix+"bbbbbbbb", debugPodPrefix+"cccccccc"
	kube := fake.NewSimpleClientset(shellPod(ended, "omniview-shell", corev1.PodFailed, shellLabels), shellPod(running, "omniview-shell", corev1.PodRunning, shellLabels),
		shellPod(elsewhere, "other", corev1.PodFailed, shellLabels))
	var sent *corev1.Pod
	kube.PrependReactor("create", "pods", func(action clienttesting.Action) (bool, runtime.Object, error) {
		sent = action.(clienttesting.CreateAction).GetObject().(*corev1.Pod).DeepCopy()
		return false, nil, nil
	})
	var done []error
	provider := nodeShellProvider(t, map[string]any{nodeShellImageID: "alpine:3.22", nodeShellNamespaceID: "omniview-shell"})

	require.Error(t, startNeverRunning(t, kube, deleteSpy{kube, &done}, provider))

	require.Regexp(t, "^omniview-node-shell-[0-9a-f]{8}$", sent.Name)
	body, err := json.Marshal(sent)
	require.NoError(t, err)
	assert.JSONEq(t, strings.Replace(`{"metadata": {"name": "NAME",
		"labels": {"app.kubernetes.io/managed-by": "omniview", "omniview/node-shell": "true"}},
		"spec": {"nodeName": "worker-1", "hostPID": true, "hostNetwork": true, "restartPolicy": "Never",
			"automountServiceAccountToken": false, "enableServiceLinks": false, "activeDeadlineSeconds": 14400,
			"terminationGracePeriodSeconds": 0, "tolerations": [{"operator": "Exists"}],
			"containers": [{"name": "debug", "image": "alpine:3.22", "imagePullPolicy": "IfNotPresent", "stdin": true, "tty": true,
				"terminationMessagePolicy": "FallbackToLogsOnError",
				"command": ["nsenter", "-t", "1", "-m", "-u", "-i", "-n", "-p", "--", "/bin/bash"],
				"securityContext": {"privileged": true}, "resources": {}}]},
		"status": {}}`, "NAME", sent.Name, 1), string(body))
	assert.Equal(t, []string{"delete omniview-shell", "create omniview-shell", "delete omniview-shell"}, changes(kube)) // the ended Pod, then this shell's own
	assert.ElementsMatch(t, []string{running, elsewhere}, podNames(t, kube))
	assert.Equal(t, []error{nil, nil}, done, "a delete ran on a context that was already done")
	first := sent.Name
	require.Error(t, startNeverRunning(t, kube, kube, provider)) // the next start, here or in another window
	assert.NotEqual(t, first, sent.Name, "a name that repeats would collide with the Pod of another shell")
}

// A Create that ends after the server stored the Pod (the caller is gone, or the server timed out) must not leave a privileged
// Pod behind. One that the server refused stored nothing, and its name may be another's.
func TestACreateThatEndsAfterTheServerStoredThePodDeletesItUnlessTheServerRefused(t *testing.T) {
	for name, tc := range map[string]struct {
		err  error
		left int
	}{
		"canceled":       {context.Canceled, 0},
		"timed out":      {apierrors.NewTimeoutError("too slow", 1), 0},
		"forbidden":      {apierrors.NewForbidden(corev1.Resource("pods"), "x", errors.New("no")), 1},
		"already exists": {apierrors.NewAlreadyExists(corev1.Resource("pods"), "x"), 1},
	} {
		t.Run(name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			kube := fake.NewSimpleClientset()
			kube.PrependReactor("create", "pods", func(action clienttesting.Action) (bool, runtime.Object, error) {
				require.NoError(t, kube.Tracker().Create(corev1.SchemeGroupVersion.WithResource("pods"), action.(clienttesting.CreateAction).GetObject(), action.GetNamespace()))
				cancel() // the caller is gone by the time the answer comes
				return true, nil, tc.err
			})
			var done []error
			pc := &types.PluginContext{Context: ctx, PluginConfig: nodeShellProvider(t, nil)}

			require.Error(t, runNodeShell(ctx, pc, &clients.ClientSet{KubeClient: deleteSpy{kube, &done}}, "worker-1", nil, nil, nil))

			assert.Len(t, podNames(t, kube), tc.left)
			assert.Len(t, done, 1-tc.left, "the Pod is deleted unless the server refused it")
			assert.NotContains(t, done, context.Canceled, "the delete ran on a context that was already done")
		})
	}
}

// What the validators of the settings, or the DNS rules for a Node name, refuse never reaches the API.
func TestWhatTheValidatorsRefuseNeverReachesTheAPI(t *testing.T) {
	start := func(node string, config settings.Provider) (int, error) {
		kube := fake.NewSimpleClientset()
		ctx, cancel := context.WithTimeout(t.Context(), time.Second) // a start that is not refused would wait for a Pod that never runs
		defer cancel()
		err := runNodeShell(ctx, &types.PluginContext{Context: ctx, PluginConfig: config}, &clients.ClientSet{KubeClient: kube}, node, nil, nil, nil)
		return len(kube.Actions()), err
	}
	for _, tc := range []struct{ node, image, namespace, want string }{
		{"Worker-1", "", "", "Invalid node name"}, {"a b", "", "", "Invalid node name"}, {"../x", "", "", "Invalid node name"}, {strings.Repeat("a", 254), "", "", "Invalid node name"},
		{"", "a//b", "", "Invalid image"}, {"", "a/../b", "", "Invalid image"}, {"", "Busybox:1.37.0", "", "Invalid image"}, {"", "a:b:c", "", "Invalid image"}, {"", "http://x/y", "", "Invalid image"},
		{"", "", "Kube", "Invalid namespace"}, {"", "", "a_b", "Invalid namespace"}, {"", "", "a.b", "Invalid namespace"},
	} {
		config := &settingstest.StubProvider{Strings: map[string]string{nodeShellImageID: cmp.Or(tc.image, debugPodImage), nodeShellNamespaceID: cmp.Or(tc.namespace, debugPodNamespace)}}
		actions, err := start(cmp.Or(tc.node, "worker-1"), config)
		assert.ErrorContains(t, err, tc.want, tc)
		assert.Zero(t, actions, tc)
	}
	actions, err := start("worker-1", &settingstest.StubProvider{}) // nothing can be read: the values are empty
	assert.ErrorContains(t, err, "Invalid image")
	assert.Zero(t, actions)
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
	for in, want := range map[string]string{"busybox": "", "busybox:1.37.0": "", "registry.local:5000/team/img:1.2": "", "localhost:5000/a": "", "ghcr.io/org/img-x_y.z:tag": "", "alpine:3.22" + digest: "",
		"": "Required", "http://x/y": "Invalid image", "img@sha256:abc": "Invalid image", "user:pw@host/img": "Invalid image", "-img": "Invalid image", "a//b": "Invalid image",
		"a/../b": "Invalid image", "Busybox:1.37.0": "Invalid image", "a/B": "Invalid image", "a:b:c": "Invalid image", "img:": "Invalid image", "a b": "Invalid image", strings.Repeat("a", 256): "Invalid image"} {
		assert.Equal(t, want, imageSetting.Validation(in).Message, in)
	}
	for in, want := range map[string]string{"omniview-shell": "", "": "Required", "Kube": "Invalid namespace", "a_b": "Invalid namespace", strings.Repeat("a", 64): "Invalid namespace"} {
		assert.Equal(t, want, namespaceSetting.Validation(in).Message, in)
	}
	assert.True(t, validNode("ip-10-0-0-1.ec2.internal") && validNode("worker-1"), "a Node name is a DNS subdomain: it may hold dots")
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

func TestLatestSizeEndsWhenItsInputCloses(t *testing.T) {
	in := make(chan exec.SessionResizeInput)
	out := latestSize(t.Context(), in)
	close(in)
	select {
	case _, ok := <-out:
		assert.False(t, ok, "a closed input must not feed sizes")
	case <-time.After(time.Second):
		t.Fatal("the forwarder did not end")
	}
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
// debug pod pattern used by NodeHandler.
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
