package exec

import (
	"cmp"
	"context"
	"fmt"
	"os"
	osexec "os/exec"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/omniviewdev/plugin-sdk/pkg/v1/exec"
	"github.com/omniviewdev/plugin-sdk/pkg/v1/exec/exectest"
	"github.com/omniviewdev/plugin-sdk/settings"
)

type leaseStub struct{}

func (leaseStub) WithConnection(ctx context.Context, route resourcev2.AccessRoute, use func(context.Context, types.Connection) error) error {
	return use(ctx, types.Connection{ID: route.Connection})
}

// clusterProof opens Node shells as the host does, through the SDK's exec manager on the clients a lease would hold, and reads the Pods back with kubectl.
// It runs only where OMNIVIEW_PROOF_KUBECONFIG names a kind cluster (never one that matters) and OMNIVIEW_PROOF_NODE one of its nodes.
type clusterProof struct {
	t                *testing.T
	kubeconfig, node string
	admin, as        *rest.Config // as is who the next shells run as
	kube             *kubernetes.Clientset
	provider         settings.Provider
	handler          exec.Handler
	manager          *exec.Manager
	output           *exectest.RecordingOutput
	input            chan exec.StreamInput
	pc               *types.PluginContext
}

func newClusterProof(t *testing.T) *clusterProof {
	c := &clusterProof{t: t, kubeconfig: os.Getenv("OMNIVIEW_PROOF_KUBECONFIG"), node: os.Getenv("OMNIVIEW_PROOF_NODE"),
		provider: nodeShellProvider(t, nil), output: exectest.NewRecordingOutput(), input: make(chan exec.StreamInput)}
	if c.kubeconfig == "" || c.node == "" {
		t.Skip("OMNIVIEW_PROOF_KUBECONFIG and OMNIVIEW_PROOF_NODE name no cluster and node")
	}
	var err error
	c.admin, err = clientcmd.BuildConfigFromFlags("", c.kubeconfig)
	require.NoError(t, err)
	c.as = c.admin
	c.kube, err = kubernetes.NewForConfig(c.admin)
	require.NoError(t, err)
	c.handler = nodeExecHandler(func(ctx context.Context, _ resourcev2.AccessRoute, use func(context.Context, *clients.ClientSet) error) error {
		kube, err := kubernetes.NewForConfig(c.as)
		if err != nil {
			return err
		}
		return use(ctx, &clients.ClientSet{Clientset: kube, KubeClient: kube, StreamingClientset: kube, RESTConfig: c.as})
	})
	c.manager = exec.NewManager(exec.ManagerConfig{Handlers: map[string]exec.Handler{c.handler.ID(): c.handler}, Settings: c.provider, Sink: c.output})
	c.manager.BindConnectionContextProvider(leaseStub{})
	t.Cleanup(c.manager.Close)
	_, err = c.manager.Stream(t.Context(), c.input)
	require.NoError(t, err)
	c.pc = &types.PluginContext{Context: t.Context(), Connection: &types.Connection{ID: "kind"}}
	return c
}

func (c *clusterProof) kubectl(args ...string) string {
	out, err := osexec.Command("kubectl", append([]string{"--kubeconfig", c.kubeconfig}, args...)...).CombinedOutput()
	require.NoError(c.t, err, string(out))
	return strings.TrimSpace(string(out))
}

func (c *clusterProof) pods(namespace string) string {
	return c.kubectl("get", "pods", "-n", namespace, "-l", nodeShellLabel+"=true", "-o", `jsonpath={range .items[*]}{.metadata.namespace} {.spec.containers[0].image} {.spec.nodeName} {.spec.activeDeadlineSeconds} {.spec.automountServiceAccountToken} {.status.phase}{"\n"}{end}`)
}

// open is what the host does for a tab: create the session, attach in the same call and find it live, then send the first size of the tab's fit.
func (c *clusterProof) open(id, node string) *exec.Session {
	session, err := c.manager.CreateResourceSession(c.pc, exec.SessionOptions{ID: id, ResourcePlugin: c.handler.Plugin, ResourceKey: c.handler.Resource, Command: c.handler.DefaultCommand,
		Route: &resourcev2.AccessRoute{Connection: "kind"}, ResourceData: execResourceData(c.t, map[string]interface{}{"metadata": map[string]interface{}{"name": node}})})
	require.NoError(c.t, err)
	for _, step := range []func() error{
		func() error { _, _, err := c.manager.AttachSession(c.pc, id); return err },
		func() error { _, err := c.manager.GetSession(c.pc, id); return err },
		func() error { return c.manager.ResizeSession(nil, id, 24, 80) },
	} {
		require.NoError(c.t, step())
	}
	return session
}

// shown is what the terminal of the session was shown.
func (c *clusterProof) shown(id string) (text string) {
	for _, out := range c.output.Outputs() {
		if out.SessionID == id && out.Signal == exec.StreamSignalNone {
			text += string(out.Data)
		}
	}
	return text
}

func (c *clusterProof) ended(id string) bool {
	_, err := c.manager.GetSession(c.pc, id)
	return err != nil
}

// identity is a service account of omniview-shell that may do these verbs on pods and pods/exec, and nothing else, as the config of a client.
func (c *clusterProof) identity(verbs ...string) *rest.Config {
	name := "sa-" + strings.Join(verbs, "-")
	c.kubectl("create", "serviceaccount", name, "-n", "omniview-shell")
	c.kubectl("create", "role", name, "-n", "omniview-shell", "--verb="+strings.Join(verbs, ","), "--resource=pods", "--resource=pods/exec")
	c.kubectl("create", "rolebinding", name, "-n", "omniview-shell", "--role="+name, "--serviceaccount=omniview-shell:"+name)
	config := rest.CopyConfig(c.admin)
	config.CertData, config.KeyData, config.CertFile, config.KeyFile = nil, nil, "", ""
	config.BearerToken = c.kubectl("create", "token", name, "-n", "omniview-shell")
	return config
}

func (c *clusterProof) namespaces(names ...string) {
	for _, name := range names {
		c.kubectl("create", "namespace", name)
		c.t.Cleanup(func() { c.kubectl("delete", "namespace", name, "--wait=true") }) // the next test creates it again
	}
}

func TestNodeShellOnACluster(t *testing.T) {
	c := newClusterProof(t)
	if namespace := os.Getenv("OMNIVIEW_NODE_SHELL_ORPHAN"); namespace != "" { // the plugin that the last step kills
		require.NoError(t, c.provider.SetSettings(map[string]any{nodeShellNamespaceID: namespace}))
		c.open("orphan", c.node)
		time.Sleep(time.Hour)
	}
	c.namespaces("omniview-shell")
	runs := func(namespace string, count int) func() bool {
		return func() bool { return strings.Count(c.pods(namespace), "Running") == count }
	}

	session := c.open("defaults", c.node) // kube-system and busybox:1.37.0, which nobody set
	require.Eventually(t, func() bool {
		return c.pods("kube-system") == "kube-system busybox:1.37.0 "+c.node+" 14400 false Running"
	}, 60*time.Second, 500*time.Millisecond)
	assert.Regexp(t, `^omniview-node-shell-[0-9a-f]{8} · kube-system · busybox:1.37.0\r\n`, c.shown(session.ID), "the first line names the Pod, namespace and image")
	t.Log("spec as stored:", c.kubectl("get", "pods", "-n", "kube-system", "-l", nodeShellLabel+"=true", "-o", "jsonpath={.items[0].spec}"))
	require.NoError(t, c.manager.ResizeSession(nil, session.ID, 31, 97))
	c.input <- exec.StreamInput{SessionID: session.ID, Data: []byte("stty size\n")}
	require.Eventually(t, func() bool { return strings.Contains(c.shown(session.ID), "31 97\r\n") }, 20*time.Second, 100*time.Millisecond, "the remote tty did not take the size")
	require.NoError(t, c.manager.CloseSession(c.pc, session.ID)) // the tab closes
	require.Eventually(t, func() bool { return c.pods("kube-system") == "" }, 30*time.Second, 500*time.Millisecond)

	require.NoError(t, c.provider.SetSettings(map[string]any{nodeShellImageID: "alpine:3.22", nodeShellNamespaceID: "omniview-shell"}))
	session = c.open("configured", c.node)
	require.Eventually(t, func() bool {
		return c.pods("omniview-shell") == "omniview-shell alpine:3.22 "+c.node+" 14400 false Running"
	}, 60*time.Second, 500*time.Millisecond)
	assert.Empty(t, c.pods("kube-system"))
	c.input <- exec.StreamInput{SessionID: session.ID, Data: []byte("exit\n")} // the shell ends by itself
	require.Eventually(t, func() bool { return c.ended(session.ID) && c.pods("omniview-shell") == "" }, 30*time.Second, 500*time.Millisecond)

	// A client killed mid-session leaves its Pod running, bounded by the deadline; a start sweeps it only once it has ended.
	require.NoError(t, c.provider.SetSettings(map[string]any{nodeShellImageID: debugPodImage, nodeShellNamespaceID: "omniview-shell"}))
	child := osexec.Command(os.Args[0], "-test.run=^TestNodeShellOnACluster$")
	child.Env = append(os.Environ(), "OMNIVIEW_NODE_SHELL_ORPHAN=omniview-shell")
	require.NoError(t, child.Start())
	require.Eventually(t, func() bool { return strings.HasSuffix(c.pods("omniview-shell"), "Running") }, 60*time.Second, 500*time.Millisecond)
	require.NoError(t, child.Process.Kill())
	_ = child.Wait()
	orphan := c.kubectl("get", "pods", "-n", "omniview-shell", "-o", "name")
	t.Log("after the kill:", c.pods("omniview-shell"))
	c.open("live", c.node) // another window's start leaves the running Pod of the dead plugin
	require.Eventually(t, runs("omniview-shell", 2), 60*time.Second, 500*time.Millisecond, c.pods("omniview-shell"))
	c.kubectl("patch", orphan, "-n", "omniview-shell", "-p", `{"spec":{"activeDeadlineSeconds":5}}`) // the deadline, come early
	require.Eventually(t, func() bool {
		return c.kubectl("get", orphan, "-n", "omniview-shell", "-o", "jsonpath={.status.phase} {.status.reason}") == "Failed DeadlineExceeded"
	}, 60*time.Second, time.Second)
	c.open("next", c.node) // this start sweeps the ended Pod, and not the one of the shell that runs
	require.Eventually(t, func() bool {
		return !strings.Contains(c.kubectl("get", "pods", "-n", "omniview-shell", "-o", "name"), orphan)
	}, 60*time.Second, 500*time.Millisecond)
	require.Eventually(t, runs("omniview-shell", 2), 60*time.Second, 500*time.Millisecond, c.pods("omniview-shell"))
}

// A start that fails ends in one label in the terminal as soon as the cluster says it: no error for the host to show as "could not start", no wait
// of 60 s, no Pod left. The time to the label is logged.
func TestNodeShellFailuresOnACluster(t *testing.T) {
	c := newClusterProof(t)
	c.namespaces("omniview-shell", "psa-baseline")
	c.kubectl("label", "namespace", "psa-baseline", "pod-security.kubernetes.io/enforce=baseline")
	noCreate := c.identity("get", "list", "delete")

	for _, tc := range []struct {
		name, image, namespace, node, want string
		as                                 *rest.Config
	}{
		{"image not pulled", "registry.invalid/busybox:1.37.0", "omniview-shell", c.node, "Image not pulled · registry.invalid/busybox:1.37.0", nil},
		{"policy", debugPodImage, "psa-baseline", c.node, "Blocked by policy · psa-baseline", nil},
		{"no namespace", debugPodImage, "no-such-namespace", c.node, "No namespace · no-such-namespace", nil},
		{"rbac without create", debugPodImage, "omniview-shell", c.node, "Not allowed · pods in omniview-shell", noCreate},
		{"no such node", debugPodImage, "omniview-shell", "no-such-node", "No such node · no-such-node", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			require.NoError(t, c.provider.SetSettings(map[string]any{nodeShellImageID: tc.image, nodeShellNamespaceID: tc.namespace}))
			c.as = cmp.Or(tc.as, c.admin)
			began, id := time.Now(), "failure-"+strings.ReplaceAll(tc.name, " ", "-")
			c.open(id, tc.node)
			require.Eventually(t, func() bool { return strings.Contains(c.shown(id), "\r\n"+tc.want+"\r\n") }, 15*time.Second, 20*time.Millisecond, c.shown(id))
			took := time.Since(began)
			t.Logf("%q after %s", tc.want, took.Round(10*time.Millisecond))
			assert.Less(t, took, 10*time.Second)
			require.Eventually(t, func() bool { return c.ended(id) && c.pods(tc.namespace) == "" }, 30*time.Second, 200*time.Millisecond)
			assert.NotContains(t, c.shown(id), "could not start")
		})
	}

	// A node whose /bin/bash is gone: the runtime's own hook is a bash script, which is pointed at the moved copy, or no container could start.
	t.Run("no bash", func(t *testing.T) {
		onNode := func(script string) {
			out, err := osexec.Command("docker", "exec", c.node, "sh", "-c", script).CombinedOutput()
			require.NoError(t, err, string(out))
		}
		onNode(`cp /kind/bin/mount-product-files.sh /tmp/hook.orig && sed -i '1s|.*|#!/usr/bin/bash.off|' /kind/bin/mount-product-files.sh && mv /usr/bin/bash /usr/bin/bash.off`)
		t.Cleanup(func() {
			onNode(`mv /usr/bin/bash.off /usr/bin/bash; cat /tmp/hook.orig > /kind/bin/mount-product-files.sh`)
		})
		require.NoError(t, c.provider.SetSettings(map[string]any{nodeShellImageID: debugPodImage, nodeShellNamespaceID: "omniview-shell"}))
		c.as = c.admin
		began := time.Now()
		c.open("no-bash", c.node)
		require.Eventually(t, func() bool { return strings.Contains(c.shown("no-bash"), "\r\nNo /bin/bash on node\r\n") }, 15*time.Second, 20*time.Millisecond, c.shown("no-bash"))
		t.Logf("%q after %s", "No /bin/bash on node", time.Since(began).Round(10*time.Millisecond))
		require.Eventually(t, func() bool { return c.ended("no-bash") && c.pods("omniview-shell") == "" }, 30*time.Second, 200*time.Millisecond)
	})

	// A shell that works, whose Pod cannot be deleted: the terminal says it is left, and the Pod is the person's to delete.
	t.Run("rbac without delete", func(t *testing.T) {
		require.NoError(t, c.provider.SetSettings(map[string]any{nodeShellImageID: debugPodImage, nodeShellNamespaceID: "omniview-shell"}))
		c.as = c.identity("create", "get", "list")
		c.open("no-delete", c.node)
		c.input <- exec.StreamInput{SessionID: "no-delete", Data: []byte("echo it-works\n")}
		require.Eventually(t, func() bool { return strings.Contains(c.shown("no-delete"), "it-works\r\n") }, 60*time.Second, 100*time.Millisecond, c.shown("no-delete"))
		c.input <- exec.StreamInput{SessionID: "no-delete", Data: []byte("exit\n")}
		left := regexp.MustCompile(`\r\nPod left running · (omniview-node-shell-[0-9a-f]{8}) · omniview-shell\r\n`)
		require.Eventually(t, func() bool { return left.MatchString(c.shown("no-delete")) }, 30*time.Second, 100*time.Millisecond, c.shown("no-delete"))
		pod := left.FindStringSubmatch(c.shown("no-delete"))[1]
		assert.Equal(t, "pod/"+pod, c.kubectl("get", "pod", pod, "-n", "omniview-shell", "-o", "name"), "the Pod is left")
		c.kubectl("delete", "pod", pod, "-n", "omniview-shell", "--grace-period=0", "--force")
		assert.Empty(t, c.pods("omniview-shell"))
	})

	// A shell that works and loses its Pod is no start that failed: the stream's error ends it, and no label is told.
	t.Run("killed mid-shell", func(t *testing.T) {
		require.NoError(t, c.provider.SetSettings(map[string]any{nodeShellImageID: debugPodImage, nodeShellNamespaceID: "omniview-shell"}))
		c.as = c.admin
		c.open("killed", c.node)
		c.input <- exec.StreamInput{SessionID: "killed", Data: []byte("echo it-works\n")}
		require.Eventually(t, func() bool { return strings.Contains(c.shown("killed"), "it-works\r\n") }, 60*time.Second, 100*time.Millisecond, c.shown("killed"))
		c.kubectl("delete", c.kubectl("get", "pods", "-n", "omniview-shell", "-o", "name"), "-n", "omniview-shell", "--grace-period=0", "--force")
		require.Eventually(t, func() bool { return c.ended("killed") }, 30*time.Second, 100*time.Millisecond)
		assert.NotContains(t, c.shown("killed"), "Did not start")
		var errored bool
		for _, out := range c.output.Outputs() {
			errored = errored || out.SessionID == "killed" && out.Signal == exec.StreamSignalError
		}
		assert.True(t, errored, "the stream's error ends the shell as an error")
	})
}

// A Pod of a shell that outlived its deadline is swept whatever its phase, by the age the server stamped on it. A younger one, and one this process runs, stay.
func TestStaleNodeShellPodsAreSweptOnACluster(t *testing.T) {
	c := newClusterProof(t)
	c.namespaces("omniview-stale")
	run := func(name string) string { // the Pods of shells are not graceful (the sweep's delete then takes them at once)
		return c.kubectl("run", debugPodPrefix+name, "-n", "omniview-stale", "--image="+debugPodImage, "--restart=Never", "--labels=app.kubernetes.io/managed-by=omniview,"+nodeShellLabel+"=true",
			`--overrides={"spec":{"terminationGracePeriodSeconds":0}}`, "--", "sleep", "3600")
	}
	running := func(count int) bool { return strings.Count(c.pods("omniview-stale"), "Running") == count }
	liveShells.Store(debugPodPrefix+"ours", struct{}{}) // a shell of this process
	t.Cleanup(func() { liveShells.Delete(debugPodPrefix + "ours") })
	run("old")
	run("ours")
	require.Eventually(t, func() bool { return running(2) }, 60*time.Second, 500*time.Millisecond)
	time.Sleep(25 * time.Second)
	run("young")
	require.Eventually(t, func() bool { return running(3) }, 60*time.Second, 500*time.Millisecond)

	require.NoError(t, sweepEnded(t.Context(), c.kube.CoreV1().Pods("omniview-stale"), 15*time.Second))

	assert.Equal(t, fmt.Sprintf("pod/%[1]sours\npod/%[1]syoung", debugPodPrefix), c.kubectl("get", "pods", "-n", "omniview-stale", "-o", "name", "--sort-by=.metadata.name"))
}
