package exec

import (
	"bufio"
	"context"
	"errors"
	"io"
	"maps"
	"os"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	clienttesting "k8s.io/client-go/testing"

	"github.com/omniview/kubernetes/pkg/plugin/nodewait"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/pluginid"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/omniviewdev/plugin-sdk/pkg/v1/exec"
	"github.com/omniviewdev/plugin-sdk/settings"
)

// nodeShellOpts is what the host opens a Node shell's terminal with: the verified Node of a connection, and the value the page made for this press.
func nodeShellOpts(connection, terminal string) exec.SessionOptions {
	uid := nodeUID
	return exec.SessionOptions{
		ResourcePlugin: pluginid.ResourceProvider, ResourceKey: "k8s:/nodes", Route: &resourcev2.AccessRoute{Connection: connection},
		Reference: &resourcev2.ResourceReference{Incarnation: &uid, Address: resourcev2.ResourceAddress{Provider: pluginid.ResourceProvider, Authority: "host", Type: "k8s:/nodes", Scope: []resourcev2.ScopeEntry{}, ID: "worker-1"}},
		Params:    map[string]string{"terminal": terminal},
	}
}

// startKey is what `node-shell-start` answers that terminal by.
func startKey(connection, terminal string) nodewait.Key {
	return nodewait.Key{Connection: connection, Node: "worker-1", UID: nodeUID, Terminal: terminal}
}

var defaultStart = nodewait.Start{Image: debugPodImage, Namespace: debugPodNamespace}

// askedCluster has one ready Node, and a Pod that is created fails at once, so that a start ends by itself.
func askedCluster() *fake.Clientset {
	kube := fake.NewSimpleClientset(workerNode(corev1.ConditionTrue))
	kube.PrependReactor("get", "pods", func(action clienttesting.Action) (bool, runtime.Object, error) {
		return true, &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: action.(clienttesting.GetAction).GetName()}, Status: corev1.PodStatus{Phase: corev1.PodFailed}}, nil
	})
	return kube
}

type shellTerminal struct {
	stop  chan error
	out   *bufio.Reader
	write *os.File
	close context.CancelFunc // the tab closes
}

// end waits for the session's end and returns what the terminal was shown after the lines already read. The two lines of the wait go with the answer, so what comes
// after them begins with the clearing of the screen.
func (s *shellTerminal) end(t *testing.T) string {
	t.Helper()
	require.NoError(t, <-s.stop)
	require.NoError(t, s.write.Close())
	rest, err := io.ReadAll(s.out)
	require.NoError(t, err)
	said, cleared := strings.CutPrefix(string(rest), clearScreen)
	require.True(t, cleared, "the wait is still on screen above %q", rest)
	return said
}

func openNodeShell(t *testing.T, kube *fake.Clientset, config settings.Provider, opts exec.SessionOptions) (*shellTerminal, error) {
	t.Helper()
	return openNodeShellOn(t, t.Context(), kube, config, opts)
}

// openNodeShellOn opens a terminal on the connection of generation, whose end a lease reports as the SDK's does.
func openNodeShellOn(t *testing.T, generation context.Context, kube *fake.Clientset, config settings.Provider, opts exec.SessionOptions) (*shellTerminal, error) {
	t.Helper()
	return openNodeShellWith(t, generation, &clients.ClientSet{KubeClient: kube}, config, opts)
}

// openNodeShellWith is openNodeShellOn with the clients of the connection.
func openNodeShellWith(t *testing.T, generation context.Context, native *clients.ClientSet, config settings.Provider, opts exec.SessionOptions) (*shellTerminal, error) {
	t.Helper()
	read, write, err := os.Pipe()
	require.NoError(t, err)
	ctx, cancel := context.WithCancel(t.Context())
	t.Cleanup(func() { cancel(); _ = write.Close(); _ = read.Close() })
	borrow := func(_ context.Context, _ resourcev2.AccessRoute, use func(context.Context, *clients.ClientSet) error) error {
		return leaseOf(generation, native, use)
	}
	pc := &types.PluginContext{Context: ctx, PluginConfig: config, Connection: &types.Connection{ID: opts.Route.Connection}}
	shell := &shellTerminal{stop: make(chan error, 1), out: bufio.NewReader(read), write: write, close: cancel}
	return shell, nodeSessionHandler(borrow)(pc, opts, write, shell.stop, attachedTab())
}

// waiting opens a terminal and reads the line that says it waits.
func waiting(t *testing.T, kube *fake.Clientset, config settings.Provider, opts exec.SessionOptions) *shellTerminal {
	t.Helper()
	shell, err := openNodeShell(t, kube, config, opts)
	require.NoError(t, err)
	line, err := shell.out.ReadString('\n')
	require.NoError(t, err)
	require.Equal(t, "Waiting for your answer to Omniview's question · worker-1\r\n", line)
	line, err = shell.out.ReadString('\n')
	require.NoError(t, err)
	require.Equal(t, "This terminal takes no input until the shell is open.\r\n", line)
	return shell
}

func creates(kube *fake.Clientset) (n int) {
	for _, made := range changes(kube) {
		if strings.HasPrefix(made, "create ") {
			n++
		}
	}
	return n
}

// unanswered makes the wait for an answer end as soon as it begins, as a question nobody answered does.
func unanswered(t *testing.T) {
	t.Helper()
	old := debugAddLimit
	debugAddLimit = 0
	t.Cleanup(func() { debugAddLimit = old })
}

// A session that no question can be about, as a direct CreateSession opens one, is refused.
func TestASessionWithoutAConfirmedStartMakesNoPod(t *testing.T) {
	records(t)
	for name, change := range map[string]func(*exec.SessionOptions){
		"no value of a press": func(o *exec.SessionOptions) { o.Params = nil },
		"no Node's identity":  func(o *exec.SessionOptions) { o.Reference.Incarnation = nil },
		"a Node's body alone": func(o *exec.SessionOptions) {
			o.Reference, o.ResourceData = nil, execResourceData(t, map[string]interface{}{"metadata": map[string]interface{}{"name": "worker-1"}})
		},
	} {
		t.Run(name, func(t *testing.T) {
			kube, opts := askedCluster(), nodeShellOpts("kind", "a1")
			change(&opts)
			shell, err := openNodeShell(t, kube, nodeShellProvider(t, nil), opts)
			if err == nil {
				shell.end(t)
			}
			assert.Equal(t, "FORBIDDEN", resourcev2.ErrorCode(err))
			assert.Empty(t, changes(kube))
		})
	}
}

// The host opens a resource shell only with exactly the parameters its handler declares as selectors.
func TestTheHandlerDeclaresWhatTheTerminalIsOpenedWith(t *testing.T) {
	declared := slices.Collect(maps.Keys(nodeExecHandler(nil).TargetBuilder.Selectors))
	assert.ElementsMatch(t, slices.Collect(maps.Keys(nodeShellOpts("kind", "a1").Params)), declared)
}

func TestOneYesMakesOnePod(t *testing.T) {
	records(t)
	kube, config := askedCluster(), nodeShellProvider(t, nil)
	var stillAsked atomic.Bool
	kube.PrependReactor("create", "pods", func(clienttesting.Action) (bool, runtime.Object, error) {
		stillAsked.Store(nodewait.Waiting(startKey("kind", "a1")))
		return false, nil, nil
	})
	shell := waiting(t, kube, config, nodeShellOpts("kind", "a1"))
	assert.Empty(t, changes(kube), "nothing is made before the yes")
	require.True(t, confirm(t.Context(), startKey("kind", "a1"), defaultStart))
	assert.False(t, stillAsked.Load(), "the yes is used up while its terminal is still there")
	assert.Contains(t, shell.end(t), "Did not start")
	assert.Equal(t, 1, creates(kube))

	assert.False(t, confirm(t.Context(), startKey("kind", "a1"), defaultStart), "the yes is used")
	unanswered(t) // the same session opened again, as a restored tab would
	again := waiting(t, kube, config, nodeShellOpts("kind", "a1"))
	assert.Equal(t, "No Node shell was started.\r\n", again.end(t))
	assert.Equal(t, 1, creates(kube))
}

// A yes is for one Node of one connection, and for the terminal that was opened with it; a No ends that terminal.
func TestAYesForAnotherStartMakesNoPodAndANoEndsTheWait(t *testing.T) {
	records(t)
	kube := askedCluster()
	shell := waiting(t, kube, nodeShellProvider(t, nil), nodeShellOpts("kind", "a1"))
	for name, other := range map[string]nodewait.Key{
		"connection": {Connection: "prod", Node: "worker-1", UID: nodeUID, Terminal: "a1"},
		"node":       {Connection: "kind", Node: "worker-2", UID: nodeUID, Terminal: "a1"},
		"identity":   {Connection: "kind", Node: "worker-1", UID: "another", Terminal: "a1"},
		"terminal":   {Connection: "kind", Node: "worker-1", UID: nodeUID, Terminal: "b2"},
	} {
		assert.False(t, confirm(t.Context(), other, defaultStart), name)
	}
	nodewait.Cancel(startKey("kind", "a1"), nodewait.NotStarted)
	assert.Equal(t, "No Node shell was started.\r\n", shell.end(t))
	assert.Empty(t, changes(kube))
	assert.False(t, confirm(t.Context(), startKey("kind", "a1"), defaultStart), "a yes after the No finds nothing")
}

func TestAQuestionThatIsNeverAnsweredMakesNoPod(t *testing.T) {
	records(t)
	unanswered(t)
	kube := askedCluster()
	shell := waiting(t, kube, nodeShellProvider(t, nil), nodeShellOpts("kind", "a1"))
	assert.Equal(t, "No Node shell was started.\r\n", shell.end(t))
	assert.Empty(t, changes(kube))
	assert.False(t, confirm(t.Context(), startKey("kind", "a1"), defaultStart))
}

// A yes that no terminal waits for is kept by nobody: a terminal opened after it, or by a reloaded plugin, waits for its own.
func TestAYesWithNoWaitingTerminalMakesNothing(t *testing.T) {
	records(t)
	kube := askedCluster()
	assert.False(t, confirm(t.Context(), startKey("kind", "a1"), defaultStart))
	shell := waiting(t, kube, nodeShellProvider(t, nil), nodeShellOpts("kind", "a1"))
	shell.close()
	shell.end(t)
	assert.Empty(t, changes(kube))
	assert.False(t, confirm(t.Context(), startKey("kind", "a1"), defaultStart), "the closed terminal waits no more")
}

// The plugin's process ends, or its connection's clients are retired, after the yes and before the create.
func TestAStopBetweenTheYesAndTheCreateMakesNoPod(t *testing.T) {
	records(t)
	kube, config := askedCluster(), nodeShellProvider(t, nil)
	generation, retire := context.WithCancel(t.Context())
	defer retire()
	kube.PrependReactor("get", "nodes", func(clienttesting.Action) (bool, runtime.Object, error) { retire(); return false, nil, nil })
	err := runNodeShell(generation, &types.PluginContext{Context: t.Context(), PluginConfig: config}, &clients.ClientSet{KubeClient: kube}, "kind", "worker-1", nodeUID, approved(t, config), nil, attachedTab(), func() {})
	assert.NoError(t, err)
	assert.Zero(t, creates(kube))
}

// Two windows each ask about the same Node: each answer is its own terminal's.
func TestTwoWindowsAreAnsweredApart(t *testing.T) {
	records(t)
	kube, config := askedCluster(), nodeShellProvider(t, nil)
	first := waiting(t, kube, config, nodeShellOpts("kind", "a1"))
	second := waiting(t, kube, config, nodeShellOpts("kind", "b2"))
	_, err := openNodeShell(t, kube, config, nodeShellOpts("kind", "a1"))
	assert.Equal(t, "CONFLICT", resourcev2.ErrorCode(err), "one terminal waits for one press")

	require.True(t, confirm(t.Context(), startKey("kind", "b2"), defaultStart))
	assert.Contains(t, second.end(t), "Did not start")
	assert.Equal(t, 1, creates(kube))
	nodewait.Cancel(startKey("kind", "a1"), nodewait.NotStarted)
	assert.Equal(t, "No Node shell was started.\r\n", first.end(t))
	assert.Equal(t, 1, creates(kube))
}

// The Pod is what the question showed.
func TestAStartThatIsNoLongerWhatWasApprovedMakesNoPod(t *testing.T) {
	records(t)
	const changed = "Not started · the image or namespace is not the one you approved\r\n"
	for name, tc := range map[string]struct {
		set      map[string]any // committed while the question is up
		approved nodewait.Start
		want     string
	}{
		"the settings changed": {map[string]any{nodeShellImageID: "alpine:3.22"}, defaultStart, changed},
		"another image":        {nil, nodewait.Start{Image: "evil:latest", Namespace: debugPodNamespace}, changed},
		"another namespace":    {nil, nodewait.Start{Image: debugPodImage, Namespace: "default"}, changed},
	} {
		t.Run(name, func(t *testing.T) {
			kube, config := askedCluster(), nodeShellProvider(t, nil)
			shell := waiting(t, kube, config, nodeShellOpts("kind", "a1"))
			if tc.set != nil {
				require.NoError(t, config.SetSettings(tc.set))
			}
			assert.False(t, confirm(t.Context(), startKey("kind", "a1"), tc.approved))
			assert.Equal(t, tc.want, shell.end(t))
			assert.Empty(t, changes(kube))
		})
	}
}

func TestANodeReplacedSinceTheQuestionGetsNoPod(t *testing.T) {
	records(t)
	kube := askedCluster()
	opts, old := nodeShellOpts("kind", "a1"), "replaced"
	opts.Reference.Incarnation = &old
	shell := waiting(t, kube, nodeShellProvider(t, nil), opts)
	assert.False(t, confirm(t.Context(), nodewait.Key{Connection: "kind", Node: "worker-1", UID: old, Terminal: "a1"}, defaultStart))
	assert.Contains(t, shell.end(t), "Node was replaced · worker-1")
	assert.Empty(t, changes(kube))
}

// A yes that lands as the terminal closes started nothing, and whoever gave it is told so.
func TestAYesAsTheTerminalClosesSaysNothingWasStarted(t *testing.T) {
	records(t)
	for name, closeAt := range map[string]func(kube *fake.Clientset, closeTab func()){
		"before the yes is taken": func(_ *fake.Clientset, closeTab func()) { closeTab() },
		"after it, before the Pod is made": func(kube *fake.Clientset, closeTab func()) {
			kube.PrependReactor("get", "nodes", func(clienttesting.Action) (bool, runtime.Object, error) { closeTab(); return false, nil, nil })
		},
	} {
		t.Run(name, func(t *testing.T) {
			kube := askedCluster()
			shell := waiting(t, kube, nodeShellProvider(t, nil), nodeShellOpts("kind", "a1"))
			closeAt(kube, shell.close)
			assert.False(t, confirm(t.Context(), startKey("kind", "a1"), defaultStart))
			shell.end(t)
			assert.Zero(t, creates(kube))
		})
	}
}

// The Node is read to see that it is the one the person was asked about: a read that fails says nothing of that.
func TestANodeThatCannotBeReadGetsNoPod(t *testing.T) {
	records(t)
	kube := askedCluster()
	kube.PrependReactor("get", "nodes", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewInternalError(errors.New("boom"))
	})
	shell := waiting(t, kube, nodeShellProvider(t, nil), nodeShellOpts("kind", "a1"))
	assert.False(t, confirm(t.Context(), startKey("kind", "a1"), defaultStart))
	assert.Contains(t, shell.end(t), "Could not check the Node · worker-1")
	assert.Zero(t, creates(kube))
}

// The action that carries the yes has a deadline: once it has ended, the start it was for is over too.
func TestAnActionThatEndedStopsItsStart(t *testing.T) {
	records(t)
	kube := askedCluster()
	asked, timeOut := context.WithCancel(t.Context())
	defer timeOut()
	kube.PrependReactor("get", "nodes", func(clienttesting.Action) (bool, runtime.Object, error) { timeOut(); return false, nil, nil })
	shell := waiting(t, kube, nodeShellProvider(t, nil), nodeShellOpts("kind", "a1"))
	assert.False(t, confirm(asked, startKey("kind", "a1"), defaultStart))
	assert.Contains(t, shell.end(t), "Not started · the request ran out of time")
	assert.Zero(t, creates(kube))
}

// leaseOf lends the clients as the SDK's controller does: a use that ends after its connection did answers that it was cancelled.
func leaseOf(generation context.Context, native *clients.ClientSet, use func(context.Context, *clients.ClientSet) error) error {
	if err := use(generation, native); err != nil {
		return err
	}
	if generation.Err() != nil {
		return resourcev2.NewError("CANCELLED", "")
	}
	return nil
}

// A disconnect while the question is up is told in words: the session ends with no error for the host to print.
func TestADisconnectWhileAskedSaysThatNothingWasStarted(t *testing.T) {
	records(t)
	kube := askedCluster()
	generation, disconnect := context.WithCancel(t.Context())
	defer disconnect()
	shell, err := openNodeShellOn(t, generation, kube, nodeShellProvider(t, nil), nodeShellOpts("kind", "a1"))
	require.NoError(t, err)
	for range 2 { // waiting, and no input
		_, err = shell.out.ReadString('\n')
		require.NoError(t, err)
	}
	disconnect()
	assert.NoError(t, <-shell.stop)
	require.NoError(t, shell.write.Close())
	rest, err := io.ReadAll(shell.out)
	require.NoError(t, err)
	assert.Equal(t, clearScreen+"The connection ended. No Node shell was started.\r\n", string(rest))
	assert.Empty(t, changes(kube))
}
