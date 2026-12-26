package exec

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"sync/atomic"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
)

// An ordinary exec, a debug attach and the command for an external terminal build their clients from the kubeconfig as it is now. Where that leads elsewhere
// than the connection that is shown reads, none of them is started or handed out.
func TestNoSessionIsBuiltFromAFileThatLeadsElsewhere(t *testing.T) {
	previous := defaultClientProvider
	t.Cleanup(func() { defaultClientProvider = previous })
	built := 0
	defaultClientProvider = func(*types.PluginContext) (*kubeauth.KubeClientBundle, error) {
		built++
		return nil, resourcev2.NewError("UNAVAILABLE", "no clients in this test")
	}
	borrow := func(ctx context.Context, route resourcev2.AccessRoute, use func(context.Context, *clients.ClientSet) error) error {
		assert.Equal(t, "test", route.Connection)
		return use(ctx, &clients.ClientSet{WriteRefusal: func() error {
			return resourcev2.NewError("CONFLICT", "This connection now points at another cluster. Reconnect.")
		}})
	}
	pc := testPluginContext()
	pc.Context = t.Context()

	file, err := os.CreateTemp(t.TempDir(), "terminal")
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, file.Close()) })
	options := podShellOptionsFixture()
	delete(options.Params, "containerID")
	delete(options.Params, "containerRestart")
	err = podExecHandler(borrow).TTYHandler(pc, options, file, make(chan error, 1), nil)
	assert.Equal(t, "CONFLICT", resourcev2.ErrorCode(err), "exec: %v", err)
	assert.ErrorContains(t, err, "This connection now points at another cluster. Reconnect.")

	command, err := podExecHandler(borrow).NativeCommandHandler(pc, podShellOptionsFixture())
	assert.Equal(t, "CONFLICT", resourcev2.ErrorCode(err), "external terminal: %v", err)
	assert.Nil(t, command)
	assert.Zero(t, built)
}

// The file is read again to build the clients: a repoint between the question and that read is caught by asking once more.
func TestNoSessionUsesClientsBuiltAsTheFileWasRepointed(t *testing.T) {
	previous := defaultClientProvider
	t.Cleanup(func() { defaultClientProvider = previous })
	config := &rest.Config{Host: "http://127.0.0.1:1"}
	kube, err := kubernetes.NewForConfig(config)
	require.NoError(t, err)
	repointed := false
	defaultClientProvider = func(*types.PluginContext) (*kubeauth.KubeClientBundle, error) {
		repointed = true
		return &kubeauth.KubeClientBundle{Clientset: kube, RestConfig: config}, nil
	}
	borrow := func(ctx context.Context, _ resourcev2.AccessRoute, use func(context.Context, *clients.ClientSet) error) error {
		return use(ctx, &clients.ClientSet{WriteRefusal: func() error {
			if repointed {
				return resourcev2.NewError("CONFLICT", "This connection now points at another cluster. Reconnect.")
			}
			return nil
		}})
	}
	pc := testPluginContext()
	pc.Context = t.Context()
	file, err := os.CreateTemp(t.TempDir(), "terminal")
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, file.Close()) })
	options := podShellOptionsFixture()
	delete(options.Params, "containerID")
	delete(options.Params, "containerRestart")

	err = podExecHandler(borrow).TTYHandler(pc, options, file, make(chan error, 1), nil)
	assert.Equal(t, "CONFLICT", resourcev2.ErrorCode(err), "exec: %v", err)
	assert.ErrorContains(t, err, "This connection now points at another cluster. Reconnect.")

}

func TestNoTerminalCommandIsHandedOutForAFileRepointedWhileItWasMade(t *testing.T) {
	previous := defaultClientProvider
	t.Cleanup(func() { defaultClientProvider = previous })
	fixture := newNativeFixture(t)
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		assert.NoError(t, json.NewEncoder(w).Encode(fixture.pod))
	}))
	t.Cleanup(api.Close)
	fixture.config.Clusters["selected"].Server = api.URL
	fixture.reload(t)
	kube, err := kubernetes.NewForConfig(fixture.active)
	require.NoError(t, err)
	repointed := false
	defaultClientProvider = func(*types.PluginContext) (*kubeauth.KubeClientBundle, error) {
		repointed = true
		return &kubeauth.KubeClientBundle{Clientset: kube, RestConfig: fixture.active}, nil
	}
	borrow := func(ctx context.Context, _ resourcev2.AccessRoute, use func(context.Context, *clients.ClientSet) error) error {
		return use(ctx, &clients.ClientSet{WriteRefusal: func() error {
			if repointed {
				return resourcev2.NewError("CONFLICT", "This connection now points at another cluster. Reconnect.")
			}
			return nil
		}})
	}

	command, err := podExecHandler(borrow).NativeCommandHandler(fixture.ctx, fixture.opts)

	assert.True(t, repointed, "the command was made")
	assert.Equal(t, "CONFLICT", resourcev2.ErrorCode(err), "%v", err)
	assert.Nil(t, command)
}

// A start that is told to have failed holds nothing: the same terminal opened again, as at once as a press of Retry, is judged again and not told that one waits.
func TestANodeShellThatFailedToStartHoldsNothingWhenItSaysSo(t *testing.T) {
	records(t)
	borrow := func(_ context.Context, _ resourcev2.AccessRoute, use func(context.Context, *clients.ClientSet) error) error {
		return leaseOf(t.Context(), &clients.ClientSet{KubeClient: askedCluster(), WriteRefusal: func() error {
			return resourcev2.NewError("CONFLICT", "This connection now points at another cluster. Reconnect.")
		}}, use)
	}
	read, write, err := os.Pipe()
	require.NoError(t, err)
	t.Cleanup(func() { _ = write.Close(); _ = read.Close() })
	opts := nodeShellOpts("kind", "a1")
	pc := &types.PluginContext{Context: t.Context(), PluginConfig: nodeShellProvider(t, nil), Connection: &types.Connection{ID: opts.Route.Connection}}
	ended := make(chan error) // nobody hears the end of the first session before the second is opened
	defer func() {
		go func() {
			for range ended {
			}
		}()
	}()

	for range 2 {
		err = nodeSessionHandler(borrow)(pc, opts, write, ended, attachedTab())
		assert.ErrorContains(t, err, "This connection now points at another cluster. Reconnect.")
	}
}

// A Node shell makes a privileged Pod. Clients that may not write are refused before the person is asked, and again before the Pod is made: a refusal of the
// create itself is read as an answer that was lost, which names a Pod that never was.
func TestANodeShellDoesNotAskOrCreateOnClientsThatMayNotWrite(t *testing.T) {
	records(t)
	refusal := resourcev2.NewError("CONFLICT", "This connection now points at another cluster. Reconnect.")
	for _, when := range []string{"before the question", "while it was asked"} {
		t.Run(when, func(t *testing.T) {
			var moved atomic.Bool
			moved.Store(when == "before the question")
			kube := askedCluster()
			shell, err := openNodeShellWith(t, t.Context(), &clients.ClientSet{KubeClient: kube, WriteRefusal: func() error {
				if moved.Load() {
					return refusal
				}
				return nil
			}}, nodeShellProvider(t, nil), nodeShellOpts("kind", "a1"))
			if when == "while it was asked" {
				require.NoError(t, err)
				for range 2 {
					_, err = shell.out.ReadString('\n')
					require.NoError(t, err)
				}
				moved.Store(true)
				confirm(t.Context(), startKey("kind", "a1"), defaultStart)
				err = <-shell.stop
			} else if err == nil {
				said := make(chan string, 1)
				go func() {
					line, _ := shell.out.ReadString('\n')
					said <- line
				}()
				select {
				case err = <-shell.stop:
				case line := <-said:
					t.Fatalf("the terminal said %q", line)
				}
			}
			assert.Equal(t, "CONFLICT", resourcev2.ErrorCode(err), "%v", err)
			assert.Empty(t, changes(kube))
		})
	}
}
