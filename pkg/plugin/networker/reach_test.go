package networker

import (
	"context"
	"crypto/tls"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/rest"

	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

// tunnel is what a proxy does for CONNECT. It takes the connection over before it answers: whoever hears the answer sends at once, and the server would read of
// that ahead.
func tunnel(w http.ResponseWriter, host string) {
	to, err := net.Dial("tcp", host)
	if err != nil {
		w.WriteHeader(http.StatusBadGateway)
		return
	}
	defer func() { _ = to.Close() }()
	from, read, err := http.NewResponseController(w).Hijack()
	if err != nil {
		return
	}
	defer func() { _ = from.Close() }()
	_, _ = io.WriteString(from, "HTTP/1.1 200 OK\r\n\r\n")
	go func() {
		_, _ = io.Copy(to, read)
		_ = to.Close()
	}()
	_, _ = io.Copy(from, to)
}

func TestAClusterIsReachedWithoutALogin(t *testing.T) {
	var requests, tunnels atomic.Int32
	api := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { requests.Add(1) }))
	t.Cleanup(api.Close)
	refusing := false
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		tunnels.Add(1)
		if r.Method != http.MethodConnect || refusing {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		tunnel(w, r.Host)
	}))
	t.Cleanup(proxy.Close)
	by, err := url.Parse(proxy.URL)
	require.NoError(t, err)
	away := httptest.NewTLSServer(nil)
	away.Close()

	direct := func(*http.Request) (*url.URL, error) { return nil, nil }
	proxied := http.ProxyURL(by)
	require.True(t, kubeauth.Reachable(t.Context(), &rest.Config{Host: api.URL, Proxy: direct}), "its certificate is not asked about")
	require.True(t, kubeauth.Reachable(t.Context(), &rest.Config{Host: strings.TrimPrefix(api.URL, "https://"), Proxy: direct}))
	require.False(t, kubeauth.Reachable(t.Context(), &rest.Config{Host: away.URL, Proxy: direct}))
	require.True(t, kubeauth.Reachable(t.Context(), &rest.Config{Host: api.URL, Proxy: proxied}))
	require.False(t, kubeauth.Reachable(t.Context(), &rest.Config{Host: away.URL, Proxy: proxied}), "the proxy answers, and the cluster does not")
	refusing = true
	require.False(t, kubeauth.Reachable(t.Context(), &rest.Config{Host: api.URL, Proxy: proxied}))
	require.EqualValues(t, 3, tunnels.Load())
	require.Zero(t, requests.Load())
}

func TestABalancerBeforeAClusterThatIsAwayIsNoAnswer(t *testing.T) {
	for name, takes := range map[string]func(net.Conn){
		"it hangs up": func(conn net.Conn) { _ = conn.Close() },
		"it reads and hangs up": func(conn net.Conn) {
			_, _ = conn.Read(make([]byte, 1024))
			_ = conn.Close()
		},
	} {
		t.Run(name, func(t *testing.T) {
			door, err := net.Listen("tcp", "127.0.0.1:0")
			require.NoError(t, err)
			t.Cleanup(func() { _ = door.Close() })
			go func() {
				for {
					conn, err := door.Accept()
					if err != nil {
						return
					}
					takes(conn)
				}
			}()
			require.False(t, kubeauth.Reachable(t.Context(), &rest.Config{Host: "https://" + door.Addr().String()}))
		})
	}
}

func TestForwardsOfAConnectionShareALoginThatFailed(t *testing.T) {
	gate := &loginGate{asking: map[string]chan struct{}{}, failed: map[string]time.Time{}}
	clock := &fakeClock{now: time.Unix(1000, 0)}
	var asked atomic.Int32
	begun, release := make(chan struct{}), make(chan struct{})
	ask := func() error {
		if asked.Add(1) == 1 {
			close(begun)
			<-release
		}
		return apierrors.NewUnauthorized("expired")
	}
	errs := make(chan error, 10)
	var all sync.WaitGroup
	all.Go(func() { errs <- gate.pass(t.Context(), "a", clock.Now, ask) })
	<-begun
	for range 9 {
		all.Go(func() { errs <- gate.pass(t.Context(), "a", clock.Now, ask) })
	}
	require.NoError(t, gate.pass(t.Context(), "b", clock.Now, func() error { return nil }), "another connection does not wait")
	close(release)
	all.Wait()
	for range 10 {
		require.ErrorIs(t, <-errs, errLoginFailed)
	}
	require.EqualValues(t, 1, asked.Load())

	worked := func() error { return nil }
	require.ErrorIs(t, gate.pass(t.Context(), "a", clock.Now, worked), errLoginFailed)
	clock.Advance(loginMemory)
	require.NoError(t, gate.pass(t.Context(), "a", clock.Now, worked))

	require.ErrorIs(t, gate.pass(t.Context(), "a", clock.Now, ask), errLoginFailed)
	gate.worked("a")
	require.NoError(t, gate.pass(t.Context(), "a", clock.Now, worked), "a person started a forward")
	refused := errors.New("connection refused")
	require.Equal(t, refused, gate.pass(t.Context(), "a", clock.Now, func() error { return refused }), "what is no login is told as it is")
}

func TestAPathThatIsRefusedIsNoFailedLoginOfTheOthers(t *testing.T) {
	gate := &loginGate{asking: map[string]chan struct{}{}, failed: map[string]time.Time{}}
	refused := apierrors.NewUnauthorized(kubeauth.PathRefused)
	require.Equal(t, error(refused), gate.pass(t.Context(), "a", time.Now, func() error { return refused }))
	require.NoError(t, gate.pass(t.Context(), "a", time.Now, func() error { return nil }), "another forward of the connection goes on")
}

// withLogin gives the cluster a login command that prints the token in a file and counts its runs. Without the file it fails.
func (c *cluster) withLogin(t *testing.T, token string, expires time.Duration) (file string, runs func() int) {
	t.Helper()
	dir := t.TempDir()
	file, log, script := filepath.Join(dir, "token"), filepath.Join(dir, "runs"), filepath.Join(dir, "login")
	require.NoError(t, os.WriteFile(file, []byte(token), 0o600))
	expiry := ""
	if expires > 0 {
		expiry = fmt.Sprintf(`,"expirationTimestamp":"%s"`, time.Now().Add(expires).UTC().Format(time.RFC3339))
	}
	require.NoError(t, os.WriteFile(script, []byte(fmt.Sprintf(`#!/bin/sh
echo run >> '%s'
token=$(cat '%s') || { sleep 3.2; exit 1; } # as one that asks a person, and is not run again
echo '{"apiVersion":"client.authentication.k8s.io/v1","kind":"ExecCredential","status":{"token":"'"$token"'"%s}}'
`, log, file, expiry)), 0o700))
	c.token, c.login = token, &clientcmdapi.ExecConfig{APIVersion: "client.authentication.k8s.io/v1", Command: script, InteractiveMode: clientcmdapi.NeverExecInteractiveMode}
	return file, func() int {
		text, _ := os.ReadFile(log)
		return strings.Count(string(text), "run")
	}
}

func (c *cluster) forwardService(t *testing.T, ctx context.Context) <-chan error {
	t.Helper()
	result, _ := c.forward(t, ctx, &WorkloadResourceForwarder{}, "k8s:/services", "web", map[string]any{"spec": map[string]any{"selector": map[string]any{"app": "web"}}})
	<-result.Ready
	next(t, c.tunnels)
	next(t, c.watched)
	return result.ErrCh
}

func TestForwardsThatLoseTheirTunnelsRunALoginThatFailsOnce(t *testing.T) {
	c := newCluster(t, "web")
	c.selector = map[string]string{"app": "web"}
	file, runs := c.withLogin(t, "one", 5*time.Second)
	expired := time.Now().Add(6 * time.Second)
	ends := []<-chan error{c.forwardService(t, t.Context()), c.forwardService(t, t.Context()), c.forwardService(t, t.Context())}
	require.Equal(t, 1, runs(), "client-go shares a login that worked")
	require.NoError(t, os.Remove(file))
	time.Sleep(time.Until(expired))
	for range ends {
		c.cut <- struct{}{}
	}
	for _, end := range ends {
		require.EqualError(t, drain(t, end), "Login failed")
	}
	require.Equal(t, 2, runs(), "one more for all three")
}

func TestAForwardGoesOnWithTheLoginThatFollowsARefusal(t *testing.T) {
	c := newCluster(t, "web")
	c.selector = map[string]string{"app": "web"}
	file, runs := c.withLogin(t, "one", 0)
	end := c.forwardService(t, t.Context())
	require.NoError(t, os.WriteFile(file, []byte("two"), 0o600))
	c.mu.Lock()
	c.token = "two"
	c.mu.Unlock()
	c.cut <- struct{}{}
	require.Equal(t, "web", next(t, c.tunnels))
	require.Equal(t, 2, runs())
	select {
	case err := <-end:
		t.Fatalf("the forward ended: %v", err)
	default:
	}
}

func TestTheProxyIsTrustedAsTheConnectionSays(t *testing.T) {
	api := httptest.NewTLSServer(nil)
	t.Cleanup(api.Close)
	proxy := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { tunnel(w, r.Host) }))
	proxy.StartTLS()
	t.Cleanup(proxy.Close)
	by, err := url.Parse(proxy.URL)
	require.NoError(t, err)
	ca := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: proxy.Certificate().Raw})
	file := filepath.Join(t.TempDir(), "ca.crt")
	require.NoError(t, os.WriteFile(file, ca, 0o600))
	away := httptest.NewTLSServer(nil)
	away.Close()
	for name, c := range map[string]struct {
		trust rest.TLSClientConfig
		host  string
		want  bool
	}{
		"not at all":             {rest.TLSClientConfig{}, api.URL, false},
		"without a check":        {rest.TLSClientConfig{Insecure: true}, api.URL, true},
		"by the CA in it":        {rest.TLSClientConfig{CAData: ca}, api.URL, true},
		"by a CA file":           {rest.TLSClientConfig{CAFile: file}, api.URL, true},
		"and the cluster is off": {rest.TLSClientConfig{Insecure: true}, away.URL, false},
	} {
		t.Run(name, func(t *testing.T) {
			require.Equal(t, c.want, kubeauth.Reachable(t.Context(), &rest.Config{Host: c.host, Proxy: http.ProxyURL(by), TLSClientConfig: c.trust}))
		})
	}
}

// What a real request sends for its way, the look sends too: a router that goes by the name of the server hangs up at one that it does not know.
func TestALookTakesTheWayOfARealRequest(t *testing.T) {
	api := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"major":"1","minor":"33"}`)
	}))
	var known atomic.Int32
	api.TLS = &tls.Config{GetConfigForClient: func(hello *tls.ClientHelloInfo) (*tls.Config, error) {
		if hello.ServerName != "example.com" {
			_ = hello.Conn.Close()
			return nil, errors.New("no such name")
		}
		known.Add(1)
		return nil, nil
	}}
	api.StartTLS()
	t.Cleanup(api.Close)
	ca := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: api.Certificate().Raw})
	for name, want := range map[string]bool{"example.com": true, "": false} {
		config := &rest.Config{Host: api.URL, TLSClientConfig: rest.TLSClientConfig{CAData: ca, ServerName: name}}
		client, err := discovery.NewDiscoveryClientForConfig(config)
		require.NoError(t, err)
		_, err = client.ServerVersion()
		require.Equal(t, want, err == nil, "a real request: %v", err)
		require.Equal(t, want, kubeauth.Reachable(t.Context(), config), "the look")
	}
	require.EqualValues(t, 2, known.Load())

	dialed := false
	config := &rest.Config{Host: "https://nowhere.invalid", TLSClientConfig: rest.TLSClientConfig{CAData: ca, ServerName: "example.com"},
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			dialed = true
			return new(net.Dialer).DialContext(ctx, network, api.Listener.Addr().String())
		}}
	require.True(t, kubeauth.Reachable(t.Context(), config))
	require.True(t, dialed)
}
