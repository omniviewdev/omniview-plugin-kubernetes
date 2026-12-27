//go:build !windows

package resource

import (
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/connid"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

// hungHelper is the clients of a connection whose login command is running and does not end, and a patience that runs out once it runs.
func hungHelper(t *testing.T) (*clients.ClientSet, *kubeConnectionProvider) {
	t.Helper()
	server := httptest.NewTLSServer(http.NotFoundHandler())
	t.Cleanup(server.Close)
	dir := t.TempDir()
	started, release := filepath.Join(dir, "started"), filepath.Join(dir, "release")
	require.NoError(t, syscall.Mkfifo(started, 0o600))
	require.NoError(t, syscall.Mkfifo(release, 0o600))
	config := &rest.Config{
		Host:            server.URL,
		TLSClientConfig: rest.TLSClientConfig{Insecure: true},
		ExecProvider: &clientcmdapi.ExecConfig{
			APIVersion:      "client.authentication.k8s.io/v1",
			InteractiveMode: clientcmdapi.NeverExecInteractiveMode,
			Command:         "/bin/sh",
			Args:            []string{"-c", `echo > "$0"; cat "$1"`, started, release},
		},
	}
	running := make(chan struct{})
	t.Cleanup(func() { // the command ends with a login, and so does the request that waits for it
		select {
		case <-running:
		default:
			return // it never ran
		}
		writer, err := os.OpenFile(release, os.O_WRONLY, 0)
		if err == nil {
			_, _ = io.WriteString(writer, `{"apiVersion":"client.authentication.k8s.io/v1","kind":"ExecCredential","status":{"token":"t"}}`)
			_ = writer.Close()
		}
	})
	provider := &kubeConnectionProvider{answerBy: func(ctx context.Context) (context.Context, context.CancelFunc) {
		own, cancel := context.WithCancel(ctx)
		go func() {
			if command, err := os.Open(started); err == nil {
				_, _ = io.ReadAll(command)
				_ = command.Close()
				close(running)
			}
			cancel()
		}()
		return own, cancel
	}}
	return &clients.ClientSet{RESTConfig: config, DiscoveryClient: discovery.NewDiscoveryClientForConfigOrDie(config), DynamicClient: dynamic.NewForConfigOrDie(config)}, provider
}

// A login command that does not end holds every request before it is sent, and client-go waits for it whatever becomes of the request. It is the login that is
// missing and not the cluster: a check asks to sign in while the caller still listens, and a start says why it did not connect.
func TestAHungLoginCommandIsNotASilentCluster(t *testing.T) {
	t.Run("check", func(t *testing.T) {
		client, provider := hungHelper(t)

		status, err := provider.CheckConnection(t.Context(), &types.Connection{ID: "id", Name: "dev-login"}, client)

		require.NoError(t, err)
		assert.Equal(t, types.ConnectionStatusPending, status.Status)
		assert.Equal(t, types.ConnectionWaitsForLogin, status.WaitsFor)
		assert.Equal(t, "The login command has not finished. The connection needs you to sign in.", status.Error)
		assert.Equal(t, "Logging in", status.Details, "the host reads it")
	})
	t.Run("check without a limit, as of a page", func(t *testing.T) {
		client, provider := hungHelper(t)
		ran := provider.answerBy
		provider.answerBy = func(ctx context.Context) (context.Context, context.CancelFunc) {
			_, _ = ran(ctx)
			return beforeTheCallerStops(ctx)
		}
		was := checkPatience
		checkPatience = 1500 * time.Millisecond
		defer func() { checkPatience = was }()

		status, err := provider.CheckConnection(context.WithoutCancel(t.Context()), &types.Connection{ID: "id", Name: "dev-login"}, client)

		require.NoError(t, err)
		assert.Equal(t, types.ConnectionStatusPending, status.Status)
		assert.Equal(t, types.ConnectionWaitsForLogin, status.WaitsFor)
		assert.Equal(t, "Logging in", status.Details)
	})
	t.Run("start", func(t *testing.T) {
		client, provider := hungHelper(t)

		err := (&kubernetesProvider{connections: provider}).startNativeConnectionObserved(t.Context(), types.Connection{ID: "id", Name: "dev-login"}, client)

		var failed *resourcev2.ResourceOperationError
		require.ErrorAs(t, err, &failed)
		assert.Equal(t, "CONFLICT", failed.Code)
		assert.Equal(t, "The login command has not finished. Sign in, then connect again.", failed.Message)
	})
}

// The limit that a check sets itself is no caller who gave up: a cluster that does not answer is said to be one.
func TestACheckWithoutALimitSaysThatTheClusterIsSilent(t *testing.T) {
	silent := make(chan struct{})
	server := httptest.NewTLSServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		select {
		case <-silent:
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(server.Close)
	t.Cleanup(func() { close(silent) })
	was := checkPatience
	checkPatience = 300 * time.Millisecond
	t.Cleanup(func() { checkPatience = was })
	config := &rest.Config{Host: server.URL, TLSClientConfig: rest.TLSClientConfig{Insecure: true}}
	client := &clients.ClientSet{RESTConfig: config, DiscoveryClient: discovery.NewDiscoveryClientForConfigOrDie(config), DynamicClient: dynamic.NewForConfigOrDie(config)}

	status, err := new(kubeConnectionProvider).CheckConnection(context.WithoutCancel(t.Context()), &types.Connection{ID: "id", Name: "dev"}, client)

	require.NoError(t, err)
	assert.Equal(t, types.ConnectionStatusTimeout, status.Status)
	assert.Equal(t, "dev does not answer.", status.Error)

	gone, cancel := context.WithCancel(context.Background())
	cancel()
	_, err = new(kubeConnectionProvider).CheckConnection(gone, &types.Connection{ID: "id", Name: "dev"}, client)
	require.ErrorIs(t, err, context.Canceled, "a caller who gave up is told nothing of the cluster")
}

// A connection that was on starts with the login that it had. The cluster refuses it, and then the login program runs: the request was sent, and it waits for a
// person all the same.
func TestAStartWhoseOldLoginIsRefusedSaysThatItWaitsForANewOne(t *testing.T) {
	dir := t.TempDir()
	waits, program := filepath.Join(dir, "waits"), filepath.Join(dir, "login")
	writes := func(line string) {
		require.NoError(t, os.WriteFile(program+".new", []byte("#!/bin/sh\n"+line+"\n"), 0o700))
		require.NoError(t, os.Rename(program+".new", program))
	}
	writes(`echo '{"apiVersion":"client.authentication.k8s.io/v1","kind":"ExecCredential","status":{"token":"one"}}'`)
	f := newStartAgainFixture(t, &clientcmdapi.AuthInfo{Exec: &clientcmdapi.ExecConfig{APIVersion: "client.authentication.k8s.io/v1", Command: program, InteractiveMode: clientcmdapi.NeverExecInteractiveMode}})
	ctx := t.Context()
	require.NoError(t, f.start(ctx))
	require.NoError(t, f.list(ctx))
	_, err := f.provider.StopConnection(ctx, "connection")
	require.NoError(t, err)
	t.Cleanup(func() { kubeauth.EndLogin(f.path, "context") })
	require.NoError(t, syscall.Mkfifo(waits, 0o600))
	writes("echo x > " + waits + "; exec sleep 100000")
	f.takes.Store("two")
	f.provider.connections.answerBy = func(ctx context.Context) (context.Context, context.CancelFunc) {
		own, cancel := context.WithCancel(ctx)
		go func() {
			_, _ = os.ReadFile(waits) // The time is over once the program runs.
			cancel()
		}()
		return own, cancel
	}

	err = f.start(ctx)

	var failed *resourcev2.ResourceOperationError
	require.ErrorAs(t, err, &failed)
	assert.Equal(t, "CONFLICT", failed.Code)
	assert.Equal(t, "The login command has not finished. Sign in, then connect again.", failed.Message)
}

// After a login program that failed, it is seen whether the cluster answers. A check whose time runs out then waits for the cluster, and not for a login.
func TestAFailedLoginIsNoneThatIsMade(t *testing.T) {
	silent, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	t.Cleanup(func() { _ = silent.Close() })
	config := clientcmdapi.NewConfig()
	config.Clusters["c"] = &clientcmdapi.Cluster{Server: "https://" + silent.Addr().String(), InsecureSkipTLSVerify: true}
	config.AuthInfos["u"] = &clientcmdapi.AuthInfo{Exec: &clientcmdapi.ExecConfig{
		APIVersion: "client.authentication.k8s.io/v1", InteractiveMode: clientcmdapi.NeverExecInteractiveMode, Command: "/bin/sh", Args: []string{"-c", "exit 1"},
	}}
	config.Contexts["x"] = &clientcmdapi.Context{Cluster: "c", AuthInfo: "u"}
	path := filepath.Join(t.TempDir(), "kubeconfig")
	require.NoError(t, clientcmd.WriteToFile(*config, path))
	connection := &types.Connection{ID: "id", Name: "dev", Data: map[string]any{"kubeconfig": path, connid.DataKeyContext: "x"}}
	provider := &kubeConnectionProvider{answerBy: func(ctx context.Context) (context.Context, context.CancelFunc) {
		own, cancel := context.WithCancel(ctx)
		go func() {
			if conn, err := silent.Accept(); err == nil {
				t.Cleanup(func() { _ = conn.Close() })
			}
			cancel()
		}()
		return own, cancel
	}}
	client, err := provider.CreateClient(resourcev2.WithSession(t.Context(), resourcev2.Session{Connection: connection}))
	require.NoError(t, err)

	status, err := provider.CheckConnection(t.Context(), connection, client)

	require.NoError(t, err)
	assert.Equal(t, types.ConnectionStatusTimeout, status.Status)
	assert.Equal(t, "dev does not answer.", status.Error)
	assert.Empty(t, status.WaitsFor)
}

// A person closed the window that the login program waits for, and signs in again: the host stops the connection and starts it.
func TestAStopGetsPastALoginProgramThatNeverEnds(t *testing.T) {
	for name, started := range map[string]bool{"at the first start": false, "when the login is renewed": true} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			waits, program := filepath.Join(dir, "waits"), filepath.Join(dir, "login")
			writes := func(lines string) {
				require.NoError(t, os.WriteFile(program+".new", []byte("#!/bin/sh\n"+lines+"\n"), 0o700))
				require.NoError(t, os.Rename(program+".new", program))
			}
			answers := func(token string) string {
				return `echo '{"apiVersion":"client.authentication.k8s.io/v1","kind":"ExecCredential","status":{"token":"` + token + `"}}'`
			}
			hangs := "echo x > " + waits + "; exec sleep 100000"
			f := newStartAgainFixture(t, &clientcmdapi.AuthInfo{Exec: &clientcmdapi.ExecConfig{APIVersion: "client.authentication.k8s.io/v1", Command: program, InteractiveMode: clientcmdapi.NeverExecInteractiveMode}})
			ctx := t.Context()
			require.NoError(t, syscall.Mkfifo(waits, 0o600))
			pipe, err := os.OpenFile(waits, os.O_RDWR, 0)
			require.NoError(t, err)
			defer func() { _ = pipe.Close() }()
			runs := make(chan error, 1)
			go func() { _, err := pipe.Read(make([]byte, 1)); runs <- err }()
			held := make(chan error, 1)
			if started {
				writes(answers("one"))
				require.NoError(t, f.start(ctx))
				require.NoError(t, f.list(ctx))
				// In this order: a request of the plugin itself would else be refused, and make the old login once more.
				writes(hangs)
				f.takes.Store("two")
				go func() { held <- f.list(ctx) }()
			} else {
				f.takes.Store("two")
				writes(hangs)
				go func() { held <- f.start(ctx) }()
			}
			select {
			case err := <-runs:
				require.NoError(t, err)
			case err := <-held:
				t.Fatalf("it did not wait for the login program: %v", err)
			}
			state, err := nativeBoundaryGRPCClient(t, f.provider).GetConnectionStatus(ctx, "connection")
			require.NoError(t, err)
			if started {
				require.Equal(t, types.ConnectionStatusConnected, state.Status)
				require.Empty(t, state.WaitsFor, "a check says it of a connection that is up")
			} else {
				require.Equal(t, types.ConnectionStatusPending, state.Status)
				require.Equal(t, types.ConnectionWaitsForLogin, state.WaitsFor, "the browser that opens has to be somebody's")
			}
			writes(answers("two"))

			signedIn := make(chan error, 1)
			go func() {
				_, err := f.provider.StopConnection(ctx, "connection")
				if err == nil {
					err = f.start(ctx)
				}
				if err == nil {
					err = f.list(ctx)
				}
				signedIn <- err
			}()
			late := time.After(2 * time.Minute)
			for _, waited := range []struct {
				what string
				ends <-chan error
				err  bool
			}{{"the stop and the start after it", signedIn, false}, {"the request that waited for the login", held, true}} {
				select {
				case err := <-waited.ends:
					if !waited.err { // Whoever waited is told something.
						require.NoError(t, err)
					}
				case <-late:
					kubeauth.EndLogin(f.path, "context") // Or the end of the test would wait for it too.
					t.Fatalf("the stop did not end the login program: %s still waits", waited.what)
				}
			}
		})
	}
}

// The state of a start and whether its login program runs are read one after the other, and either can end between the two.
func TestAStateSaysNoLoginOfAStartThatEndedMeanwhile(t *testing.T) {
	for name, c := range map[string]struct {
		states []types.ConnectionStatusCode
		runs   bool
		want   types.ConnectionStatusCode
		waits  types.ConnectionWait
	}{
		"the login goes on":                      {states: []types.ConnectionStatusCode{types.ConnectionStatusPending, types.ConnectionStatusPending}, runs: true, want: types.ConnectionStatusPending, waits: types.ConnectionWaitsForLogin},
		"the start ended, and a renewal began":   {states: []types.ConnectionStatusCode{types.ConnectionStatusPending, types.ConnectionStatusConnected}, runs: true, want: types.ConnectionStatusConnected},
		"the start failed as the login was read": {states: []types.ConnectionStatusCode{types.ConnectionStatusPending, types.ConnectionStatusFailed}, runs: true, want: types.ConnectionStatusFailed},
		"no login runs":                          {states: []types.ConnectionStatusCode{types.ConnectionStatusPending}, want: types.ConnectionStatusPending},
		"nothing starts":                         {states: []types.ConnectionStatusCode{types.ConnectionStatusConnected}, runs: true, want: types.ConnectionStatusConnected},
	} {
		t.Run(name, func(t *testing.T) {
			read := 0
			status, err := stateWithLogin(func() (types.ConnectionStatus, error) {
				read++
				return types.ConnectionStatus{Connection: &types.Connection{ID: "a"}, Status: c.states[read-1]}, nil
			}, func(*types.Connection) bool { return c.runs })
			require.NoError(t, err)
			assert.Equal(t, c.want, status.Status)
			assert.Equal(t, c.waits, status.WaitsFor)
			assert.Equal(t, len(c.states), read)
		})
	}
}
