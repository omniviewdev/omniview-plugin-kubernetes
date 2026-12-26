package exec

import (
	"context"
	"errors"
	"os"
	osexec "os/exec"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"

	"github.com/omniview/kubernetes/pkg/plugin/nodewait"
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

// A session on a resource reference is admitted against the connection's catalog.
type catalogLease struct {
	resourcev2.Provider
	leaseStub
}

func (catalogLease) Catalog(_ context.Context, request resourcev2.CatalogRequest) (resourcev2.Catalog, error) {
	return resourcev2.Catalog{Provider: "kubernetes", Revision: "1", Types: []resourcev2.ResourceType{}}, nil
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
	lent, lentConfig := kube, config // whose clients a lease lends
	handler := nodeExecHandler(func(ctx context.Context, _ resourcev2.AccessRoute, use func(context.Context, *clients.ClientSet) error) error {
		return use(ctx, &clients.ClientSet{Clientset: lent, KubeClient: lent, StreamingClientset: lent, RESTConfig: lentConfig})
	})
	manager := exec.NewManager(exec.ManagerConfig{Handlers: map[string]exec.Handler{handler.ID(): handler}, Settings: provider, Sink: output})
	manager.BindConnectionContextProvider(catalogLease{})
	t.Cleanup(manager.Close)
	_, err = manager.Stream(t.Context(), input)
	require.NoError(t, err)
	pc := &types.PluginContext{Context: resourcev2.WithCatalogRevision(t.Context(), "1"), Connection: &types.Connection{ID: "kind"}}
	object, err := kube.CoreV1().Nodes().Get(t.Context(), node, metav1.GetOptions{})
	require.NoError(t, err)
	open := func(id string) (session *exec.Session, err error) {
		opts := nodeShellOpts("kind", id)
		uid := string(object.UID)
		opts.ID, opts.Command, opts.Reference.Address.ID, opts.Reference.Incarnation = id, handler.DefaultCommand, node, &uid
		if session, err = manager.CreateResourceSession(pc, opts); err != nil {
			return nil, err
		}
		if _, _, err = manager.AttachSession(pc, id); err == nil { // what the host does for a tab: attach in the same call, then send the first size of the tab's fit
			err = manager.ResizeSession(nil, id, 24, 80)
		}
		if err == nil { // the person's yes, for what the settings say now
			image, namespace := nodeShellConfig(&types.PluginContext{PluginConfig: provider}, "kind")
			_, err := nodewait.Confirm(t.Context(), nodewait.Key{Connection: "kind", Node: node, UID: uid, Terminal: id}, nodewait.Start{Image: image, Namespace: namespace}) // a create that is refused starts nothing
			if !errors.Is(err, nodewait.ErrTold) { // the terminal said why, which the case reads there
				require.NoError(t, err)
			}
		}
		return session, err
	}
	shown := func() string { return string(output.AllData()) } // what the terminals were shown
	sub := func(name string, run func()) {                     // a case of its own: the closures here report to it while it runs
		parent := t
		t.Run(name, func(st *testing.T) {
			t = st
			defer func() { t = parent }()
			run()
		})
	}
	ready := func(id, mark string) { // what is typed before the shell is open is dropped: type until it answers
		require.Eventually(t, func() bool {
			input <- exec.StreamInput{SessionID: id, Data: []byte("echo " + mark + "-$((6*7))\n")}
			return strings.Contains(shown(), mark+"-42\r\n")
		}, 60*time.Second, 2*time.Second, shown()) // further apart than the quiet the shell opens after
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
	require.Eventually(t, func() bool { return pods("kube-system") == "kube-system busybox:1.37.0 "+node+" 14400 false Running" }, 60*time.Second, 500*time.Millisecond)
	assert.Regexp(t, `omniview-node-shell-[0-9a-f]{8} · kube-system · busybox:1.37.0\r\n`, shown(), "the first line names the Pod, namespace and image")
	t.Log("spec as stored:", kubectl("get", "pods", "-n", "kube-system", "-l", nodeShellLabel+"=true", "-o", "jsonpath={.items[0].spec}"))
	ready(session.ID, "up")
	require.NoError(t, manager.ResizeSession(nil, session.ID, 31, 97))
	input <- exec.StreamInput{SessionID: session.ID, Data: []byte("stty size\n")}
	require.Eventually(t, func() bool { return strings.Contains(string(output.AllData()), "31 97\r\n") }, 20*time.Second, 100*time.Millisecond, "the remote tty did not take the size")
	require.NoError(t, manager.CloseSession(pc, session.ID)) // the tab closes
	require.Eventually(t, func() bool { return pods("kube-system") == "" }, 30*time.Second, 500*time.Millisecond)

	require.NoError(t, provider.SetSettings(map[string]any{nodeShellImageID: "alpine:3.22", nodeShellNamespaceID: "omniview-shell"}))
	session, err = open("configured")
	require.NoError(t, err)
	require.Eventually(t, func() bool {
		return pods("omniview-shell") == "omniview-shell alpine:3.22 "+node+" 14400 false Running"
	}, 60*time.Second, 500*time.Millisecond)
	assert.Empty(t, pods("kube-system"))
	ready(session.ID, "again")
	input <- exec.StreamInput{SessionID: session.ID, Data: []byte("exit\n")} // the shell ends by itself
	require.Eventually(t, func() bool {
		_, err := manager.GetSession(pc, session.ID)
		return err != nil && pods("omniview-shell") == ""
	}, 30*time.Second, 500*time.Millisecond)

	// A start that fails ends in one label in the terminal as soon as the cluster says it, and the session ends cleanly with no Pod left.
	fails := func(id, image, namespace, want string) {
		require.NoError(t, provider.SetSettings(map[string]any{nodeShellImageID: image, nodeShellNamespaceID: namespace}))
		began := time.Now()
		_, err := open(id)
		require.NoError(t, err)
		require.Eventually(t, func() bool { return strings.Contains(shown(), want+"\r\n") }, 15*time.Second, 20*time.Millisecond, shown())
		t.Logf("%q after %s", want, time.Since(began).Round(10*time.Millisecond))
		assert.Less(t, time.Since(began), 10*time.Second)
		require.Eventually(t, func() bool { _, err := manager.GetSession(pc, id); return err != nil }, 30*time.Second, 200*time.Millisecond)
		assert.Empty(t, pods(namespace))
	}
	kubectl("create", "namespace", "psa-baseline")
	kubectl("label", "namespace", "psa-baseline", "pod-security.kubernetes.io/enforce=baseline")
	t.Cleanup(func() { kubectl("delete", "namespace", "psa-baseline", "--wait=false") })
	sub("image not pulled", func() {
		fails("image", "registry.invalid/busybox:1.37.0", "omniview-shell", "Image not pulled · registry.invalid/busybox:1.37.0")
	})
	sub("policy", func() { fails("policy", debugPodImage, "psa-baseline", `violates PodSecurity "baseline:latest"`) })
	sub("no bash", func() { // the runtime's own hook is a bash script: it is pointed at the moved copy, or no container could start
		onNode := func(script string) {
			require.NoError(t, osexec.Command("docker", "exec", node, "sh", "-c", script).Run())
		}
		onNode(`cp /kind/bin/mount-product-files.sh /tmp/hook.orig && sed -i '1s|.*|#!/usr/bin/bash.off|' /kind/bin/mount-product-files.sh && mv /usr/bin/bash /usr/bin/bash.off`)
		defer onNode(`mv /usr/bin/bash.off /usr/bin/bash; cat /tmp/hook.orig > /kind/bin/mount-product-files.sh`)
		fails("no-bash", debugPodImage, "omniview-shell", "No /bin/bash on node")
	})
	sub("rbac without delete", func() { // the shell works and its Pod cannot be deleted: the terminal says it is left, and it is the person's to delete
		kubectl("create", "role", "nodelete", "-n", "omniview-shell", "--verb=create,get,list", "--resource=pods", "--resource=pods/exec")
		kubectl("create", "rolebinding", "nodelete", "-n", "omniview-shell", "--role=nodelete", "--user=nodelete")
		kubectl("create", "clusterrole", "nodelete", "--verb=get", "--resource=nodes") // a start reads the Node it was asked about
		kubectl("create", "clusterrolebinding", "nodelete", "--clusterrole=nodelete", "--user=nodelete")
		t.Cleanup(func() { kubectl("delete", "clusterrole,clusterrolebinding", "nodelete") })
		as := rest.CopyConfig(config)
		as.Impersonate = rest.ImpersonationConfig{UserName: "nodelete"}
		lent, lentConfig = kubernetes.NewForConfigOrDie(as), as
		defer func() { lent, lentConfig = kube, config }()
		require.NoError(t, provider.SetSettings(map[string]any{nodeShellImageID: debugPodImage, nodeShellNamespaceID: "omniview-shell"}))
		session, err := open("no-delete")
		require.NoError(t, err)
		ready(session.ID, "ok")
		pod := strings.TrimPrefix(kubectl("get", "pods", "-n", "omniview-shell", "-o", "name"), "pod/")
		input <- exec.StreamInput{SessionID: session.ID, Data: []byte("exit\n")}
		left := "\r\nPrivileged Pod left running on " + node + " · remove it with: " + "kubectl delete pod " + pod + " -n omniview-shell" + "\r\n"
		require.Eventually(t, func() bool { return strings.Contains(shown(), left) }, 30*time.Second, 100*time.Millisecond, shown())
		assert.Contains(t, pods("omniview-shell"), "Running", "the Pod is left")
		kubectl("delete", "pod", pod, "-n", "omniview-shell", "--grace-period=0", "--force")
	})
	sub("killed mid-shell", func() { // a shell that works and loses its Pod is no start that failed: the stream's error ends it, and no label is told
		session, err := open("killed")
		require.NoError(t, err)
		ready(session.ID, "ko")
		kubectl("delete", kubectl("get", "pods", "-n", "omniview-shell", "-o", "name"), "-n", "omniview-shell", "--grace-period=0", "--force")
		require.Eventually(t, func() bool { _, err := manager.GetSession(pc, session.ID); return err != nil }, 30*time.Second, 200*time.Millisecond)
		assert.NotNil(t, output.WaitForSignal(exec.StreamSignalError, time.Second), "the stream's error ends the shell as an error")
		assert.NotContains(t, shown(), "Did not start")
	})
	require.NoError(t, provider.SetSettings(map[string]any{nodeShellImageID: debugPodImage, nodeShellNamespaceID: "omniview-shell"}))

	// A client killed mid-session leaves its Pod running, bounded by the deadline; a start sweeps it only once it has ended.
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
	require.Eventually(t, func() bool { return strings.Count(pods("omniview-shell"), "Running") == 2 }, 60*time.Second, 500*time.Millisecond, pods("omniview-shell"))
	kubectl("patch", orphan, "-n", "omniview-shell", "-p", `{"spec":{"activeDeadlineSeconds":5}}`) // the deadline, come early
	ended := func() string {
		return kubectl("get", orphan, "-n", "omniview-shell", "-o", "jsonpath={.status.phase} {.status.reason}")
	}
	require.Eventually(t, func() bool { return ended() == "Failed DeadlineExceeded" }, 60*time.Second, time.Second)
	_, err = open("next") // this start sweeps the ended Pod, and not the one of the shell that runs
	require.NoError(t, err)
	require.Eventually(t, func() bool {
		return !strings.Contains(kubectl("get", "pods", "-n", "omniview-shell", "-o", "name"), orphan)
	}, 60*time.Second, 500*time.Millisecond)
	require.Eventually(t, func() bool { return strings.Count(pods("omniview-shell"), "Running") == 2 }, 60*time.Second, 500*time.Millisecond, pods("omniview-shell"))

	// Past the deadline and a margin a Pod is swept whatever its phase, by the age the server stamped on it. A younger one, and one this process runs, stay.
	sub("age sweep", func() {
		run := func(name string) { // the Pods of shells are not graceful: the sweep's delete takes them at once
			kubectl("run", debugPodPrefix+name, "-n", "omniview-shell", "--image="+debugPodImage, "--restart=Never", "--labels=app.kubernetes.io/managed-by=omniview,"+nodeShellLabel+"=true",
				`--overrides={"spec":{"terminationGracePeriodSeconds":0}}`, "--", "sleep", "3600")
		}
		liveShells.Store(debugPodPrefix+"ours", make(chan struct{}))
		defer liveShells.Delete(debugPodPrefix + "ours")
		run("old")
		run("ours")
		time.Sleep(25 * time.Second)
		run("young")
		require.NoError(t, sweepEnded(t.Context(), kube.CoreV1().Pods("omniview-shell"), 15*time.Second))
		left := kubectl("get", "pods", "-n", "omniview-shell", "-o", "name")
		assert.NotContains(t, left, "pod/"+debugPodPrefix+"old")
		assert.Contains(t, left, "pod/"+debugPodPrefix+"ours")
		assert.Contains(t, left, "pod/"+debugPodPrefix+"young")
	})
}
