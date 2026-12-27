package exec

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	osexec "os/exec"
	"path/filepath"
	"strings"
	"sync"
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
	"k8s.io/client-go/kubernetes/fake"
	clienttesting "k8s.io/client-go/testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	"github.com/omniviewdev/plugin-sdk/pkg/activity"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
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
	stop := make(chan error, 1)
	require.NoError(t, nodeSessionHandler(borrow)(pc, nodeShellOpts("kind", "a1"), nil, stop, attachedTab()))
	require.True(t, confirm(t.Context(), startKey("kind", "a1"), defaultStart))
	return stop
}

// A quit stops the connection while the shell is open: the Pod is deleted all the same, by a client that the stop does not cancel.
func TestStoppingTheConnectionStillDeletesTheNodeShellPod(t *testing.T) {
	cluster, generation := newQuitCluster(t, nil)
	require.NoError(t, <-cluster.open(t, generation))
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
	require.NoError(t, <-cluster.open(t, generation))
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

// records keeps the Pod records of the test in a folder of its own, which it returns.
func records(t *testing.T) string {
	t.Helper()
	folder := t.TempDir()
	use(t, folder)
	return folder
}

// use reads and writes the records in folder for the rest of the test, as a process with that store does.
func use(t *testing.T, folder string) {
	t.Helper()
	before := openRecords
	openRecords = func() (*os.Root, error) { return os.OpenRoot(folder) }
	t.Cleanup(func() { openRecords = before })
}

// left is the record of a Pod that a process of this machine, gone by now, made on the connection "kind".
func leftRecord(t *testing.T, name, uid string) shellRecord {
	t.Helper()
	return shellRecord{Connection: "kind", Namespace: "kube-system", Name: debugPodPrefix + name, Node: "worker-1", UID: uid, Machine: machineID(), PID: os.Getpid(), Created: time.Now()}
}

func keep(t *testing.T, shells ...shellRecord) {
	t.Helper()
	for _, shell := range shells {
		require.NoError(t, recordShell(shell))
	}
}

func recordedNames(t *testing.T) (names []string) {
	t.Helper()
	shells, err := recordedShells()
	require.NoError(t, err)
	for _, shell := range shells {
		names = append(names, strings.TrimPrefix(shell.Name, debugPodPrefix))
	}
	return names
}

func runningPod(name, uid string) *corev1.Pod {
	pod := shellPod(debugPodPrefix+name, "kube-system", corev1.PodRunning, shellLabels)
	pod.UID = k8stypes.UID(uid)
	return pod
}

// Two apps have copies of one store, as after a channel switch, a restore of a backup or a move to another disk. One holds
// a running Pod; the other connects to the same cluster, and the Pod stays, for as long as the first one runs.
func TestAShellThatAnotherProcessHoldsIsNotSwept(t *testing.T) {
	other := osexec.Command("cat") // runs until its input closes
	input, err := other.StdinPipe()
	require.NoError(t, err)
	require.NoError(t, other.Start())
	end := sync.OnceFunc(func() { _ = input.Close(); _ = other.Wait() })
	t.Cleanup(end)

	theirs := records(t)
	held := leftRecord(t, "theirs", "u1")
	held.PID = other.Process.Pid
	keep(t, held)
	copied := t.TempDir()
	require.NoError(t, os.CopyFS(copied, os.DirFS(theirs)))
	use(t, copied)

	kube := fake.NewSimpleClientset(runningPod("theirs", "u1"))
	require.NoError(t, sweepLeft(t.Context(), "kind", kube.CoreV1()))
	assert.Len(t, podNames(t, kube), 1, "a shell that another process holds stays")

	end()
	require.NoError(t, sweepLeft(t.Context(), "kind", kube.CoreV1()))
	assert.Empty(t, podNames(t, kube), "its process has ended: the Pod is left behind")
	assert.Empty(t, recordedNames(t))
}

// A connect deletes exactly the recorded Pods of its connection that no shell can hold, each pinned to its UID, and lists
// nothing. A record of another machine says nothing about a process here, and stays.
func TestAConnectRemovesOnlyTheRecordedPodsThatAreOver(t *testing.T) {
	records(t)
	liveShells.Store(debugPodPrefix+"open", make(chan struct{}))
	t.Cleanup(func() { liveShells.Delete(debugPodPrefix + "open") })
	elsewhere, another := leftRecord(t, "elsewhere", "u3"), leftRecord(t, "another", "u4")
	elsewhere.Machine, another.Connection = "another-machine", "prod"
	// "lost" and "mislabelled" have no UID: the answer to their create never came.
	keep(t, leftRecord(t, "left", "u1"), leftRecord(t, "open", "u2"), elsewhere, another, leftRecord(t, "lost", ""), leftRecord(t, "mislabelled", ""), leftRecord(t, "vanished", "u7"))
	mislabelled := runningPod("mislabelled", "u6")
	mislabelled.Labels = nil
	kube := fake.NewSimpleClientset(runningPod("left", "u1"), runningPod("open", "u2"), runningPod("elsewhere", "u3"), runningPod("another", "u4"),
		runningPod("lost", "u5"), mislabelled, runningPod("unrecorded", "u8"))

	require.NoError(t, sweepLeft(t.Context(), "kind", kube.CoreV1()))

	actions := kube.Actions() // before podNames adds its own list
	pod := func(name string) string { return debugPodPrefix + name }
	assert.ElementsMatch(t, []string{pod("open"), pod("elsewhere"), pod("another"), pod("mislabelled"), pod("unrecorded")}, podNames(t, kube))
	assert.ElementsMatch(t, []string{"open", "elsewhere", "another"}, recordedNames(t))
	pinned := map[string]string{}
	for _, action := range actions {
		assert.NotEqual(t, "list", action.GetVerb(), "a connect lists no Pods")
		if deleted, ok := action.(clienttesting.DeleteActionImpl); ok {
			require.NotNil(t, deleted.DeleteOptions.Preconditions, deleted.Name)
			pinned[deleted.Name] = string(*deleted.DeleteOptions.Preconditions.UID)
		}
	}
	assert.Equal(t, map[string]string{pod("left"): "u1", pod("lost"): "u5", pod("vanished"): "u7"}, pinned)
}

type raised struct {
	alerts   []activity.AlertRequest
	resolved []string
	onAlert  func()
}

func (r *raised) UpsertAlert(_ context.Context, alert activity.AlertRequest) (activity.Record, error) {
	r.alerts = append(r.alerts, alert)
	if r.onAlert != nil {
		r.onAlert()
	}
	return activity.Record{}, nil
}

func (r *raised) ResolveAlert(_ context.Context, alert activity.ResolveAlertRequest) (activity.Record, error) {
	r.resolved = append(r.resolved, alert.Key)
	return activity.Record{}, nil
}

// A Pod that may not be deleted is told to the person, stays recorded, and does not keep the others from being removed.
func TestAForbiddenDeleteIsToldAndTheOthersAreStillRemoved(t *testing.T) {
	records(t)
	told := &raised{}
	before := alerts
	alerts = told
	t.Cleanup(func() { alerts = before })
	keep(t, leftRecord(t, "a-refused", "u1"), leftRecord(t, "b-left", "u2"))
	kube := fake.NewSimpleClientset(runningPod("a-refused", "u1"), runningPod("b-left", "u2"))
	kube.PrependReactor("delete", "pods", func(action clienttesting.Action) (bool, runtime.Object, error) {
		if action.(clienttesting.DeleteAction).GetName() == debugPodPrefix+"a-refused" {
			return true, nil, apierrors.NewForbidden(corev1.Resource("pods"), "p", errors.New("no"))
		}
		return false, nil, nil
	})

	require.Error(t, sweepLeft(t.Context(), "kind", kube.CoreV1()))

	assert.Equal(t, []string{"a-refused"}, recordedNames(t))
	assert.Equal(t, []string{debugPodPrefix + "a-refused"}, podNames(t, kube))
	require.Len(t, told.alerts, 1)
	assert.Equal(t, "warning", told.alerts[0].Severity)
	assert.Contains(t, told.alerts[0].Presentation.Title, "worker-1")
	assert.Equal(t, debugPodPrefix+"a-refused · kube-system. It ends within 4 hours.", told.alerts[0].Presentation.Message)
	require.NoError(t, activity.ValidateRequest("upsert-alert", told.alerts[0]), "the host takes it")
}

// One Pod that cannot be deleted does not end the sweep at a start.
func TestTheSweepAtAStartGoesOnPastARefusal(t *testing.T) {
	kube := fake.NewSimpleClientset(
		shellPod(debugPodPrefix+"a", "shells", corev1.PodFailed, shellLabels), shellPod(debugPodPrefix+"b", "shells", corev1.PodFailed, shellLabels))
	kube.PrependReactor("delete", "pods", func(action clienttesting.Action) (bool, runtime.Object, error) {
		return action.(clienttesting.DeleteAction).GetName() == debugPodPrefix+"a", nil, apierrors.NewForbidden(corev1.Resource("pods"), "a", errors.New("no"))
	})
	require.Error(t, sweepEnded(t.Context(), kube.CoreV1().Pods("shells"), debugPodStale))
	assert.Equal(t, []string{debugPodPrefix + "a"}, podNames(t, kube))
}

// A Pod is recorded before it is created, with its UID once the server has said it, until it is deleted.
func TestAShellsPodIsRecordedFromBeforeItExistsUntilItIsDeleted(t *testing.T) {
	for name, refused := range map[string]bool{"deleted": false, "not deleted": true} {
		t.Run(name, func(t *testing.T) {
			records(t)
			kube := fake.NewSimpleClientset(workerNode(corev1.ConditionTrue))
			var before, after []shellRecord
			kube.PrependReactor("create", "pods", func(action clienttesting.Action) (bool, runtime.Object, error) {
				before, _ = recordedShells()
				pod := action.(clienttesting.CreateAction).GetObject().(*corev1.Pod).DeepCopy()
				pod.UID = "made"
				return true, pod, nil
			})
			kube.PrependReactor("get", "pods", func(clienttesting.Action) (bool, runtime.Object, error) {
				after, _ = recordedShells()
				return true, &corev1.Pod{Status: corev1.PodStatus{Phase: corev1.PodFailed}}, nil
			})
			kube.PrependReactor("delete", "pods", func(clienttesting.Action) (bool, runtime.Object, error) {
				if refused {
					return true, nil, apierrors.NewForbidden(corev1.Resource("pods"), "p", errors.New("no"))
				}
				return true, nil, nil
			})

			err := runNodeShell(t.Context(), &types.PluginContext{Context: t.Context(), PluginConfig: nodeShellProvider(t, nil)},
				&clients.ClientSet{KubeClient: kube}, "kind", "worker-1", nodeUID, approved(t, nodeShellProvider(t, nil)), nil, attachedTab(), func() {})
			assert.Equal(t, refused, err != nil, "no terminal is there, so a Pod that stays ends the session with an error")

			require.Len(t, before, 1)
			assert.WithinDuration(t, time.Now(), before[0].Created, time.Minute)
			assert.Equal(t, shellRecord{Connection: "kind", Namespace: "kube-system", Name: before[0].Name, Node: "worker-1", Machine: machineID(), PID: os.Getpid(), Created: before[0].Created}, before[0])
			require.Len(t, after, 1)
			assert.Equal(t, "made", after[0].UID)
			assert.Len(t, recordedNames(t), map[bool]int{false: 0, true: 1}[refused])
		})
	}
}

// A record lasts as long as its Pod can run: one older than the deadline goes, of whatever machine or connection, and one
// that is removed while the folder is read keeps nothing else from being read.
func TestAnOldRecordGoesAndAVanishedOneIsPassedOver(t *testing.T) {
	folder := records(t)
	old, young := leftRecord(t, "old", "u1"), leftRecord(t, "young", "u2")
	old.Machine, old.Connection, old.Created = "another-machine", "prod", time.Now().Add(-debugPodStale-time.Minute)
	young.Machine = "another-machine"
	keep(t, old, young)
	require.NoError(t, os.Symlink("gone", filepath.Join(folder, debugPodPrefix+"vanished.json"))) // listed, and not there to read
	require.NoError(t, sweepLeft(t.Context(), "kind", fake.NewSimpleClientset().CoreV1()))
	assert.Equal(t, []string{"young"}, recordedNames(t))
}

// Who may not delete Pods is answered "forbidden" also for one that is gone, so the Pod is read: one that the person removed
// by hand, or another of its name, is no Pod of ours any more.
func TestAForbiddenDeleteOfAPodThatIsGoneDropsItsRecord(t *testing.T) {
	records(t)
	told := &raised{}
	before := alerts
	alerts = told
	t.Cleanup(func() { alerts = before })
	keep(t, leftRecord(t, "removed", "u1"), leftRecord(t, "replaced", "u2"))
	kube := fake.NewSimpleClientset(runningPod("replaced", "another"))
	kube.PrependReactor("delete", "pods", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(corev1.Resource("pods"), "p", errors.New("no"))
	})

	require.NoError(t, sweepLeft(t.Context(), "kind", kube.CoreV1()))

	assert.Empty(t, recordedNames(t))
	assert.Empty(t, told.alerts)
}

// A record that is too young to be judged, or that the search of the connection before still holds, is looked at once more when its time
// is over, by the connection that is there then. The alert of a Pod that never was goes with it.
func TestAConnectLooksAgainWhenARecordIsOldEnough(t *testing.T) {
	for name, held := range map[string]bool{"young": false, "held": true} {
		t.Run(name, func(t *testing.T) {
			defer func(was time.Duration) { lostRecordFor = was }(lostRecordFor)
			lostRecordFor = 200 * time.Millisecond
			records(t)
			told, before := &raised{}, alerts
			alerts = told
			defer func() { alerts = before }()
			shell := leftRecord(t, "lost", "")
			if held {
				liveShells.Store(shell.Name, make(chan struct{}))
				defer liveShells.Delete(shell.Name)
				defer time.AfterFunc(20*time.Millisecond, func() { liveShells.Delete(shell.Name) }).Stop()
			}
			keep(t, shell)

			lookForLeft(t.Context(), "kind", fake.NewSimpleClientset().CoreV1())

			assert.Empty(t, recordedNames(t))
			assert.Equal(t, []string{alertKey(shell.Name)}, told.resolved)
		})
	}
}

// The record that is past its Pod's deadline goes at a connect to any cluster, and its alert with it.
func TestAStaleRecordOfAnotherConnectionTakesItsAlertAlong(t *testing.T) {
	records(t)
	told, before := &raised{}, alerts
	alerts = told
	defer func() { alerts = before }()
	shell := leftRecord(t, "old", "")
	shell.Connection, shell.Created = "a", time.Now().Add(-debugPodStale-time.Minute)
	keep(t, shell)

	require.NoError(t, sweepLeft(t.Context(), "b", fake.NewSimpleClientset().CoreV1()))

	assert.Empty(t, recordedNames(t))
	assert.Equal(t, []string{alertKey(shell.Name)}, told.resolved)
}

// Who may neither read nor delete Pods never learns whether there is one: the alert ends with that, and does not come back.
func TestAnAlertEndsAsNotKnownWhereThePodMayNotBeRead(t *testing.T) {
	records(t)
	told, before := &raised{}, alerts
	alerts = told
	defer func() { alerts = before }()
	shell := leftRecord(t, "lost", "")
	shell.Created, shell.Context = time.Now().Add(-lostRecordFor), "it's prod"
	keep(t, shell)
	kube := fake.NewSimpleClientset()
	kube.PrependReactor("*", "pods", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(corev1.Resource("pods"), "p", errors.New("no"))
	})

	require.NoError(t, sweepLeft(t.Context(), "kind", kube.CoreV1()))

	require.Len(t, told.alerts, 1)
	assert.Equal(t, "Not known whether a Pod is left on node worker-1", told.alerts[0].Presentation.Title)
	assert.Equal(t, "If there is one, it ends by itself.", told.alerts[0].Presentation.Message)
	assert.Equal(t, `kubectl --context 'it'\''s prod' delete pod `+shell.Name+" -n kube-system", shell.removal())
	assert.Equal(t, []string{alertKey(shell.Name)}, told.resolved)
	assert.Empty(t, recordedNames(t))
}

// A record without a UID whose Pod may not be read says nothing of a Pod: no alert claims that one was left.
func TestAPodThatMayNotBeReadIsNotCalledLeft(t *testing.T) {
	records(t)
	told := &raised{}
	before := alerts
	alerts = told
	t.Cleanup(func() { alerts = before })
	keep(t, leftRecord(t, "lost", ""))
	kube := fake.NewSimpleClientset()
	kube.PrependReactor("get", "pods", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(corev1.Resource("pods"), "p", errors.New("no"))
	})

	require.Error(t, sweepLeft(t.Context(), "kind", kube.CoreV1()))

	assert.Empty(t, told.alerts)
	assert.Equal(t, []string{"lost"}, recordedNames(t))
}

// The answer to a create was lost, so the server may store the Pod after the delete has found none: the record stays, and
// the next connect looks again.
func TestARecordStaysWhenTheAnswerToItsCreateWasLost(t *testing.T) {
	records(t)
	kube := fake.NewSimpleClientset()
	keep(t, leftRecord(t, "lost", ""))
	require.NoError(t, sweepLeft(t.Context(), "kind", kube.CoreV1()))
	require.Equal(t, []string{"lost"}, recordedNames(t), "it was asked for a moment ago, so not there is not never")

	require.NoError(t, kube.Tracker().Add(runningPod("lost", "late"))) // stored after all
	require.NoError(t, sweepLeft(t.Context(), "kind", kube.CoreV1()))
	assert.Empty(t, podNames(t, kube))
	assert.Empty(t, recordedNames(t))
}
