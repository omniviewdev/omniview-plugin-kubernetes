package exec

import (
	"context"
	"os"
	osexec "os/exec"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/tools/clientcmd"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/omniviewdev/plugin-sdk/pkg/v1/exec"
	"github.com/omniviewdev/plugin-sdk/pkg/v1/exec/exectest"
)

type leaseStub struct{}

func (leaseStub) WithConnection(ctx context.Context, route resourcev2.AccessRoute, use func(context.Context, types.Connection) error) error {
	return use(ctx, types.Connection{ID: route.Connection})
}

// It runs only where OMNIVIEW_PROOF_KUBECONFIG names a kind cluster (never one that matters) and OMNIVIEW_PROOF_NODE one of its nodes.
// The shells open through the SDK's exec manager on the clients a lease would hold, and the Pods are read back with kubectl.
func TestNodeShellOnACluster(t *testing.T) {
	kubeconfig, node := os.Getenv("OMNIVIEW_PROOF_KUBECONFIG"), os.Getenv("OMNIVIEW_PROOF_NODE")
	if kubeconfig == "" || node == "" {
		t.Skip("OMNIVIEW_PROOF_KUBECONFIG and OMNIVIEW_PROOF_NODE name no cluster and node")
	}
	config, err := clientcmd.BuildConfigFromFlags("", kubeconfig)
	require.NoError(t, err)
	kube, err := kubernetes.NewForConfig(config)
	require.NoError(t, err)
	kubectl := func(args ...string) string {
		out, err := osexec.Command("kubectl", append([]string{"--kubeconfig", kubeconfig}, args...)...).CombinedOutput()
		require.NoError(t, err, string(out))
		return strings.TrimSpace(string(out))
	}
	pods := func(namespace string) string {
		return kubectl("get", "pods", "-n", namespace, "-l", nodeShellLabel+"=true", "-o", `jsonpath={range .items[*]}{.metadata.namespace} {.spec.containers[0].image} {.spec.nodeName} {.spec.activeDeadlineSeconds} {.spec.automountServiceAccountToken} {.status.phase}{"\n"}{end}`)
	}

	provider, output, input := nodeShellProvider(t, nil), exectest.NewRecordingOutput(), make(chan exec.StreamInput)
	handler := nodeExecHandler(func(ctx context.Context, _ resourcev2.AccessRoute, use func(context.Context, *clients.ClientSet) error) error {
		return use(ctx, &clients.ClientSet{Clientset: kube, KubeClient: kube, StreamingClientset: kube, RESTConfig: config})
	})
	manager := exec.NewManager(exec.ManagerConfig{Handlers: map[string]exec.Handler{handler.ID(): handler}, Settings: provider, Sink: output})
	manager.BindConnectionContextProvider(leaseStub{})
	t.Cleanup(manager.Close)
	_, err = manager.Stream(t.Context(), input)
	require.NoError(t, err)
	pc := &types.PluginContext{Context: t.Context(), Connection: &types.Connection{ID: "kind"}}
	open := func(id string) (*exec.Session, error) {
		return manager.CreateResourceSession(pc, exec.SessionOptions{ID: id, ResourcePlugin: handler.Plugin, ResourceKey: handler.Resource, Command: handler.DefaultCommand,
			Route: &resourcev2.AccessRoute{Connection: "kind"}, ResourceData: execResourceData(t, map[string]interface{}{"metadata": map[string]interface{}{"name": node}})})
	}
	if namespace := os.Getenv("OMNIVIEW_NODE_SHELL_ORPHAN"); namespace != "" { // the plugin that the last step kills
		require.NoError(t, provider.SetSettings(map[string]any{nodeShellNamespaceID: namespace}))
		_, err = open("orphan")
		require.NoError(t, err)
		time.Sleep(time.Hour)
	}
	kubectl("create", "namespace", "omniview-shell")
	t.Cleanup(func() { kubectl("delete", "namespace", "omniview-shell", "--wait=false") })

	session, err := open("defaults") // kube-system and busybox:1.37.0, which nobody set
	require.NoError(t, err)
	_, _, err = manager.AttachSession(pc, session.ID) // output reaches the sink only while the host is attached
	require.NoError(t, err)
	assert.Equal(t, "kube-system busybox:1.37.0 "+node+" 14400 false Running", pods("kube-system"))
	t.Log("spec as stored:", kubectl("get", "pods", "-n", "kube-system", "-l", nodeShellLabel+"=true", "-o", "jsonpath={.items[0].spec}"))
	require.NoError(t, manager.ResizeSession(nil, session.ID, 31, 97))
	input <- exec.StreamInput{SessionID: session.ID, Data: []byte("stty size\n")}
	require.Eventually(t, func() bool { return strings.Contains(string(output.AllData()), "31 97\r\n") }, 20*time.Second, 100*time.Millisecond, "the remote tty did not take the size")
	require.NoError(t, manager.CloseSession(pc, session.ID)) // the tab closes
	require.Eventually(t, func() bool { return pods("kube-system") == "" }, 30*time.Second, 500*time.Millisecond)

	require.NoError(t, provider.SetSettings(map[string]any{nodeShellImageID: "alpine:3.22", nodeShellNamespaceID: "omniview-shell"}))
	session, err = open("configured")
	require.NoError(t, err)
	assert.Equal(t, "omniview-shell alpine:3.22 "+node+" 14400 false Running", pods("omniview-shell"))
	assert.Empty(t, pods("kube-system"))
	input <- exec.StreamInput{SessionID: session.ID, Data: []byte("exit\n")} // the shell ends by itself
	require.Eventually(t, func() bool {
		_, err := manager.GetSession(pc, session.ID)
		return err != nil && pods("omniview-shell") == ""
	}, 30*time.Second, 500*time.Millisecond)

	require.NoError(t, provider.SetSettings(map[string]any{nodeShellNamespaceID: "no-such-namespace"}))
	_, err = open("no namespace")
	require.Error(t, err)
	t.Log("missing namespace:", err)

	kubectl("create", "namespace", "psa-baseline")
	kubectl("label", "namespace", "psa-baseline", "pod-security.kubernetes.io/enforce=baseline")
	t.Cleanup(func() { kubectl("delete", "namespace", "psa-baseline", "--wait=false") })
	require.NoError(t, provider.SetSettings(map[string]any{nodeShellNamespaceID: "psa-baseline"}))
	_, err = open("policy")
	require.Error(t, err)
	t.Log("policy refusal:", err)
	assert.Empty(t, pods("psa-baseline"))
	require.NoError(t, provider.SetSettings(map[string]any{nodeShellNamespaceID: "omniview-shell", nodeShellImageID: "registry.invalid/busybox:1.37.0"}))
	_, err = open("image") // the plugin's own 60 s wait: it ends in an error, and the Pod is deleted
	require.Error(t, err)
	t.Log("image not pulled:", err)
	assert.Empty(t, pods("omniview-shell"))
	require.NoError(t, provider.SetSettings(map[string]any{nodeShellImageID: debugPodImage}))

	// A client killed mid-session leaves its Pod running, bounded by the deadline; a start sweeps it only once it has ended.
	require.NoError(t, provider.SetSettings(map[string]any{nodeShellNamespaceID: "omniview-shell"}))
	child := osexec.Command(os.Args[0], "-test.run=^TestNodeShellOnACluster$")
	child.Env = append(os.Environ(), "OMNIVIEW_NODE_SHELL_ORPHAN=omniview-shell")
	require.NoError(t, child.Start())
	require.Eventually(t, func() bool { return strings.HasSuffix(pods("omniview-shell"), "Running") }, 60*time.Second, 500*time.Millisecond)
	require.NoError(t, child.Process.Kill())
	_ = child.Wait()
	orphan := kubectl("get", "pods", "-n", "omniview-shell", "-o", "name")
	t.Log("after the kill:", pods("omniview-shell"))
	_, err = open("live") // another window's start leaves the running Pod of the dead plugin
	require.NoError(t, err)
	assert.Equal(t, 2, strings.Count(pods("omniview-shell"), "Running"), pods("omniview-shell"))
	kubectl("patch", orphan, "-n", "omniview-shell", "-p", `{"spec":{"activeDeadlineSeconds":5}}`) // the deadline, come early
	ended := func() string {
		return kubectl("get", orphan, "-n", "omniview-shell", "-o", "jsonpath={.status.phase} {.status.reason}")
	}
	require.Eventually(t, func() bool { return ended() == "Failed DeadlineExceeded" }, 60*time.Second, time.Second)
	_, err = open("next") // this start sweeps the ended Pod, and not the one of the shell that runs
	require.NoError(t, err)
	assert.NotContains(t, kubectl("get", "pods", "-n", "omniview-shell", "-o", "name"), orphan)
	assert.Equal(t, 2, strings.Count(pods("omniview-shell"), "Running"), pods("omniview-shell"))
}
