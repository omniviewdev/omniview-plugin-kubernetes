package exec

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	osexec "os/exec"
	"path/filepath"
	"strconv"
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
	"k8s.io/apimachinery/pkg/runtime/schema"
	k8stypes "k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/validation/field"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
	typedcorev1 "k8s.io/client-go/kubernetes/typed/core/v1"
	"k8s.io/client-go/rest"
	clienttesting "k8s.io/client-go/testing"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/writeoutcome"
	"github.com/omniview/kubernetes/pkg/plugin/nodewait"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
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
	return &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: namespace, Labels: labels, CreationTimestamp: metav1.Now()}, Status: corev1.PodStatus{Phase: phase}}
}

func workerNode(ready corev1.ConditionStatus) *corev1.Node {
	return &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "worker-1", UID: nodeUID}, Status: corev1.NodeStatus{Conditions: []corev1.NodeCondition{{Type: corev1.NodeReady, Status: ready}}}}
}

const nodeUID = "node-uid"

var presses atomic.Int32

// approved is the wait of a terminal whose person said yes to the image and namespace that config sets for the connection "kind".
func approved(t *testing.T, config settings.Provider) *nodewait.Wait {
	t.Helper()
	key := nodewait.Key{Connection: "kind", Terminal: "approved-" + strconv.Itoa(int(presses.Add(1)))}
	wait, ok := nodewait.Expect(key)
	require.True(t, ok)
	t.Cleanup(wait.Release)
	image, namespace := nodeShellConfig(&types.PluginContext{PluginConfig: config}, "kind")
	go confirm(context.Background(), key, nodewait.Start{Image: image, Namespace: namespace}) // it returns when the shell says what came of it
	return wait
}

// confirm is the yes as `node-shell-start` gives it: true when a Pod was made for a terminal that still waited.
func confirm(ctx context.Context, key nodewait.Key, start nodewait.Start) bool {
	started, err := nodewait.Confirm(ctx, key, start)
	return started && err == nil
}

// attachedTab is the resize channel of a tab that has attached and sent its first size.
func attachedTab() <-chan exec.SessionResizeInput {
	tab := make(chan exec.SessionResizeInput, 1)
	tab <- exec.SessionResizeInput{Rows: 24, Cols: 80}
	return tab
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
	return runNodeShell(t.Context(), pc, &clients.ClientSet{KubeClient: client}, "kind", "worker-1", nodeUID, approved(t, config), nil, attachedTab(), func() {})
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

// An ended shell is swept, and so is one that outlived its deadline and a margin whatever its phase; a younger one may be another window's or app's, and one this process runs is left to its deadline.
func TestSweepEndedDeletesOnlyEndedShellPodsOfItsNamespace(t *testing.T) {
	name := func(suffix string) string { return debugPodPrefix + suffix }
	only := func(key string) map[string]string { return map[string]string{key: shellLabels[key]} }
	aged := func(suffix string, phase corev1.PodPhase, age time.Duration) *corev1.Pod {
		pod := shellPod(name(suffix), "shells", phase, shellLabels)
		pod.CreationTimestamp = metav1.NewTime(time.Now().Add(-age))
		return pod
	}
	liveShells.Store(name("ours"), make(chan struct{}))
	t.Cleanup(func() { liveShells.Delete(name("ours")) })
	kube := fake.NewSimpleClientset(
		shellPod(name("succeeded"), "shells", corev1.PodSucceeded, shellLabels), shellPod(name("failed"), "shells", corev1.PodFailed, shellLabels),
		shellPod(name("running"), "shells", corev1.PodRunning, shellLabels), shellPod(name("pending"), "shells", corev1.PodPending, shellLabels),
		shellPod(name("unknown"), "shells", corev1.PodUnknown, shellLabels), shellPod(name("elsewhere"), "other", corev1.PodFailed, shellLabels),
		shellPod(name("unlabelled"), "shells", corev1.PodFailed, nil), shellPod(name("no-owner"), "shells", corev1.PodFailed, only(nodeShellLabel)),
		shellPod(name("no-marker"), "shells", corev1.PodFailed, only("app.kubernetes.io/managed-by")), shellPod("by-hand-"+debugPodPrefix+"x", "shells", corev1.PodFailed, shellLabels),
		aged("old-running", corev1.PodRunning, 5*time.Hour), aged("old-pending", corev1.PodPending, 5*time.Hour), aged("old-unknown", corev1.PodUnknown, 5*time.Hour),
		aged("ours", corev1.PodRunning, 5*time.Hour), aged("another-window", corev1.PodRunning, time.Hour), aged("inside-the-margin", corev1.PodRunning, 4*time.Hour+5*time.Minute))
	require.NoError(t, sweepEnded(t.Context(), kube.CoreV1().Pods("shells"), debugPodStale))
	assert.ElementsMatch(t, []string{name("running"), name("pending"), name("unknown"), name("elsewhere"), name("unlabelled"), name("no-owner"), name("no-marker"), "by-hand-" + debugPodPrefix + "x",
		name("ours"), name("another-window"), name("inside-the-margin")}, podNames(t, kube))
}

func TestSweepToleratesAPodThatIsGoneButNotAFailedDelete(t *testing.T) {
	kube := fake.NewSimpleClientset(shellPod(debugPodPrefix+"x", "shells", corev1.PodFailed, shellLabels))
	var deleteErr error
	kube.PrependReactor("delete", "pods", func(clienttesting.Action) (bool, runtime.Object, error) { return true, nil, deleteErr })
	deleteErr = apierrors.NewNotFound(corev1.Resource("pods"), "x") // gone between the list and the delete
	require.NoError(t, sweepEnded(t.Context(), kube.CoreV1().Pods("shells"), debugPodStale))
	deleteErr = apierrors.NewForbidden(corev1.Resource("pods"), "x", errors.New("no"))
	require.Error(t, sweepEnded(t.Context(), kube.CoreV1().Pods("shells"), debugPodStale))
}

func TestASweepThatFailsDoesNotBlockTheStart(t *testing.T) {
	kube := fake.NewSimpleClientset(workerNode(corev1.ConditionTrue))
	kube.PrependReactor("list", "pods", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(corev1.Resource("pods"), "", errors.New("no"))
	})
	require.NoError(t, startNeverRunning(t, kube, kube, nodeShellProvider(t, nil)))
	assert.Equal(t, []string{"create kube-system", "delete kube-system"}, changes(kube))
}

// The Pod is what the API server receives: every field of the spec, in the configured namespace and with the configured image,
// under a name of the app's own. A start sweeps the Pods that have ended, and a shell that does not start deletes its own, on
// a context that the end of the lease does not cancel.
func TestRunNodeShellCreatesTheHardenedPodAndDeletesItWhenTheStartFails(t *testing.T) {
	ended, running, elsewhere := debugPodPrefix+"aaaaaaaa", debugPodPrefix+"bbbbbbbb", debugPodPrefix+"cccccccc"
	kube := fake.NewSimpleClientset(workerNode(corev1.ConditionTrue), shellPod(ended, "omniview-shell", corev1.PodFailed, shellLabels), shellPod(running, "omniview-shell", corev1.PodRunning, shellLabels),
		shellPod(elsewhere, "other", corev1.PodFailed, shellLabels))
	var sent *corev1.Pod
	kube.PrependReactor("create", "pods", func(action clienttesting.Action) (bool, runtime.Object, error) {
		sent = action.(clienttesting.CreateAction).GetObject().(*corev1.Pod).DeepCopy()
		return false, nil, nil
	})
	var done []error
	provider := nodeShellProvider(t, map[string]any{nodeShellImageID: "alpine:3.22", nodeShellNamespaceID: "omniview-shell"})

	require.NoError(t, startNeverRunning(t, kube, deleteSpy{kube, &done}, provider))

	require.Regexp(t, "^omniview-node-shell-[0-9a-f]{8}$", sent.Name)
	body, err := json.Marshal(sent)
	require.NoError(t, err)
	assert.JSONEq(t, strings.Replace(strings.Replace(`{"metadata": {"name": "NAME",
		"labels": {"app.kubernetes.io/managed-by": "omniview", "omniview/node-shell": "true"}},
		"spec": {"nodeName": "worker-1", "hostPID": true, "hostNetwork": true, "restartPolicy": "Never",
			"automountServiceAccountToken": false, "enableServiceLinks": false, "activeDeadlineSeconds": 14400,
			"terminationGracePeriodSeconds": 0, "tolerations": [{"operator": "Exists"}],
			"containers": [{"name": "debug", "image": "alpine:3.22", "imagePullPolicy": "IfNotPresent", "stdin": true, "tty": true,
				"terminationMessagePolicy": "FallbackToLogsOnError",
				"command": ["nsenter", "-t", "1", "-m", "-u", "-i", "-n", "-p", "--", "/bin/bash", "-c", WAITS],
				"securityContext": {"privileged": true}, "resources": {}}]},
		"status": {}}`, "NAME", sent.Name, 1), "WAITS", strconv.Quote(nodeShellWaits(nodeShellMark(sent.Name), 300)), 1), string(body))
	assert.Equal(t, []string{"delete omniview-shell", "create omniview-shell", "delete omniview-shell"}, changes(kube)) // the ended Pod, then this shell's own
	assert.ElementsMatch(t, []string{running, elsewhere}, podNames(t, kube))
	assert.Equal(t, []error{nil, nil}, done, "a delete ran on a context that was already done")
	first := sent.Name
	require.NoError(t, startNeverRunning(t, kube, kube, provider)) // the next start, here or in another window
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
			kube := fake.NewSimpleClientset(workerNode(corev1.ConditionTrue))
			kube.PrependReactor("create", "pods", func(action clienttesting.Action) (bool, runtime.Object, error) {
				require.NoError(t, kube.Tracker().Create(corev1.SchemeGroupVersion.WithResource("pods"), action.(clienttesting.CreateAction).GetObject(), action.GetNamespace()))
				cancel() // the caller is gone by the time the answer comes
				return true, nil, tc.err
			})
			var done []error
			pc := &types.PluginContext{Context: ctx, PluginConfig: nodeShellProvider(t, nil)}

			require.NoError(t, runNodeShell(t.Context(), pc, &clients.ClientSet{KubeClient: deleteSpy{kube, &done}}, "kind", "worker-1", nodeUID, approved(t, pc.PluginConfig), nil, attachedTab(), func() {}), "a start that fails is told, and ends cleanly")

			assert.Len(t, podNames(t, kube), tc.left)
			assert.Len(t, done, 1-tc.left, "the Pod is deleted unless the server refused it")
			assert.NotContains(t, done, context.Canceled, "the delete ran on a context that was already done")
		})
	}
}

// slowCreate stores the Pod and answers only once the create's context has ended, as a create that the end of the session or of
// the connection catches on its way does.
type slowCreate struct {
	kubernetes.Interface
	end func()
}

func (s slowCreate) CoreV1() typedcorev1.CoreV1Interface {
	return slowCore{s.Interface.CoreV1(), s.end}
}

type slowCore struct {
	typedcorev1.CoreV1Interface
	end func()
}

func (s slowCore) Pods(namespace string) typedcorev1.PodInterface {
	return slowPods{s.CoreV1Interface.Pods(namespace), s.end}
}

type slowPods struct {
	typedcorev1.PodInterface
	end func()
}

func (s slowPods) Create(ctx context.Context, pod *corev1.Pod, options metav1.CreateOptions) (*corev1.Pod, error) {
	if _, err := s.PodInterface.Create(ctx, pod, options); err != nil {
		return nil, err
	}
	s.end()
	<-ctx.Done()
	return nil, ctx.Err()
}

// The order is forced: the create has ended with the lease when it answers. That is a clean end all the same, and the Pod that
// the server stored is deleted.
func TestAnEndWhileThePodIsCreatedIsACleanEndAndDeletesThePod(t *testing.T) {
	for name, tabCloses := range map[string]bool{"the terminal closes": true, "the connection goes": false} {
		t.Run(name, func(t *testing.T) {
			records(t)
			generation, retire := context.WithCancel(t.Context())
			defer retire()
			tab, closeTab := context.WithCancel(t.Context())
			defer closeTab()
			end := retire
			if tabCloses {
				end = closeTab
			}
			kube := fake.NewSimpleClientset(workerNode(corev1.ConditionTrue))
			pc := &types.PluginContext{Context: tab, PluginConfig: nodeShellProvider(t, nil)}

			require.NoError(t, runNodeShell(generation, pc, &clients.ClientSet{KubeClient: slowCreate{kube, end}}, "kind", "worker-1", nodeUID, approved(t, pc.PluginConfig), nil, attachedTab(), func() {}))

			FinishNodeShells(t.Context()) // the end of a connection does not wait for the delete
			assert.Empty(t, podNames(t, kube))
		})
	}
}

// What the validators of the settings, or the DNS rules for a Node name, refuse never reaches the API.
func TestWhatTheValidatorsRefuseNeverReachesTheAPI(t *testing.T) {
	start := func(node string, config settings.Provider) (int, error) {
		kube := fake.NewSimpleClientset()
		ctx, cancel := context.WithTimeout(t.Context(), time.Second) // a start that is not refused would wait for a Pod that never runs
		defer cancel()
		err := runNodeShell(ctx, &types.PluginContext{Context: ctx, PluginConfig: config}, &clients.ClientSet{KubeClient: kube}, "kind", node, nodeUID, nil, nil, nil, nil)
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
	image, namespace := nodeShellConfig(pc, "kind")
	assert.Equal(t, "busybox:1.37.0", image)
	assert.Equal(t, "kube-system", namespace)
	require.NoError(t, provider.SetSettings(map[string]any{nodeShellImageID: "alpine:3.22", nodeShellNamespaceID: "omniview-shell"}))
	image, namespace = nodeShellConfig(pc, "kind")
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
	out, _ := latestSize(t.Context(), in)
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
	out, _ := latestSize(t.Context(), in)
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
		"lease refused": {nodeShellOpts("test", "a1"), "lease refused"},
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

// told runs a start with a terminal that is a pipe, the tab having sent its first size, and returns the lines the terminal was shown and what the start returned.
func told(t *testing.T, native *clients.ClientSet, set map[string]any, closed bool) (lines []string, result error) {
	t.Helper()
	r, w, err := os.Pipe()
	require.NoError(t, err)
	if closed {
		require.NoError(t, w.Close())
	}
	config := nodeShellProvider(t, set)
	result = runNodeShell(t.Context(), &types.PluginContext{Context: t.Context(), PluginConfig: config}, native, "kind", "worker-1", nodeUID, approved(t, config), w, attachedTab(), func() {})
	_ = w.Close()
	shown, err := io.ReadAll(r)
	require.NoError(t, err)
	if len(shown) > 0 {
		lines = strings.Split(strings.TrimSuffix(string(shown), "\r\n"), "\r\n")
		require.Equal(t, []string{"Waiting for your answer to Omniview's question · worker-1", "This terminal takes no input until the shell is open."}, lines[:2])
		lines = lines[2:]
		// The two lines of the wait go with the answer: the screen is cleared before anything else is said.
		if len(lines) > 0 {
			require.True(t, strings.HasPrefix(lines[0], clearScreen), "the wait is still on screen above %q", lines[0])
			lines[0] = strings.TrimPrefix(lines[0], clearScreen)
		}
	}
	return lines, result
}

// clearScreen homes the cursor and erases the screen.
const clearScreen = "\x1b[H\x1b[2J"

var customShell = map[string]any{nodeShellImageID: "alpine:3.22", nodeShellNamespaceID: "omniview-shell"}

// A start that cannot run is one label after the line that names the Pod, and the Pod is gone: no error for the host to show as "could not start", and no wait of 60 s.
func TestAStartThatCannotRunIsToldInOneLabel(t *testing.T) {
	defer func(poll, timeout time.Duration) { debugPodPoll, debugPodTimeout = poll, timeout }(debugPodPoll, debugPodTimeout)
	debugPodPoll, debugPodTimeout = 10*time.Millisecond, 300*time.Millisecond
	waiting := func(reason string) corev1.PodStatus {
		return corev1.PodStatus{ContainerStatuses: []corev1.ContainerStatus{{State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: reason}}}}}
	}
	ended := func(phase corev1.PodPhase, code int32, words string) corev1.PodStatus {
		return corev1.PodStatus{Phase: phase, ContainerStatuses: []corev1.ContainerStatus{{State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{ExitCode: code, Message: words}}}}}
	}
	for name, tc := range map[string]struct {
		nodes   []runtime.Object // none given: one Node that is ready
		nodeErr error
		create  error
		pod     corev1.PodStatus
		want    string
	}{
		"no such node":         {nodes: []runtime.Object{}, want: "No such node · worker-1"},
		"node not ready":       {nodes: []runtime.Object{workerNode(corev1.ConditionUnknown)}, want: "Node not ready · worker-1"},
		"node never reported":  {nodes: []runtime.Object{&corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "worker-1"}}}, want: "Node not ready · worker-1"},
		"node may not be read": {nodeErr: apierrors.NewForbidden(corev1.Resource("nodes"), "worker-1", errors.New("no")), want: "Could not check the Node · worker-1"},
		"node read fails":      {nodeErr: apierrors.NewInternalError(errors.New("boom")), want: "Could not check the Node · worker-1"},
		"rbac":                 {create: apierrors.NewForbidden(corev1.Resource("pods"), "p", errors.New(`User "u" cannot create resource "pods" in API group "" in the namespace "omniview-shell"`)), want: "Not allowed · pods in omniview-shell"},
		"policy":               {create: apierrors.NewForbidden(corev1.Resource("pods"), "p", errors.New(`violates PodSecurity "baseline:latest": host namespaces (hostNetwork=true, hostPID=true)`)), want: `The cluster says: pods "p" is forbidden: violates PodSecurity "baseline:latest"`},
		"privileged refused": {create: apierrors.NewInvalid(schema.GroupKind{Kind: "Pod"}, "p", field.ErrorList{field.Forbidden(field.NewPath("spec", "containers").Index(0).Child("securityContext", "privileged"), "disallowed by cluster policy")}),
			want: "The cluster rejected the resource request: spec.containers[0].securityContext.privileged: not valid."},
		"webhook":             {create: &apierrors.StatusError{ErrStatus: metav1.Status{Code: 400, Message: `admission webhook "no-privileged.example.com" denied the request: privileged pods are not allowed`}}, want: `Admission webhook "no-privileged.example.com" denied the request.`},
		"rule":                {create: apierrors.NewForbidden(corev1.Resource("pods"), "p", errors.New("privileged pods are not allowed")), want: "The cluster refused this request."},
		"no namespace":        {create: apierrors.NewNotFound(corev1.Resource("namespaces"), "omniview-shell"), want: "No namespace · omniview-shell"},
		"create fails":        {create: apierrors.NewInternalError(errors.New("boom")), want: "Removed · "},
		"image":               {pod: waiting("ErrImagePull"), want: "Image not pulled · alpine:3.22"},
		"image backs off":     {pod: waiting("ImagePullBackOff"), want: "Image not pulled · alpine:3.22"},
		"invalid image":       {pod: waiting("InvalidImageName"), want: "Image not pulled · alpine:3.22"},
		"no bash":             {pod: ended(corev1.PodFailed, 127, "nsenter: can't execute '/bin/bash': No such file or directory\n"), want: "No /bin/bash on node"},
		"127 another way":     {pod: ended(corev1.PodFailed, 127, `exec: "nsenter": executable file not found in $PATH`), want: "Did not start · alpine:3.22"},
		"the node rejects it": {pod: corev1.PodStatus{Phase: corev1.PodFailed, Reason: "OutOfcpu", Message: "Node didn't have enough resource: cpu"}, want: "Did not start · OutOfcpu"},
		"a reason of prose":   {pod: corev1.PodStatus{Phase: corev1.PodFailed, Reason: "not one word"}, want: "Did not start · alpine:3.22"},
		"ended before phase":  {pod: ended(corev1.PodRunning, 1, ""), want: "Did not start · alpine:3.22"},
		"evicted":             {pod: corev1.PodStatus{Phase: corev1.PodFailed}, want: "Did not start · alpine:3.22"},
		"never runs":          {pod: waiting("ContainerCreating"), want: "Timed out"},
	} {
		t.Run(name, func(t *testing.T) {
			if tc.nodes == nil {
				tc.nodes = []runtime.Object{workerNode(corev1.ConditionTrue)}
			}
			kube := fake.NewSimpleClientset(tc.nodes...)
			if tc.nodeErr != nil {
				kube.PrependReactor("get", "nodes", func(clienttesting.Action) (bool, runtime.Object, error) { return true, nil, tc.nodeErr })
			}
			if tc.create != nil {
				kube.PrependReactor("create", "pods", func(action clienttesting.Action) (bool, runtime.Object, error) {
					if !refused(tc.create) { // the store took the Pod
						assert.NoError(t, kube.Tracker().Create(corev1.SchemeGroupVersion.WithResource("pods"), action.(clienttesting.CreateAction).GetObject(), "omniview-shell"))
					}
					return true, nil, tc.create
				})
			}
			reads, live := 0, false
			kube.PrependReactor("get", "pods", func(action clienttesting.Action) (bool, runtime.Object, error) {
				if reads++; reads == 1 { // a read that fails does not end the wait
					return true, nil, apierrors.NewInternalError(errors.New("a read that fails once"))
				}
				name := action.(clienttesting.GetAction).GetName()
				_, live = liveShells.Load(name)
				return true, &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: name}, Status: tc.pod}, nil
			})
			lines, err := told(t, &clients.ClientSet{KubeClient: kube}, customShell, false)
			require.NoError(t, err)
			named := tc.pod.Phase != "" || len(tc.pod.ContainerStatuses) > 0 || tc.create != nil && !refused(tc.create)
			if tc.nodeErr != nil || name == "no such node" || name == "node not ready" || name == "node never reported" {
				named = false
			}
			require.Len(t, lines, map[bool]int{false: 1, true: 2}[named], lines)
			if name == "create fails" {
				tc.want += strings.Split(lines[0], " · ")[1]
			}
			assert.Equal(t, tc.want, lines[len(lines)-1])
			assert.Empty(t, podNames(t, kube), "the Pod is deleted")
			assert.Equal(t, reads > 0, live, "a shell is the process's own while its Pod is waited for")
			FinishNodeShells(t.Context()) // another test's shell may still be in its delete
			liveShells.Range(func(name, _ any) bool { t.Errorf("%v is live after its shell has ended", name); return true })
		})
	}
}

// The Pod's name is told once the Pod is there, with the namespace and the image that are set.
func TestThePodIsNamedOnceItExists(t *testing.T) {
	refused := fake.NewSimpleClientset(workerNode(corev1.ConditionTrue))
	refused.PrependReactor("create", "pods", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewNotFound(corev1.Resource("namespaces"), "omniview-shell")
	})
	lines, err := told(t, &clients.ClientSet{KubeClient: refused}, customShell, false)
	require.NoError(t, err)
	assert.Equal(t, []string{"No namespace · omniview-shell"}, lines)

	kube, created := fake.NewSimpleClientset(workerNode(corev1.ConditionTrue)), ""
	kube.PrependReactor("create", "pods", func(action clienttesting.Action) (bool, runtime.Object, error) {
		created = action.(clienttesting.CreateAction).GetObject().(*corev1.Pod).Name
		return false, nil, nil
	})
	kube.PrependReactor("get", "pods", func(action clienttesting.Action) (bool, runtime.Object, error) { // it failed, so that the start ends
		return true, &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: created}, Status: corev1.PodStatus{Phase: corev1.PodFailed}}, nil
	})
	lines, err = told(t, &clients.ClientSet{KubeClient: kube}, customShell, false)
	require.NoError(t, err)
	assert.Equal(t, []string{created + " · omniview-shell · alpine:3.22", "Did not start · alpine:3.22"}, lines)
}

// The host attaches before the tab's first resize: nothing is done before it, though the handler has returned; a caller that sends none is not waited for long, and a closed tab ends the start.
func TestAStartWaitsForTheHostToAttach(t *testing.T) {
	defer func(was time.Duration) { attachGrace = was }(attachGrace)
	for _, mode := range []string{"sends a size", "sends none", "is closed"} {
		kube, tab, started, done := fake.NewSimpleClientset(workerNode(corev1.ConditionTrue)), make(chan exec.SessionResizeInput), make(chan int, 1), make(chan struct{}, 1)
		ctx, cancel := context.WithCancel(t.Context())
		attachGrace = time.Hour
		if mode == "sends none" {
			attachGrace = 100 * time.Millisecond
		}
		pending := approved(t, nodeShellProvider(t, nil))
		go func() {
			_ = runNodeShell(ctx, &types.PluginContext{Context: ctx, PluginConfig: nodeShellProvider(t, nil)}, &clients.ClientSet{KubeClient: kube}, "kind", "worker-1", nodeUID, pending, nil, tab, func() { started <- len(kube.Actions()) })
			done <- struct{}{}
		}()
		require.Eventually(t, func() bool { return len(started) == 1 }, 2*time.Second, 5*time.Millisecond, "the handler did not return")
		require.Zero(t, <-started, "the handler returns before anything is done")
		switch mode {
		case "sends a size":
			require.Never(t, func() bool { return len(kube.Actions()) > 0 }, 200*time.Millisecond, 10*time.Millisecond, "work began before the host attached")
			tab <- exec.SessionResizeInput{Rows: 24, Cols: 80}
		case "is closed":
			cancel()
			waitDone(t, done, "a start that was closed went on")
			assert.Empty(t, kube.Actions())
			continue
		}
		require.Eventually(t, func() bool { return len(kube.Actions()) > 0 }, 2*time.Second, 10*time.Millisecond, mode)
		cancel()
		waitDone(t, done, mode)
	}
}

// waitDone receives the start's end, so what the start read happens before what the test changes next.
func waitDone(t *testing.T, done <-chan struct{}, msg string) {
	t.Helper()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal(msg)
	}
}

// The exec is by name, so it is made only into the Pod this shell created: a Pod that took the name, with another UID, is refused before any exec reaches the server.
func TestTheExecIsMadeOnlyIntoThePodThatWasCreated(t *testing.T) {
	for _, tc := range []struct {
		uid   k8stypes.UID
		execs bool
	}{{"created", true}, {"replaced", false}} { // the Pod created, and a Pod that took its name
		var execs atomic.Int32
		srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			var answer any = &metav1.Status{Status: metav1.StatusSuccess} // the delete
			switch path := r.URL.Path; {
			case strings.HasSuffix(path, "/exec"):
				execs.Add(1)
				http.Error(w, "refused", http.StatusForbidden)
				return
			case strings.HasSuffix(path, "/nodes/worker-1"):
				answer = workerNode(corev1.ConditionTrue)
			case r.Method == http.MethodPost: // the create: the server gives the Pod its UID
				pod := &corev1.Pod{}
				_ = json.NewDecoder(r.Body).Decode(pod)
				pod.UID, answer = "created", pod
			case strings.HasSuffix(path, "/pods"):
				answer = &corev1.PodList{}
			case r.Method == http.MethodGet: // the Pod, by name
				answer = &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: path[strings.LastIndex(path, "/")+1:], Namespace: debugPodNamespace, UID: tc.uid}, Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "debug"}}},
					Status: corev1.PodStatus{Phase: corev1.PodRunning, ContainerStatuses: []corev1.ContainerStatus{{Name: "debug", ContainerID: "containerd://c", State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{}}}}}}
			}
			_ = json.NewEncoder(w).Encode(answer)
		}))
		t.Cleanup(srv.Close)
		config := &rest.Config{Host: srv.URL, QPS: -1, TLSClientConfig: rest.TLSClientConfig{Insecure: true}}
		kube, err := kubernetes.NewForConfig(config)
		require.NoError(t, err)
		lines, err := told(t, &clients.ClientSet{Clientset: kube, KubeClient: kube, StreamingClientset: kube, RESTConfig: config}, nil, false)
		require.NoError(t, err)
		assert.Equal(t, "Did not start · busybox:1.37.0", lines[len(lines)-1], "the exec is refused by the server, or never made")
		assert.Equal(t, tc.execs, execs.Load() > 0, tc.uid)
	}
}

// A Pod that could not be deleted is told in the terminal while it is open, and by the end of the session when it is closed. One that is already gone is not left.
func TestAFailedCleanupIsTold(t *testing.T) {
	refused, gone := apierrors.NewForbidden(corev1.Resource("pods"), "p", errors.New("secret server words")), apierrors.NewNotFound(corev1.Resource("pods"), "p")
	for name, tc := range map[string]struct {
		closed bool
		err    error
	}{"open": {false, refused}, "closed": {true, refused}, "gone": {false, gone}} {
		kube := fake.NewSimpleClientset(workerNode(corev1.ConditionTrue))
		kube.PrependReactor("get", "pods", func(action clienttesting.Action) (bool, runtime.Object, error) { // a Pod that failed, so that the start ends at once
			return true, &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: action.(clienttesting.GetAction).GetName()}, Status: corev1.PodStatus{Phase: corev1.PodFailed}}, nil
		})
		kube.PrependReactor("delete", "pods", func(clienttesting.Action) (bool, runtime.Object, error) { return true, nil, tc.err })
		lines, err := told(t, &clients.ClientSet{KubeClient: kube}, nil, tc.closed)
		const left = `^Privileged Pod left running on worker-1 · remove it with: kubectl delete pod omniview-node-shell-[0-9a-f]{8} -n kube-system$`
		var end *exec.ExecError
		switch name {
		case "open":
			require.NoError(t, err)
			require.Len(t, lines, 3)
			assert.Regexp(t, left, lines[2])
			assert.NotContains(t, strings.Join(lines, "\n"), "secret server words")
		case "closed":
			require.ErrorAs(t, err, &end)
			assert.Regexp(t, left, end.Error())
			assert.Equal(t, "Pod left running", end.Title)
		default:
			require.NoError(t, err)
			assert.Len(t, lines, 2)
		}
	}
}

// shellOf starts the Node shell of a connection through the handler, as the host does, on a cluster whose Pod never runs,
// and returns the namespace and image of the Pod it created, or the error that refused the start before anything was created.
func shellOf(t *testing.T, config settings.Provider, connection string) (namespace, image string, err error) {
	t.Helper()
	kube := fake.NewSimpleClientset(workerNode(corev1.ConditionTrue))
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	kube.PrependReactor("get", "pods", func(clienttesting.Action) (bool, runtime.Object, error) { cancel(); return false, nil, nil })
	borrow := func(_ context.Context, _ resourcev2.AccessRoute, use func(context.Context, *clients.ClientSet) error) error {
		return use(t.Context(), &clients.ClientSet{KubeClient: kube})
	}
	pc := &types.PluginContext{Context: ctx, PluginConfig: config, Connection: &types.Connection{ID: connection}}
	stop := make(chan error, 1)
	if err = nodeSessionHandler(borrow)(pc, nodeShellOpts(connection, "a1"), nil, stop, attachedTab()); err == nil {
		image, namespace := nodeShellConfig(pc, connection)
		require.True(t, confirm(t.Context(), startKey(connection, "a1"), nodewait.Start{Image: image, Namespace: namespace}))
		assert.NoError(t, <-stop, "the Pod never runs: the lease ends the wait, which is a clean end")
	}
	for _, action := range kube.Actions() {
		if create, ok := action.(clienttesting.CreateAction); ok {
			pod := create.GetObject().(*corev1.Pod)
			return action.GetNamespace(), pod.Spec.Containers[0].Image, err
		}
	}
	return "", "", err
}

// A connection's Node shell is made from the values of its own overrides, and from the plugin-level values when it has none.
func TestNodeShellReadsTheValuesOfItsConnection(t *testing.T) {
	provider := nodeShellProvider(t, map[string]any{nodeShellImageID: "alpine:3.22", nodeShellNamespaceID: "plugin-ns"})
	commit := func(table settings.Overrides) {
		_, err := provider.(settings.OverridesProvider).CommitOverrides(t.Context(), table, nil)
		require.NoError(t, err)
	}
	expect := func(connection, wantNamespace, wantImage string) {
		t.Helper()
		namespace, image, err := shellOf(t, provider, connection)
		require.NoError(t, err)
		assert.Equal(t, [2]string{wantNamespace, wantImage}, [2]string{namespace, image}, connection)
	}

	commit(settings.Overrides{"a-0123456789": {nodeShellImageID: "busybox:1.36", nodeShellNamespaceID: "a-ns"}})
	expect("a-0123456789", "a-ns", "busybox:1.36")
	expect("b-9876543210", "plugin-ns", "alpine:3.22")

	commit(settings.Overrides{})
	expect("a-0123456789", "plugin-ns", "alpine:3.22")
}

// An override the sink refuses is refused at the start, whatever let it into the table.
func TestNodeShellRefusesAnOverrideTheSinkRefuses(t *testing.T) {
	lax := NodeShellImageSetting()
	lax.Validator = nil // a table that an older plugin accepted
	provider := settings.NewProvider(settings.ProviderOpts{PluginID: "kubernetes", PluginSettings: []settings.Category{{ID: "plugin", Settings: map[string]settings.Setting{
		nodeShellImageID: lax, nodeShellNamespaceID: NodeShellNamespaceSetting()}}}})
	_, err := provider.(settings.OverridesProvider).CommitOverrides(t.Context(), settings.Overrides{"a": {nodeShellImageID: "http://x/y"}}, nil)
	require.NoError(t, err)

	namespace, image, err := shellOf(t, provider, "a")
	assert.ErrorContains(t, err, "Invalid image")
	assert.Empty(t, namespace+image, "nothing ran")
	_, image, err = shellOf(t, provider, "b")
	require.NoError(t, err)
	assert.Equal(t, debugPodImage, image)
}

// The yes ran out of time while the terminal looked at the Node. Its action said that nothing was started, and is held to that:
// the Pod is not made afterwards, though the terminal's own context goes on.
func TestAPodIsNotMadeForAYesThatIsOver(t *testing.T) {
	config := nodeShellProvider(t, nil)
	image, namespace := nodeShellConfig(&types.PluginContext{PluginConfig: config}, "kind")
	key := nodewait.Key{Connection: "kind", Terminal: "over"}
	pending, ok := nodewait.Expect(key)
	require.True(t, ok)
	defer pending.Release()
	yes, sent := writeoutcome.Watch(t.Context())
	go confirm(yes, key, nodewait.Start{Image: image, Namespace: namespace})
	kube := fake.NewSimpleClientset(workerNode(corev1.ConditionTrue))
	kube.PrependReactor("get", "nodes", func(clienttesting.Action) (bool, runtime.Object, error) {
		assert.True(t, resourcev2.IsWriteRefused(sent.Prove(context.DeadlineExceeded, false)), "nothing was sent yet")
		return false, nil, nil
	})

	_ = runNodeShell(t.Context(), &types.PluginContext{Context: t.Context(), PluginConfig: config}, &clients.ClientSet{KubeClient: kube}, "kind", "worker-1", nodeUID, pending, nil, attachedTab(), func() {}) // No terminal is there to hear why.

	assert.Empty(t, changes(kube))
}

// A Pod that was asked for is of the action that carried the yes.
func TestThePodOfAShellIsAWriteOfItsYes(t *testing.T) {
	config := nodeShellProvider(t, nil)
	image, namespace := nodeShellConfig(&types.PluginContext{PluginConfig: config}, "kind")
	key := nodewait.Key{Connection: "kind", Terminal: "counted"}
	pending, ok := nodewait.Expect(key)
	require.True(t, ok)
	defer pending.Release()
	yes, sent := writeoutcome.Watch(t.Context())
	go confirm(yes, key, nodewait.Start{Image: image, Namespace: namespace})
	kube := fake.NewSimpleClientset(workerNode(corev1.ConditionTrue))
	kube.PrependReactor("create", "pods", func(clienttesting.Action) (bool, runtime.Object, error) {
		assert.False(t, resourcev2.IsWriteRefused(sent.Prove(context.DeadlineExceeded, false)), "the Pod may be made by now")
		return true, nil, apierrors.NewForbidden(corev1.Resource("pods"), "x", errors.New("no"))
	})

	require.NoError(t, runNodeShell(t.Context(), &types.PluginContext{Context: t.Context(), PluginConfig: config}, &clients.ClientSet{KubeClient: kube}, "kind", "worker-1", nodeUID, pending, nil, attachedTab(), func() {}))
}

// The create was given up while it was on its way, and the Pod is made after the first delete found none. It is privileged, so
// it is looked for until it is gone, and the terminal does not say that nothing was started.
func TestAPodThatIsMadeAfterItsCreateWasGivenUpIsDeleted(t *testing.T) {
	defer func(was time.Duration) { lostPodPause = was }(lostPodPause)
	lostPodPause = time.Millisecond
	for name, end := range map[string]string{"the yes ran out": "yes", "the answer was cut": "cut", "the terminal closes": "tab", "the connection ends": "connection"} {
		t.Run(name, func(t *testing.T) {
			records(t)
			config := nodeShellProvider(t, customShell)
			key := nodewait.Key{Connection: "kind", Terminal: "lost-" + end}
			pending, ok := nodewait.Expect(key)
			require.True(t, ok)
			defer pending.Release()
			generation, retire := context.WithCancel(t.Context())
			defer retire()
			tab, closeTab := context.WithCancel(t.Context())
			defer closeTab()
			yes, runOut := context.WithCancel(t.Context())
			defer runOut()
			var deletes atomic.Int32
			var late *corev1.Pod
			kube := fake.NewSimpleClientset(workerNode(corev1.ConditionTrue))
			kube.PrependReactor("create", "pods", func(action clienttesting.Action) (bool, runtime.Object, error) {
				late = action.(clienttesting.CreateAction).GetObject().(*corev1.Pod)
				if stop := map[string]func(){"yes": runOut, "tab": closeTab, "connection": retire}[end]; stop != nil {
					stop()
				}
				return true, nil, errors.New("EOF")
			})
			kube.PrependReactor("delete", "pods", func(clienttesting.Action) (bool, runtime.Object, error) {
				if deletes.Add(1) == 3 {
					assert.NoError(t, kube.Tracker().Create(corev1.SchemeGroupVersion.WithResource("pods"), late, "omniview-shell"))
				}
				return false, nil, nil
			})
			answer := make(chan error, 1)
			go func() {
				_, err := nodewait.Confirm(yes, key, nodewait.Start{Image: "alpine:3.22", Namespace: "omniview-shell"})
				answer <- err
			}()
			r, w, err := os.Pipe()
			require.NoError(t, err)

			require.NoError(t, runNodeShell(generation, &types.PluginContext{Context: tab, PluginConfig: config}, &clients.ClientSet{KubeClient: kube}, "kind", "worker-1", nodeUID, pending, w, attachedTab(), func() {}))

			require.NoError(t, w.Close())
			shown, err := io.ReadAll(r)
			require.NoError(t, err)
			assert.Contains(t, string(shown), "May have started · "+late.Name+" · omniview-shell")
			assert.NotContains(t, string(shown), "Not started")
			assert.NotContains(t, string(shown), "No Node shell was started")
			assert.NotContains(t, string(shown), "Did not start")
			FinishNodeShells(t.Context())
			assert.Empty(t, podNames(t, kube))
			assert.GreaterOrEqual(t, deletes.Load(), int32(3))
			assert.Empty(t, recordedNames(t))
			if end == "cut" {
				assert.ErrorIs(t, <-answer, nodewait.ErrUnsure, "the action does not say that nothing was started")
			}
		})
	}
}

// After some minutes the person is told that a Pod may be left. The search goes on while the connection does, and takes the word back.
func TestALostPodIsToldAfterAWhileAndTheAlertGoesWithIt(t *testing.T) {
	for name, tc := range map[string]struct{ comes, stopped, stopsInACall bool }{
		"it comes late": {comes: true}, "it never comes": {}, "the connection stops": {stopped: true}, "the connection stops during a delete": {stopped: true, stopsInACall: true},
	} {
		t.Run(name, func(t *testing.T) {
			defer func(pause, told, last time.Duration) { lostPodPause, lostPodFor, lostRecordFor = pause, told, last }(lostPodPause, lostPodFor, lostRecordFor)
			lostPodPause, lostPodFor, lostRecordFor = time.Millisecond, 5*time.Millisecond, 100*time.Millisecond
			records(t)
			late := make(chan *corev1.Pod, 1)
			kube := fake.NewSimpleClientset(workerNode(corev1.ConditionTrue))
			native := &clients.ClientSet{KubeClient: kube}
			lease, end := context.WithCancel(t.Context()) // it ends with the shell, and the connection stays
			defer end()
			var told atomic.Bool
			said, before := &raised{onAlert: func() {
				<-lease.Done()
				told.Store(true)
				if tc.comes {
					assert.NoError(t, kube.Tracker().Create(corev1.SchemeGroupVersion.WithResource("pods"), <-late, "omniview-shell"))
				}
			}}, alerts
			alerts = said
			defer func() { alerts = before }()
			kube.PrependReactor("create", "pods", func(action clienttesting.Action) (bool, runtime.Object, error) {
				late <- action.(clienttesting.CreateAction).GetObject().(*corev1.Pod)
				if tc.stopped && !tc.stopsInACall {
					native.ShutdownInformers()
					end()
				}
				return true, nil, errors.New("EOF")
			})
			var after atomic.Int32 // the deletes that began after the person was told
			kube.PrependReactor("delete", "pods", func(clienttesting.Action) (bool, runtime.Object, error) {
				if told.Load() && after.Add(1) == 1 && tc.stopsInACall {
					native.ShutdownInformers()
				}
				return false, nil, nil
			})
			key := nodewait.Key{Connection: "kind", Terminal: "late-" + name}
			pending, ok := nodewait.Expect(key)
			require.True(t, ok)
			defer pending.Release()
			go func() {
				_, _ = nodewait.Confirm(t.Context(), key, nodewait.Start{Image: "alpine:3.22", Namespace: "omniview-shell"})
			}()
			_, w, err := os.Pipe()
			require.NoError(t, err)
			defer func() { _ = w.Close() }()

			require.NoError(t, runNodeShell(lease, &types.PluginContext{Context: t.Context(), PluginConfig: nodeShellProvider(t, customShell)}, native, "kind", "worker-1", nodeUID, pending, w, attachedTab(), func() {}))
			end()
			FinishNodeShells(t.Context())

			liveShells.Range(func(name, _ any) bool { t.Errorf("%v is still looked for", name); return true })
			require.Len(t, said.alerts, 1)
			assert.Equal(t, "A Node shell's Pod may be left on node worker-1", said.alerts[0].Presentation.Title)
			assert.Equal(t, "It ends by itself.", said.alerts[0].Presentation.Message)
			assert.Empty(t, podNames(t, kube))
			if tc.stopped {
				assert.Len(t, recordedNames(t), 1, "the next connect looks again")
				assert.Empty(t, said.resolved)
				assert.Equal(t, map[bool]int32{false: 0, true: 1}[tc.stopsInACall], after.Load(), "it stops with the connection")
				return
			}
			assert.Empty(t, recordedNames(t))
			assert.Equal(t, []string{said.alerts[0].Key}, said.resolved)
		})
	}
}

// The Pod ends itself where no shell came, and the shell says that it is there before anything else.
func TestTheShellMarksItsPodSoThatItDoesNotEnd(t *testing.T) {
	if _, err := osexec.LookPath("bash"); err != nil {
		t.Skip("no bash")
	}
	mark := filepath.Join(t.TempDir(), "mark")
	bash, err := osexec.LookPath("bash")
	require.NoError(t, err)
	waits := func(mark string) *osexec.Cmd {
		run := osexec.Command(bash, "-c", strings.ReplaceAll(nodeShellWaits(mark, 1), "exec /bin/bash", "exec echo stays"))
		run.Env = []string{"PATH=/of/the/image"}
		return run
	}
	out, err := waits(mark).CombinedOutput()
	require.NoError(t, err)
	assert.Empty(t, string(out), "nobody came")

	argv := nodeShellArgv(mark)
	argv[2] = strings.Replace(argv[2], podShellScript, "echo opened", 1)
	out, err = osexec.Command(argv[0], argv[1:]...).CombinedOutput()
	require.NoError(t, err)
	assert.Equal(t, "opened\n", string(out))
	out, err = waits(mark).CombinedOutput()
	require.NoError(t, err)
	assert.Equal(t, "stays\n", string(out))
	assert.NoFileExists(t, mark)

	// A node that lets nobody write there has its shell as before, and the Pod does not end itself.
	nowhere := filepath.Join(t.TempDir(), "no folder", "mark")
	argv = nodeShellArgv(nowhere)
	argv[2] = strings.Replace(argv[2], podShellScript, "echo opened", 1)
	out, err = osexec.Command(argv[0], argv[1:]...).CombinedOutput()
	require.NoError(t, err)
	assert.Equal(t, "opened\n", string(out))
	out, err = waits(nowhere).CombinedOutput()
	require.NoError(t, err)
	assert.Equal(t, "stays\n", string(out))
}

// A server that gave up on its store answers 500, and the store can still take the Pod after that.
func TestAPodThatIsStoredAfterA500IsDeleted(t *testing.T) {
	for _, says := range []string{"etcdserver: request timed out", "failed calling webhook"} {
		t.Run(says, func(t *testing.T) {
			defer func(was time.Duration) { lostPodPause = was }(lostPodPause)
			lostPodPause = time.Millisecond
			records(t)
			var deletes atomic.Int32
			var late *corev1.Pod
			kube := fake.NewSimpleClientset(workerNode(corev1.ConditionTrue))
			kube.PrependReactor("create", "pods", func(action clienttesting.Action) (bool, runtime.Object, error) {
				late = action.(clienttesting.CreateAction).GetObject().(*corev1.Pod)
				return true, nil, apierrors.NewInternalError(errors.New(says))
			})
			kube.PrependReactor("delete", "pods", func(clienttesting.Action) (bool, runtime.Object, error) {
				if deletes.Add(1) == 2 {
					assert.NoError(t, kube.Tracker().Create(corev1.SchemeGroupVersion.WithResource("pods"), late, "kube-system"))
				}
				return false, nil, nil
			})
			lines, err := told(t, &clients.ClientSet{KubeClient: kube}, nil, false)
			require.NoError(t, err)
			assert.True(t, strings.HasPrefix(lines[0], "May have started · "), lines[0])
			FinishNodeShells(t.Context())
			assert.Empty(t, podNames(t, kube))
			assert.Empty(t, recordedNames(t))
		})
	}
}

// Who may not delete Pods is answered "forbidden" also for one that is not there. Nothing is called left before it was seen.
func TestALostPodThatMayNotBeDeletedIsCalledLeftOnceItIsThere(t *testing.T) {
	for _, comes := range []bool{false, true} {
		t.Run(strconv.FormatBool(comes), func(t *testing.T) {
			defer func(pause, told, last time.Duration) { lostPodPause, lostPodFor, lostRecordFor = pause, told, last }(lostPodPause, lostPodFor, lostRecordFor)
			lostPodPause, lostPodFor, lostRecordFor = time.Millisecond, 50*time.Millisecond, 60*time.Millisecond
			records(t)
			said, before := &raised{}, alerts
			alerts = said
			defer func() { alerts = before }()
			var late *corev1.Pod
			var deletes atomic.Int32
			kube := fake.NewSimpleClientset(workerNode(corev1.ConditionTrue))
			kube.PrependReactor("create", "pods", func(action clienttesting.Action) (bool, runtime.Object, error) {
				late = action.(clienttesting.CreateAction).GetObject().(*corev1.Pod)
				return true, nil, errors.New("EOF")
			})
			kube.PrependReactor("delete", "pods", func(clienttesting.Action) (bool, runtime.Object, error) {
				if deletes.Add(1) == 2 && comes {
					assert.NoError(t, kube.Tracker().Create(corev1.SchemeGroupVersion.WithResource("pods"), late, "kube-system"))
				}
				return true, nil, apierrors.NewForbidden(corev1.Resource("pods"), "p", errors.New("no"))
			})
			lines, err := told(t, &clients.ClientSet{KubeClient: kube}, nil, false)
			require.NoError(t, err)
			assert.NotContains(t, strings.Join(lines, "\n"), "left running")
			assert.Contains(t, lines[1], "Not known whether a Pod is left on worker-1 · remove it with: kubectl delete pod "+late.Name)
			FinishNodeShells(t.Context())
			require.Len(t, said.alerts, 1)
			assert.Equal(t, map[bool]string{false: "A Node shell's Pod may be left on node worker-1", true: "Privileged Pod left on node worker-1"}[comes], said.alerts[0].Presentation.Title)
			assert.Len(t, recordedNames(t), map[bool]int{false: 0, true: 1}[comes], "one that never came is no Pod to remember")
		})
	}
}
