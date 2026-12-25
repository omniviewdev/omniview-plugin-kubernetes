package exec

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	clienttesting "k8s.io/client-go/testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/omniviewdev/plugin-sdk/pkg/v1/exec"
)

// quitCluster is an API server over HTTP with the clients that a connection has, whose requests end with the connection's generation.
type quitCluster struct {
	native  *clients.ClientSet
	retire  context.CancelFunc // stops the connection, as a quit does
	deleted atomic.Int32       // deletes of a Pod that the server has answered
	held    chan struct{}      // while not nil and open, a delete is not answered
	asked   chan struct{}      // closed when the first delete reaches the server
}

// newQuitCluster starts one. The first read of the shell's Pod, which never runs, stops the connection.
func newQuitCluster(t *testing.T, held chan struct{}) (*quitCluster, context.Context) {
	t.Helper()
	generation, retire := context.WithCancel(t.Context())
	cluster := &quitCluster{retire: retire, held: held, asked: make(chan struct{})}
	var once sync.Once
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reply := func(body any) {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(body)
		}
		pod := corev1.Pod{TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "Pod"}, ObjectMeta: metav1.ObjectMeta{Name: "p", Namespace: "kube-system", UID: "u"}}
		switch {
		case r.Method == http.MethodPost:
			reply(pod)
		case r.Method == http.MethodDelete:
			once.Do(func() { close(cluster.asked) })
			if cluster.held != nil {
				<-cluster.held
			}
			cluster.deleted.Add(1)
			reply(pod)
		case strings.HasSuffix(r.URL.Path, "/nodes/worker-1"):
			reply(workerNode(corev1.ConditionTrue))
		case strings.HasSuffix(r.URL.Path, "/pods"):
			reply(corev1.PodList{TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "PodList"}})
		default:
			retire()
			reply(pod)
		}
	}))
	t.Cleanup(server.Close)
	config := filepath.Join(t.TempDir(), "config")
	require.NoError(t, os.WriteFile(config, []byte("apiVersion: v1\nkind: Config\ncurrent-context: c\n"+
		"clusters: [{name: c, cluster: {server: \""+server.URL+"\"}}]\nusers: [{name: u, user: {token: t}}]\ncontexts: [{name: c, context: {cluster: c, user: u}}]\n"), 0o600))
	bundle, err := kubeauth.LoadResourceKubeClients(generation, config, "c")
	require.NoError(t, err)
	cluster.native = &clients.ClientSet{KubeClient: bundle.Clientset, StreamingClientset: bundle.StreamingClientset}
	return cluster, generation
}

// open starts a Node shell through the handler on a lease that ends with the connection, as the SDK's does, and returns the channel of the session's end.
func (c *quitCluster) open(t *testing.T, generation context.Context) <-chan error {
	t.Helper()
	borrow := func(ctx context.Context, _ resourcev2.AccessRoute, use func(context.Context, *clients.ClientSet) error) error {
		leased, cancel := context.WithCancel(ctx)
		defer cancel()
		defer context.AfterFunc(generation, cancel)()
		return use(leased, c.native)
	}
	pc := &types.PluginContext{Context: t.Context(), PluginConfig: nodeShellProvider(t, nil), Connection: &types.Connection{ID: "kind"}}
	opts := exec.SessionOptions{Route: &resourcev2.AccessRoute{Connection: "kind"}, ResourceData: execResourceData(t, map[string]interface{}{"metadata": map[string]interface{}{"name": "worker-1"}})}
	stop := make(chan error, 1)
	require.NoError(t, nodeSessionHandler(borrow)(pc, opts, nil, stop, attachedTab()))
	return stop
}

// A quit stops the connection while the shell is open: the Pod is deleted all the same, by a client that the stop does not cancel.
func TestStoppingTheConnectionStillDeletesTheNodeShellPod(t *testing.T) {
	cluster, generation := newQuitCluster(t, nil)
	require.ErrorIs(t, <-cluster.open(t, generation), context.Canceled)
	FinishNodeShells(t.Context())
	assert.EqualValues(t, 1, cluster.deleted.Load())
}

// The host gives a connection's stop 200 ms at a quit and ends the process after that: the lease is given back while the delete is on its way,
// and the plugin waits for it before it ends.
func TestAStopOfTheConnectionDoesNotWaitForTheDelete(t *testing.T) {
	held := make(chan struct{})
	release := sync.OnceFunc(func() { close(held) })
	cluster, generation := newQuitCluster(t, held)
	t.Cleanup(release) // runs before the server's Close
	require.ErrorIs(t, <-cluster.open(t, generation), context.Canceled)
	<-cluster.asked
	assert.Zero(t, cluster.deleted.Load(), "the lease is back before the server has answered")

	over, cancel := context.WithCancel(t.Context())
	cancel()
	FinishNodeShells(over) // a bound that is over is not waited past
	assert.Zero(t, cluster.deleted.Load())

	go release()
	FinishNodeShells(t.Context())
	assert.EqualValues(t, 1, cluster.deleted.Load())
}

// ownedBy makes this process the installation id for the test.
func ownedBy(t *testing.T, id string) {
	t.Helper()
	before := ownerID
	ownerID = func() string { return id }
	t.Cleanup(func() { ownerID = before })
}

func ownedPod(name, owner string, phase corev1.PodPhase) *corev1.Pod {
	labels := map[string]string{"app.kubernetes.io/managed-by": "omniview", nodeShellLabel: "true"}
	if owner != "" {
		labels[nodeShellOwnerLabel] = owner
	}
	return shellPod(debugPodPrefix+name, "kube-system", phase, labels)
}

// A Pod carries the installation that made it and is held from before it exists, so no sweep takes a shell that is starting.
func TestANodeShellPodNamesItsInstallationAndIsHeldBeforeItExists(t *testing.T) {
	ownedBy(t, "mine")
	kube, made := fake.NewSimpleClientset(workerNode(corev1.ConditionTrue)), false
	kube.PrependReactor("create", "pods", func(action clienttesting.Action) (bool, runtime.Object, error) {
		pod := action.(clienttesting.CreateAction).GetObject().(*corev1.Pod)
		_, held := liveShells.Load(pod.Name)
		made = true
		assert.True(t, held)
		assert.Equal(t, "mine", pod.Labels[nodeShellOwnerLabel])
		return false, nil, nil
	})
	require.Error(t, startNeverRunning(t, kube, kube, nodeShellProvider(t, nil)))
	assert.True(t, made)
}

// What this installation made and no shell holds is left over from a quit, a kill or a lost cluster: it goes at the next connect,
// however young and whatever its phase. Another installation's Pods, and one without an owner, are not touched.
func TestAConnectRemovesThisInstallationsLeftNodeShells(t *testing.T) {
	ownedBy(t, "mine")
	liveShells.Store(debugPodPrefix+"held", make(chan struct{}))
	t.Cleanup(func() { liveShells.Delete(debugPodPrefix + "held") })
	kube := fake.NewSimpleClientset(
		ownedPod("left", "mine", corev1.PodRunning), ownedPod("ended", "mine", corev1.PodFailed), ownedPod("held", "mine", corev1.PodRunning),
		ownedPod("theirs", "another", corev1.PodRunning), ownedPod("theirs-ended", "another", corev1.PodFailed), ownedPod("nobodys", "", corev1.PodRunning))
	require.NoError(t, sweepLeft(t.Context(), kube.CoreV1().Pods("kube-system")))
	assert.ElementsMatch(t, []string{debugPodPrefix + "held", debugPodPrefix + "theirs", debugPodPrefix + "theirs-ended", debugPodPrefix + "nobodys"}, podNames(t, kube))

	// The next start of a shell takes them too.
	_, err := kube.CoreV1().Pods("kube-system").Create(t.Context(), ownedPod("left", "mine", corev1.PodRunning), metav1.CreateOptions{})
	require.NoError(t, err)
	require.NoError(t, sweepEnded(t.Context(), kube.CoreV1().Pods("kube-system"), debugPodStale))
	assert.NotContains(t, podNames(t, kube), debugPodPrefix+"left")
	assert.Contains(t, podNames(t, kube), debugPodPrefix+"theirs")
}

// Without an installation id nothing is taken at a connect: no Pod can be known as one's own.
func TestAConnectWithoutAnInstallationIDRemovesNothing(t *testing.T) {
	ownedBy(t, "")
	kube := fake.NewSimpleClientset(ownedPod("nobodys", "", corev1.PodRunning))
	require.NoError(t, sweepLeft(t.Context(), kube.CoreV1().Pods("kube-system")))
	assert.Len(t, podNames(t, kube), 1)
}

// The id of an installation is made once and kept in the plugin's store of the host's state folder.
func TestTheInstallationIDIsMadeOnceAndKept(t *testing.T) {
	state := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(state, "plugins", "kubernetes"), 0o700))
	t.Setenv("OMNIVIEW_STATE_DIR", state)
	t.Setenv("OMNIVIEW_WORKSPACE_FILE", "")
	first := readInstallationID()
	assert.Regexp(t, `^[0-9a-f]{32}$`, first)
	assert.Equal(t, first, readInstallationID())
}
