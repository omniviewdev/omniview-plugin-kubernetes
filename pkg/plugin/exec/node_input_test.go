//go:build unix

package exec

import (
	"context"
	"encoding/json"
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
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/streaming/pkg/httpstream/wsstream"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/omniviewdev/plugin-sdk/pkg/v1/exec"
)

// shellServer is a cluster whose Node shell Pod runs at once; its exec says "ready", and reports what the shell was sent up to "go\n".
func shellServer(t *testing.T) (*clients.ClientSet, <-chan string) {
	t.Helper()
	sent, over := make(chan string, 1), make(chan struct{})
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var answer any = &metav1.Status{Status: metav1.StatusSuccess} // the delete
		switch path := r.URL.Path; {
		case strings.HasSuffix(path, "/exec"):
			conn := wsstream.NewConn(map[string]wsstream.ChannelProtocolConfig{"v5.channel.k8s.io": {Binary: true, Channels: []wsstream.ChannelType{
				wsstream.ReadChannel, wsstream.WriteChannel, wsstream.IgnoreChannel, wsstream.WriteChannel, wsstream.ReadChannel,
			}}})
			_, streams, err := conn.Open(w, r)
			if err != nil {
				t.Errorf("open remotecommand streams: %v", err)
				return
			}
			defer func() { _ = conn.Close() }()
			go func() { _, _ = io.Copy(io.Discard, streams[4]) }() // the sizes: unread, they hold stdin back
			_, _ = streams[1].Write([]byte("ready\n"))
			var got []byte
			for piece := make([]byte, 64); !strings.HasSuffix(string(got), "go\n"); {
				n, err := streams[0].Read(piece)
				got = append(got, piece[:n]...)
				if err != nil {
					break
				}
			}
			sent <- string(got)
			<-over
			return
		case strings.HasSuffix(path, "/nodes/worker-1"):
			answer = workerNode(corev1.ConditionTrue)
		case r.Method == http.MethodPost: // the create: the server gives the Pod its UID
			pod := &corev1.Pod{}
			_ = json.NewDecoder(r.Body).Decode(pod)
			pod.UID, answer = "created", pod
		case strings.HasSuffix(path, "/pods"):
			answer = &corev1.PodList{}
		case r.Method == http.MethodGet:
			answer = &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: path[strings.LastIndex(path, "/")+1:], Namespace: debugPodNamespace, UID: "created"}, Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "debug"}}},
				Status: corev1.PodStatus{Phase: corev1.PodRunning, ContainerStatuses: []corev1.ContainerStatus{{Name: "debug", ContainerID: "containerd://c", State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{}}}}}}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(answer)
	}))
	t.Cleanup(srv.Close)
	t.Cleanup(func() { close(over) })
	config := &rest.Config{Host: srv.URL, QPS: -1, TLSClientConfig: rest.TLSClientConfig{Insecure: true}}
	kube, err := kubernetes.NewForConfig(config)
	require.NoError(t, err)
	return &clients.ClientSet{Clientset: kube, KubeClient: kube, StreamingClientset: kube, RESTConfig: config}, sent
}

// testClock is the clock the drop of typed input goes by, moved by the test alone; read says that it was looked at.
func testClock(t *testing.T) (advance func(time.Duration), read <-chan struct{}) {
	t.Helper()
	var passed atomic.Int64
	looked := make(chan struct{}, 1)
	start, old := time.Unix(0, 0), inputNow
	inputNow = func() time.Time {
		select {
		case looked <- struct{}{}:
		default:
		}
		return start.Add(time.Duration(passed.Load()))
	}
	t.Cleanup(func() { inputNow = old })
	return func(d time.Duration) { passed.Add(int64(d)) }, looked
}

// What is typed into a terminal that waits, and what is still being typed as the shell opens, is thrown away: none of it
// reaches the root shell, not even the end of a line.
func TestKeysTypedBeforeTheShellIsOpenNeverReachIt(t *testing.T) {
	records(t)
	advance, looked := testClock(t)
	shell := openOnAPTY(t)
	shell.until(t, "takes no input until the shell is open")
	shell.types(t, "rm -rf /tmp/x\n")
	shell.types(t, "echo ")
	asked, answered := context.WithCancel(t.Context())
	require.True(t, confirm(asked, startKey("kind", "a1"), defaultStart))
	answered() // the action returns, and its context ends: the shell it started stays
	ready := shell.ready()
	select {
	case <-looked: // the switch: the input has to be quiet now
	case <-ready:
		t.Fatal("the shell opened without waiting for the input to be quiet")
	}
	for _, piece := range []string{"rm -rf", " /tmp/y", "\n"} {
		advance(50 * time.Millisecond)
		shell.types(t, piece)
	}
	for open := false; !open; { // a piece that the drop reads only after time moved counts from then: time goes on until the shell opens
		advance(time.Second)
		select {
		case <-ready:
			open = true
		case <-looked:
		}
	}
	shell.types(t, "go\n")
	assert.Equal(t, "go\n", <-shell.sent)
}

// A person who goes on typing keeps the shell from opening, and closing the tab ends the wait.
func TestTheWaitForQuietEndsWithTheSession(t *testing.T) {
	records(t)
	_, looked := testClock(t) // the clock never moves: the input is never quiet long enough
	shell := openOnAPTY(t)
	shell.until(t, "takes no input until the shell is open")
	require.True(t, confirm(t.Context(), startKey("kind", "a1"), defaultStart))
	select {
	case <-looked:
	case <-shell.ready():
		t.Fatal("the shell opened without waiting for the input to be quiet")
	}
	shell.close()
	require.NoError(t, <-shell.stop)
}

type ptyShell struct {
	keys  *os.File // the terminal's end that the person types into and reads
	sent  <-chan string
	stop  chan error
	close context.CancelFunc
	lines chan string
	seen  strings.Builder
}

func (s *ptyShell) types(t *testing.T, words string) {
	t.Helper()
	_, err := io.WriteString(s.keys, words)
	require.NoError(t, err)
}

func (s *ptyShell) until(t *testing.T, words string) {
	t.Helper()
	for !strings.Contains(s.seen.String(), words) {
		piece, ok := <-s.lines
		require.True(t, ok, s.seen.String())
		s.seen.WriteString(piece)
	}
}

// ready is closed when the shell's first words are on the terminal. It is asked once: nothing else reads the terminal from here on.
func (s *ptyShell) ready() <-chan struct{} {
	shown := make(chan struct{})
	go func() {
		for !strings.Contains(s.seen.String(), "ready") {
			piece, ok := <-s.lines
			if !ok {
				return
			}
			s.seen.WriteString(piece)
		}
		close(shown)
	}()
	return shown
}

// openOnAPTY opens a Node shell's terminal on a PTY as the SDK makes one for a session.
func openOnAPTY(t *testing.T) *ptyShell {
	t.Helper()
	return openOnAPTYOf(t, t.Context())
}

func openOnAPTYOf(t *testing.T, generation context.Context) *ptyShell {
	t.Helper()
	native, sent := shellServer(t)
	terminal, err := exec.NewRealTerminalFactory()()
	require.NoError(t, err)
	t.Cleanup(func() { _ = terminal.Close() })
	ctx, cancel := context.WithCancel(t.Context())
	t.Cleanup(func() { // before the test's records go: the delete of the shell's Pod writes them
		cancel()
		FinishNodeShells(context.Background())
	})
	shell := &ptyShell{keys: terminal.MasterFd(), sent: sent, stop: make(chan error, 1), close: cancel, lines: make(chan string, 64)}
	go func() {
		piece := make([]byte, 512)
		for {
			n, err := shell.keys.Read(piece)
			if n > 0 {
				shell.lines <- string(piece[:n])
			}
			if err != nil {
				close(shell.lines)
				return
			}
		}
	}()
	borrow := func(_ context.Context, _ resourcev2.AccessRoute, use func(context.Context, *clients.ClientSet) error) error {
		leased, cancel := context.WithCancel(t.Context())
		defer cancel()
		defer context.AfterFunc(generation, cancel)()
		return leaseOf(leased, native, use)
	}
	pc := &types.PluginContext{Context: ctx, PluginConfig: nodeShellProvider(t, nil), Connection: &types.Connection{ID: "kind"}}
	require.NoError(t, nodeSessionHandler(borrow)(pc, nodeShellOpts("kind", "a1"), terminal.SlaveFd(), shell.stop, attachedTab()))
	return shell
}

// A connection that ends under an open shell closes it in words.
func TestADisconnectUnderAnOpenShellSaysThatItIsClosed(t *testing.T) {
	records(t)
	generation, disconnect := context.WithCancel(t.Context())
	defer disconnect()
	shell := openOnAPTYOf(t, generation)
	shell.until(t, "takes no input until the shell is open")
	require.True(t, confirm(t.Context(), startKey("kind", "a1"), defaultStart))
	shell.until(t, "ready")
	disconnect()
	require.NoError(t, <-shell.stop)
	shell.until(t, "The connection ended. The Node shell is closed.")
}
