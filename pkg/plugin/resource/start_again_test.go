package resource

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"

	"github.com/omniview/kubernetes/pkg/connid"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
)

// startAgainFixture is a started connection to an API server that takes one token.
type startAgainFixture struct {
	provider *kubernetesProvider
	takes    atomic.Value
	path     string
	config   *clientcmdapi.Config
}

func newStartAgainFixture(t *testing.T, user *clientcmdapi.AuthInfo) *startAgainFixture {
	t.Helper()
	f := &startAgainFixture{path: filepath.Join(t.TempDir(), "kubeconfig"), config: clientcmdapi.NewConfig()}
	f.takes.Store("one")
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Header.Get("Authorization") != "Bearer "+f.takes.Load().(string) {
			w.WriteHeader(http.StatusUnauthorized)
			_ = json.NewEncoder(w).Encode(map[string]any{"kind": "Status", "apiVersion": "v1", "code": 401})
			return
		}
		answer := map[string]any{"kind": "PodList", "apiVersion": "v1", "metadata": map[string]any{}, "items": []any{}}
		switch r.URL.Path {
		case "/apis/authentication.k8s.io/v1/selfsubjectreviews":
			answer = map[string]any{"kind": "SelfSubjectReview", "status": map[string]any{"userInfo": map[string]any{"username": "somebody"}}}
		case "/version":
			answer = map[string]any{"major": "1", "minor": "33", "gitVersion": "v1.33.0"}
		case "/api":
			answer = map[string]any{"kind": "APIVersions", "versions": []string{"v1"}}
		case "/apis":
			answer = map[string]any{"kind": "APIGroupList", "apiVersion": "v1", "groups": []any{}}
		case "/api/v1":
			answer = map[string]any{"kind": "APIResourceList", "groupVersion": "v1", "resources": []any{
				map[string]any{"name": "pods", "namespaced": true, "kind": "Pod", "verbs": []string{"get", "list"}}}}
		}
		_ = json.NewEncoder(w).Encode(answer)
	}))
	t.Cleanup(server.Close)
	f.config.Clusters["cluster"] = &clientcmdapi.Cluster{Server: server.URL, InsecureSkipTLSVerify: true}
	f.config.AuthInfos["user"] = user
	f.config.Contexts["context"] = &clientcmdapi.Context{Cluster: "cluster", AuthInfo: "user"}
	f.config.CurrentContext = "context"
	require.NoError(t, clientcmd.WriteToFile(*f.config, f.path))

	provider, err := newKubernetesProvider(zap.NewNop().Sugar(), func(string) {})
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, provider.Close()) })
	require.NoError(t, provider.ApplyConnections(t.Context(), []types.Connection{{ID: "connection", Name: "context", Data: map[string]any{"kubeconfig": f.path, connid.DataKeyContext: "context"}}}))
	f.provider = provider
	return f
}

func (f *startAgainFixture) start(ctx context.Context) error {
	_, err := f.provider.StartConnection(ctx, "connection")
	return err
}

func (f *startAgainFixture) list(ctx context.Context) error {
	return f.provider.WithClient(ctx, resourcev2.AccessRoute{Connection: "connection"}, func(ctx context.Context, client *clients.ClientSet) error {
		_, err := client.Clientset.CoreV1().Pods("ns").List(ctx, metav1.ListOptions{})
		return err
	})
}

// A host before the one that stops a refused connection first only starts it again, and that joins the clients that are there.
func TestSignInWorksWhereTheHostOnlyStartsAgain(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the login program is a shell script")
	}
	dir := t.TempDir()
	runs, token, program := filepath.Join(dir, "runs"), filepath.Join(dir, "token"), filepath.Join(dir, "login")
	require.NoError(t, os.WriteFile(token, []byte("one"), 0o600))
	require.NoError(t, os.WriteFile(program, []byte("#!/bin/sh\necho x >> "+runs+`
echo '{"apiVersion":"client.authentication.k8s.io/v1","kind":"ExecCredential","status":{"token":"'"$(cat `+token+`)"'"}}'
`), 0o700))
	ran := func() int {
		text, err := os.ReadFile(runs)
		require.NoError(t, err)
		return strings.Count(string(text), "x")
	}
	f := newStartAgainFixture(t, &clientcmdapi.AuthInfo{Exec: &clientcmdapi.ExecConfig{APIVersion: "client.authentication.k8s.io/v1", Command: program, InteractiveMode: clientcmdapi.NeverExecInteractiveMode}})
	ctx := t.Context()
	require.NoError(t, f.start(ctx))
	require.NoError(t, f.list(ctx))
	f.takes.Store("two")
	require.Error(t, f.list(ctx))
	refused := ran()
	require.NoError(t, os.WriteFile(token, []byte("two"), 0o600))
	for range 5 {
		require.NoError(t, f.start(ctx))
	}
	require.NoError(t, f.list(ctx))
	require.NoError(t, f.start(ctx))
	require.NoError(t, f.list(ctx))
	require.Equal(t, refused+1, ran(), "the pages that start it by themselves share one login")
}

func TestAConnectionWhoseLoginIsMadeOnceMoreSaysSo(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the login program is a shell script")
	}
	program := filepath.Join(t.TempDir(), "login")
	ends := time.Now().Add(5 * time.Second)
	require.NoError(t, os.WriteFile(program, []byte(`#!/bin/sh
echo '{"apiVersion":"client.authentication.k8s.io/v1","kind":"ExecCredential","status":{"token":"one","expirationTimestamp":"`+ends.UTC().Format(time.RFC3339Nano)+`"}}'
`), 0o700))
	f := newStartAgainFixture(t, &clientcmdapi.AuthInfo{Exec: &clientcmdapi.ExecConfig{APIVersion: "client.authentication.k8s.io/v1", Command: program, InteractiveMode: clientcmdapi.NeverExecInteractiveMode}})
	ctx := t.Context()
	require.NoError(t, f.start(ctx))
	require.NoError(t, os.WriteFile(program, []byte("#!/bin/sh\nexit 1\n"), 0o700))
	time.Sleep(time.Until(ends) + 5100*time.Millisecond)
	status, err := f.provider.CheckConnection(ctx, "connection")
	require.NoError(t, err)
	require.Equal(t, types.ConnectionStatusPending, status.Status, "nobody has to sign in yet, and the cluster is not away")
	require.Equal(t, types.ConnectionWaitsForLogin, status.WaitsFor)
	require.Equal(t, "Logging in", status.Error)
	require.Equal(t, "Logging in", status.Details, "the host reads it")
}

func TestAnotherLoginInTheKubeconfigSaysWhatHelps(t *testing.T) {
	f := newStartAgainFixture(t, &clientcmdapi.AuthInfo{Token: "one"})
	ctx := t.Context()
	require.NoError(t, f.start(ctx))
	f.takes.Store("two")
	require.Error(t, f.list(ctx))
	require.NoError(t, f.start(ctx), "the same login: there is nothing to say")
	f.config.AuthInfos["user"].Token = "two"
	require.NoError(t, clientcmd.WriteToFile(*f.config, f.path))
	err := f.start(ctx)
	require.Equal(t, "CONFLICT", resourcev2.ErrorCode(err))
	require.ErrorContains(t, err, "The kubeconfig has another login now. Disconnect, then connect.")
	_, err = f.provider.StopConnection(ctx, "connection")
	require.NoError(t, err)
	require.NoError(t, f.start(ctx))
	require.NoError(t, f.list(ctx))
}

// A person closed the window that the login program waits for, and signs in again: the host stops the connection and starts it.
func TestAStopGetsPastALoginProgramThatNeverEnds(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the login program is a shell script")
	}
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
			hangs := "echo x > " + waits + "; exec sleep 120"
			f := newStartAgainFixture(t, &clientcmdapi.AuthInfo{Exec: &clientcmdapi.ExecConfig{APIVersion: "client.authentication.k8s.io/v1", Command: program, InteractiveMode: clientcmdapi.NeverExecInteractiveMode}})
			ctx := t.Context()
			var held sync.WaitGroup
			if started {
				writes(answers("one"))
				require.NoError(t, f.start(ctx))
				require.NoError(t, f.list(ctx))
				f.takes.Store("two")
				writes(hangs)
				held.Go(func() { _ = f.list(ctx) })
			} else {
				f.takes.Store("two")
				writes(hangs)
				held.Go(func() { _ = f.start(ctx) })
			}
			require.Eventually(t, func() bool { _, err := os.Stat(waits); return err == nil }, 20*time.Second, 10*time.Millisecond)
			writes(answers("two"))

			began := time.Now()
			_, err := f.provider.StopConnection(ctx, "connection")
			require.NoError(t, err)
			require.NoError(t, f.start(ctx))
			require.NoError(t, f.list(ctx))
			require.Less(t, time.Since(began), 30*time.Second)
			held.Wait() // Whoever waited is told something, and does not wait for good.
		})
	}
}

// A check whose request was refused waits for the login that is made then, and does not call the cluster silent.
func TestACheckThatMeetsTheEndOfALoginSaysThatOneIsMade(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the login program is a shell script")
	}
	program := filepath.Join(t.TempDir(), "login")
	writes := func(lines string) {
		require.NoError(t, os.WriteFile(program+".new", []byte("#!/bin/sh\n"+lines+"\n"), 0o700))
		require.NoError(t, os.Rename(program+".new", program))
	}
	writes(`echo '{"apiVersion":"client.authentication.k8s.io/v1","kind":"ExecCredential","status":{"token":"one"}}'`)
	f := newStartAgainFixture(t, &clientcmdapi.AuthInfo{Exec: &clientcmdapi.ExecConfig{APIVersion: "client.authentication.k8s.io/v1", Command: program, InteractiveMode: clientcmdapi.NeverExecInteractiveMode}})
	ctx := t.Context()
	require.NoError(t, f.start(ctx))
	require.NoError(t, f.list(ctx))
	was := checkPatience
	checkPatience = 3 * time.Second
	t.Cleanup(func() { checkPatience = was })
	writes("exec sleep 120")
	f.takes.Store("two")
	status, err := f.provider.CheckConnection(context.WithoutCancel(ctx), "connection")
	require.NoError(t, err)
	require.Equal(t, types.ConnectionStatusPending, status.Status, status.Error)
	require.Equal(t, types.ConnectionWaitsForLogin, status.WaitsFor)
	require.Equal(t, "Logging in", status.Details)
	_, err = f.provider.StopConnection(ctx, "connection")
	require.NoError(t, err)
}

// A login program that cannot be started is no login that a person can make: the start names the program, by its name alone.
func TestAStartNamesTheLoginProgramThatCannotBeStarted(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the login program is a shell script")
	}
	program := filepath.Join(t.TempDir(), "kubelogin")
	f := newStartAgainFixture(t, &clientcmdapi.AuthInfo{Exec: &clientcmdapi.ExecConfig{
		APIVersion: "client.authentication.k8s.io/v1", Command: program, Args: []string{"--secret=x"}, InstallHint: "Get it there.",
		InteractiveMode: clientcmdapi.NeverExecInteractiveMode,
	}})
	fault := func() resourcev2.ResourceOperationError {
		var said *resourcev2.ResourceOperationError
		require.ErrorAs(t, f.start(t.Context()), &said)
		return resourcev2.ResourceOperationError{Code: said.Code, Message: said.Message}
	}
	require.Equal(t, resourcev2.ResourceOperationError{Code: "INVALID_REQUEST", Message: "kubelogin not found."}, fault())
	require.NoError(t, os.WriteFile(program, []byte("#!/bin/sh\necho 'words of the program' >&2; exit 1\n"), 0o600))
	require.Equal(t, resourcev2.ResourceOperationError{Code: "INVALID_REQUEST", Message: "kubelogin can't be run."}, fault())
	require.NoError(t, os.Chmod(program, 0o700))
	require.Equal(t, resourcev2.ResourceOperationError{Code: "UNAUTHORIZED", Message: signInAgain}, fault(), "it ran, and a person can sign in")
	require.NoError(t, os.WriteFile(program, []byte(`#!/bin/sh
echo '{"apiVersion":"client.authentication.k8s.io/v1","kind":"ExecCredential","status":{"token":"one"}}'
`), 0o700))
	require.NoError(t, f.start(t.Context()))
}
