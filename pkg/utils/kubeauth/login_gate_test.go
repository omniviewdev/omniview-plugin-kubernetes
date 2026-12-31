package kubeauth

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"math/big"
	"net"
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

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	authenticationv1 "k8s.io/api/authentication/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"

	"github.com/omniview/kubernetes/pkg/diag"
)

// signedIn is an API server that takes one token, with a login program that counts its runs and answers what the test says.
type signedIn struct {
	*httptest.Server
	dir string
	// takes is the token that the server takes now.
	takes atomic.Value
	// refuses is a path that is refused with any login.
	refuses atomic.Value
	asked   atomic.Int64
	behind  *http.Server
	// mute has it drop the question who the login is, and anyone has it answer that to everyone.
	mute, anyone atomic.Bool
	// guarded has a gateway refuse a login in place of the server, for whatever is asked.
	guarded atomic.Bool
	// blocks is the status with which a gateway answers that question in its place, and words what it says.
	blocks atomic.Int32
	words  atomic.Value
}

func newSignedIn(t *testing.T) *signedIn {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("the login program is a shell script")
	}
	s := &signedIn{dir: t.TempDir()}
	s.takes.Store("one")
	s.refuses.Store("none")
	s.words.Store("blocked")
	s.Server = httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.asked.Add(1)
		asks := strings.HasSuffix(r.URL.Path, "/selfsubjectreviews")
		if code := int(s.blocks.Load()); asks && code != 0 {
			w.WriteHeader(code)
			_, _ = io.WriteString(w, s.words.Load().(string))
			return
		}
		if asks && s.mute.Load() {
			panic(http.ErrAbortHandler)
		}
		if asks && s.anyone.Load() {
			_, _ = io.WriteString(w, `{"kind":"SelfSubjectReview","status":{"userInfo":{"username":"system:anonymous"}}}`)
			return
		}
		if s.guarded.Load() && r.Header.Get("Authorization") != "Bearer "+s.takes.Load().(string) {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = io.WriteString(w, "<html>log in")
			return
		}
		w.Header().Set("Content-Type", "application/json")
		if r.Header.Get("Authorization") != "Bearer "+s.takes.Load().(string) || strings.HasPrefix(r.URL.Path, s.refuses.Load().(string)) {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = io.WriteString(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Unauthorized","message":"Unauthorized","code":401}`)
			return
		}
		if asks {
			_, _ = io.WriteString(w, `{"kind":"SelfSubjectReview","status":{"userInfo":{"username":"somebody"}}}`)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"kind": "PodList", "apiVersion": "v1", "metadata": map[string]any{}, "items": []any{}})
	}))
	s.StartTLS()
	door, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	s.let(door)
	s.URL = "https://" + door.Addr().String()
	t.Cleanup(func() {
		_ = s.behind.Close()
		s.Close()
	})
	s.answers(t, "one")
	return s
}

// away takes the server off the network until the answer is called: nothing listens at its address.
func (s *signedIn) away(t *testing.T) (back func()) {
	t.Helper()
	address := strings.TrimPrefix(s.URL, "https://")
	require.NoError(t, s.behind.Close())
	return func() {
		door, err := net.Listen("tcp", address)
		require.NoError(t, err)
		s.let(door)
	}
}

// let serves what comes in by the door.
func (s *signedIn) let(door net.Listener) {
	server, secure := &http.Server{Handler: s.Config.Handler}, tls.NewListener(door, s.TLS.Clone())
	s.behind = server
	go func() { _ = server.Serve(secure) }()
}

// program has the login program do what the lines say, after it counted itself.
func (s *signedIn) program(t *testing.T, lines string) {
	t.Helper()
	path := filepath.Join(s.dir, "login")
	script := "#!/bin/sh\necho x >> " + filepath.Join(s.dir, "runs") + "\n" + lines + "\n"
	require.NoError(t, os.WriteFile(path+".new", []byte(script), 0o700))
	require.NoError(t, os.Rename(path+".new", path))
}

func (s *signedIn) answers(t *testing.T, token string) {
	t.Helper()
	s.program(t, `echo '{"apiVersion":"client.authentication.k8s.io/v1","kind":"ExecCredential","status":{"token":"`+token+`"}}'`)
}

func (s *signedIn) runs(t *testing.T) int {
	t.Helper()
	runs, err := os.ReadFile(filepath.Join(s.dir, "runs"))
	if !os.IsNotExist(err) {
		require.NoError(t, err)
	}
	return strings.Count(string(runs), "x")
}

// kubeconfig has a context for each name, whose user is this one.
func (s *signedIn) kubeconfig(t *testing.T, user map[string]any, names ...string) string {
	t.Helper()
	config := map[string]any{"apiVersion": "v1", "kind": "Config", "users": []any{map[string]any{"name": "u", "user": user}},
		"clusters": []any{map[string]any{"name": "c", "cluster": map[string]any{"server": s.URL, "insecure-skip-tls-verify": true}}}}
	var contexts []any
	for _, name := range names {
		contexts = append(contexts, map[string]any{"name": name, "context": map[string]any{"cluster": "c", "user": "u"}})
	}
	config["contexts"] = contexts
	data, err := json.Marshal(config)
	require.NoError(t, err)
	path := filepath.Join(t.TempDir(), "config")
	require.NoError(t, os.WriteFile(path, data, 0o600))
	return path
}

func (s *signedIn) byProgram() map[string]any {
	return map[string]any{"exec": map[string]any{"apiVersion": "client.authentication.k8s.io/v1", "command": filepath.Join(s.dir, "login"), "interactiveMode": "Never"}}
}

// connection is the clients of one: those of its pages, and those that logs, forwards and shells build beside them.
type connection struct {
	pages, beside *KubeClientBundle
	gate          *loginGate
	path, name    string
}

func start(t *testing.T, path, name string) *connection {
	t.Helper()
	loginGates.mu.Lock()
	if kept, ok := loginGates.m[[2]string{path, name}]; ok {
		kept.gate.mu.Lock()
		kept.gate.ran = time.Time{} // It is a while ago.
		kept.gate.mu.Unlock()
	}
	loginGates.mu.Unlock()
	pages, err := LoadResourceKubeClients(t.Context(), path, name)
	require.NoError(t, err)
	beside, err := LoadKubeClients(t.Context(), path, name)
	require.NoError(t, err)
	loginGates.mu.Lock()
	defer loginGates.mu.Unlock()
	return &connection{pages, beside, loginGates.m[[2]string{path, name}].gate, path, name}
}

func list(ctx context.Context, clientset *kubernetes.Clientset) error {
	_, err := clientset.CoreV1().Pods("ns").List(ctx, metav1.ListOptions{})
	return err
}

// all asks with every client of the connection, many at a time, and returns what each heard.
func (c *connection) all(t *testing.T, times int) []error {
	t.Helper()
	extra, err := kubernetes.NewForConfig(c.beside.RestConfig) // as a metrics client is built
	require.NoError(t, err)
	var wait sync.WaitGroup
	var mu sync.Mutex
	var heard []error
	for range times {
		for _, clientset := range []*kubernetes.Clientset{c.pages.Clientset, c.pages.StreamingClientset, c.beside.Clientset, extra} {
			wait.Go(func() {
				err := list(t.Context(), clientset)
				mu.Lock()
				defer mu.Unlock()
				heard = append(heard, err)
			})
		}
	}
	wait.Wait()
	return heard
}

func (g *loginGate) at(now time.Time) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.now, g.up = func() time.Time { return now }, func() time.Duration { return now.Sub(started) }
}

func TestARefusedLoginRunsItsProgramOnceForEachStart(t *testing.T) {
	server := newSignedIn(t)
	server.takes.Store("another")
	path := server.kubeconfig(t, server.byProgram(), "x")
	for press := 1; press <= 3; press++ {
		before := server.runs(t)
		c := start(t, path, "x")
		for range 5 {
			for _, err := range c.all(t, 5) {
				require.True(t, apierrors.IsUnauthorized(err), "%v", err)
			}
		}
		require.Equal(t, 1, server.runs(t)-before, "press %d", press)
		asked := server.asked.Load()
		c.gate.at(time.Now().Add(24 * time.Hour))
		for _, err := range c.all(t, 5) {
			require.True(t, apierrors.IsUnauthorized(err), "%v", err)
		}
		require.Equal(t, asked, server.asked.Load(), "a closed gate sends nothing")
		require.Equal(t, 1, server.runs(t)-before)
	}
}

func TestALoginThatRunsOutIsRenewedWithoutAWord(t *testing.T) {
	server := newSignedIn(t)
	c := start(t, server.kubeconfig(t, server.byProgram(), "x"), "x")
	for _, token := range []string{"one", "two", "three"} {
		server.answers(t, token)
		before := server.runs(t)
		server.takes.Store(token)
		for _, err := range c.all(t, 10) {
			require.NoError(t, err)
		}
		require.Equal(t, 1, server.runs(t)-before, "one run for all that asked at once")
	}
}

func TestANewStartOpensTheGate(t *testing.T) {
	server := newSignedIn(t)
	path := server.kubeconfig(t, server.byProgram(), "x")
	c := start(t, path, "x")
	server.takes.Store("two")
	require.True(t, apierrors.IsUnauthorized(c.all(t, 1)[0]))
	server.answers(t, "two")
	require.True(t, apierrors.IsUnauthorized(c.all(t, 1)[0]), "nothing opens it by itself")
	_, err := LoadKubeClients(t.Context(), path, "x")
	require.NoError(t, err)
	require.True(t, apierrors.IsUnauthorized(c.all(t, 1)[0]), "a log or a forward that opens is no start")
	again := start(t, path, "x")
	for _, err := range append(again.all(t, 2), c.all(t, 2)...) {
		require.NoError(t, err)
	}
}

func TestAKubeconfigThatWasWrittenOpensTheGate(t *testing.T) {
	server := newSignedIn(t)
	c := start(t, server.kubeconfig(t, server.byProgram(), "x"), "x")
	server.takes.Store("two")
	c.all(t, 1)
	server.answers(t, "two")
	data, err := os.ReadFile(c.path)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(c.path, append(data, '\n'), 0o600))
	c.gate.at(time.Now().Add(2 * loginFileLook))
	for _, err := range c.all(t, 2) {
		require.NoError(t, err)
	}
}

func TestAProgramThatFailsForAPersonIsNotRunAgainByItself(t *testing.T) {
	server := newSignedIn(t)
	server.program(t, "exit 255")
	c := start(t, server.kubeconfig(t, server.byProgram(), "x"), "x")
	now := time.Now()
	for _, later := range []time.Duration{0, loginAgain, 24 * time.Hour} {
		now = now.Add(later)
		c.gate.at(now)
		for _, err := range c.all(t, 10) {
			require.ErrorContains(t, err, "getting credentials: exec: executable")
			require.True(t, diag.LoginFailed(err))
		}
		require.Equal(t, 1, server.runs(t))
	}
	server.answers(t, "one")
	for _, err := range start(t, c.path, "x").all(t, 3) {
		require.NoError(t, err)
	}
	require.Equal(t, 2, server.runs(t))
}

func TestALoginThatFailsQuicklyWhenItIsRenewedIsMadeOnceMore(t *testing.T) {
	for name, heals := range map[string]bool{"and works then": true, "and fails again": false} {
		for how, ends := range map[string]func(*lawful){"refused": func(l *lawful) { l.takes = "two" }, "over": func(l *lawful) { l.held, l.takes = "", "two" }} {
			t.Run(how+" "+name, func(t *testing.T) {
				l := newLawful()
				l.gate.start()
				require.NoError(t, l.ask(http.MethodGet, "pods"))
				ticks(time.Minute)(l)
				ends(l)
				l.makes = ""
				for range 5 {
					err := l.ask(http.MethodGet, "pods")
					require.ErrorIs(t, err, ErrLoggingIn)
					require.False(t, diag.LoginFailed(err), "nobody has to do anything yet")
				}
				require.Equal(t, 2, l.runs)
				ticks(loginAgain - time.Millisecond)(l)
				require.ErrorIs(t, l.ask(http.MethodGet, "pods"), ErrLoggingIn)
				if heals {
					l.makes = "two"
				}
				ticks(time.Millisecond)(l)
				for range 5 {
					err := l.ask(http.MethodGet, "pods")
					require.Equal(t, !heals, err != nil && diag.LoginFailed(err), "%v", err)
					ticks(time.Hour)(l)
				}
				require.Equal(t, 3, l.runs)
			})
		}
	}
}

func TestALoginThatAPersonGaveUpWhenItWasRenewedIsNotMadeOnceMore(t *testing.T) {
	l := newLawful()
	l.gate.start()
	require.NoError(t, l.ask(http.MethodGet, "pods"))
	l.takes, l.makes, l.took = "two", "", loginQuick
	for range 5 {
		require.True(t, diag.LoginFailed(l.ask(http.MethodGet, "pods")))
		ticks(time.Hour)(l)
	}
	require.Equal(t, 2, l.runs)
}

func TestAllWaitForAPersonWhoSignsIn(t *testing.T) {
	server := newSignedIn(t)
	signed := filepath.Join(server.dir, "signed")
	server.program(t, "while [ ! -e "+signed+` ]; do sleep 0.05; done; echo '{"apiVersion":"client.authentication.k8s.io/v1","kind":"ExecCredential","status":{"token":"one"}}'`)
	c := start(t, server.kubeconfig(t, server.byProgram(), "x"), "x")
	heard := make(chan []error, 1)
	go func() { heard <- c.all(t, 5) }()
	require.Eventually(t, func() bool { return server.runs(t) == 1 }, 5*time.Second, 10*time.Millisecond)
	gone, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	require.ErrorIs(t, list(gone, c.pages.Clientset), context.DeadlineExceeded, "one that gives up does not wait")
	require.Zero(t, server.asked.Load())
	require.NoError(t, os.WriteFile(signed, nil, 0o600))
	for _, err := range <-heard {
		require.NoError(t, err)
	}
	require.Equal(t, 1, server.runs(t))
}

func TestConnectionsSideBySideHaveAGateEach(t *testing.T) {
	// Two clusters, one program: its token is good for one of them.
	good, bad := newSignedIn(t), newSignedIn(t)
	bad.takes.Store("another")
	open := start(t, good.kubeconfig(t, good.byProgram(), "x"), "x")
	shut := start(t, bad.kubeconfig(t, good.byProgram(), "x"), "x")
	for range 5 {
		for _, err := range open.all(t, 2) {
			require.NoError(t, err)
		}
		for _, err := range shut.all(t, 2) {
			require.True(t, apierrors.IsUnauthorized(err), "%v", err)
		}
	}
	require.LessOrEqual(t, good.runs(t), 3)
}

// certificate is one that signs itself, as the program answers it.
func certificate(t *testing.T, name string) (cert, key string) {
	t.Helper()
	private, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)
	template := &x509.Certificate{SerialNumber: big.NewInt(time.Now().UnixNano()), Subject: pkix.Name{CommonName: name}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, template, template, private.Public(), private)
	require.NoError(t, err)
	secret, err := x509.MarshalECPrivateKey(private)
	require.NoError(t, err)
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})), string(pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: secret}))
}

func TestALoginByACertificateOfTheProgram(t *testing.T) {
	server := newSignedIn(t)
	var takes atomic.Value
	takes.Store("one")
	secure := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if len(r.TLS.PeerCertificates) == 0 || r.TLS.PeerCertificates[0].Subject.CommonName != takes.Load() {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		_, _ = io.WriteString(w, `{"kind":"PodList","apiVersion":"v1","metadata":{},"items":[]}`)
	}))
	secure.TLS = &tls.Config{ClientAuth: tls.RequestClientCert}
	secure.StartTLS()
	t.Cleanup(secure.Close)
	server.URL = secure.URL
	answers := func(name string) {
		cert, key := certificate(t, name)
		answer, err := json.Marshal(map[string]any{"apiVersion": "client.authentication.k8s.io/v1", "kind": "ExecCredential", "status": map[string]any{"clientCertificateData": cert, "clientKeyData": key}})
		require.NoError(t, err)
		require.NoError(t, os.WriteFile(filepath.Join(server.dir, "answer"), answer, 0o600))
		server.program(t, "cat "+filepath.Join(server.dir, "answer"))
	}
	answers("one")
	c := start(t, server.kubeconfig(t, server.byProgram(), "x"), "x")
	for _, err := range c.all(t, 3) {
		require.NoError(t, err)
	}
	require.Equal(t, 1, server.runs(t))
	answers("two")
	takes.Store("two")
	for range 3 {
		// The connections of the old certificate are closed, and a request that is under way in one of them ends with it.
		_ = list(t.Context(), c.pages.Clientset)
	}
	for _, err := range c.all(t, 3) {
		require.NoError(t, err)
	}
	require.Equal(t, 2, server.runs(t))
	takes.Store("three")
	for range 5 {
		for _, err := range c.all(t, 3) {
			require.Error(t, err)
		}
	}
	require.Equal(t, 3, server.runs(t))
}

func TestTwoContextsOfOneProgramRenewItOnceEach(t *testing.T) {
	server := newSignedIn(t)
	path := server.kubeconfig(t, server.byProgram(), "x", "y")
	x, y := start(t, path, "x"), start(t, path, "y")
	x.all(t, 1)
	y.all(t, 1)
	server.answers(t, "two")
	server.takes.Store("two")
	before := server.runs(t)
	for _, err := range append(x.all(t, 3), y.all(t, 3)...) {
		require.NoError(t, err)
	}
	require.Equal(t, 2, server.runs(t)-before, "so that a stop of the one ends nothing of the other")
}

func TestAnAPIThatRefusesByItselfClosesNothing(t *testing.T) {
	server := newSignedIn(t)
	c := start(t, server.kubeconfig(t, server.byProgram(), "x"), "x")
	server.refuses.Store("/apis/metrics.k8s.io")
	for range 5 {
		for _, bundle := range []*KubeClientBundle{c.pages, c.beside} {
			err := bundle.Clientset.RESTClient().Get().AbsPath("/apis/metrics.k8s.io/v1beta1/nodes").Do(t.Context()).Error()
			require.True(t, apierrors.IsUnauthorized(err), "%v", err)
		}
	}
	require.NoError(t, list(t.Context(), c.pages.Clientset))
	require.Equal(t, 1, server.runs(t))
}

func TestAProxyThatRefusesOnePathClosesNothing(t *testing.T) {
	for name, user := range map[string]func(*signedIn) map[string]any{
		"with a program": (*signedIn).byProgram, "with a token": func(*signedIn) map[string]any { return map[string]any{"token": "one"} },
	} {
		t.Run(name, func(t *testing.T) {
			server := newSignedIn(t)
			c := start(t, server.kubeconfig(t, user(server), "x"), "x")
			server.refuses.Store("/api/v1/namespaces/ns/secrets")
			require.NoError(t, list(t.Context(), c.pages.Clientset))
			for range 5 {
				asked := server.asked.Load()
				_, err := c.pages.Clientset.CoreV1().Secrets("ns").List(t.Context(), metav1.ListOptions{})
				require.True(t, apierrors.IsUnauthorized(err), "%v", err)
				require.ErrorContains(t, err, PathRefused)
				require.Equal(t, asked+2, server.asked.Load(), "itself, and whether it is the login")
				require.NoError(t, list(t.Context(), c.pages.Clientset))
			}
			require.LessOrEqual(t, server.runs(t), 1, "the login is good, so none is made")
			server.refuses.Store("none")
			_, err := c.pages.Clientset.CoreV1().Secrets("ns").List(t.Context(), metav1.ListOptions{})
			require.NoError(t, err)
		})
	}
}

func TestARefusedWriteIsNotSentTwice(t *testing.T) {
	server := newSignedIn(t)
	c := start(t, server.kubeconfig(t, server.byProgram(), "x"), "x")
	require.NoError(t, list(t.Context(), c.pages.Clientset))
	server.answers(t, "two")
	server.takes.Store("two")
	create := func() error {
		_, err := c.pages.Clientset.CoreV1().Pods("ns").Create(t.Context(), &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "p"}}, metav1.CreateOptions{})
		return err
	}
	require.True(t, apierrors.IsUnauthorized(create()))
	require.NoError(t, create(), "the next one has the login that was renewed")
	require.Equal(t, 2, server.runs(t))
}

func TestARefusedTokenOfTheKubeconfigIsNotAStormEither(t *testing.T) {
	server := newSignedIn(t)
	c := start(t, server.kubeconfig(t, map[string]any{"token": "one"}, "x"), "x")
	now := time.Now()
	c.gate.at(now)
	for _, err := range c.all(t, 2) {
		require.NoError(t, err)
	}
	server.takes.Store("two")
	asked := server.asked.Load()
	require.True(t, apierrors.IsUnauthorized(list(t.Context(), c.pages.Clientset)))
	require.Equal(t, asked+2, server.asked.Load(), "the list, and whether it is the login")
	asked += 2
	for range 5 {
		for _, err := range c.all(t, 5) {
			require.True(t, apierrors.IsUnauthorized(err), "%v", err)
		}
	}
	require.Equal(t, asked, server.asked.Load())

	server.takes.Store("one") // as when what checks tokens was away
	now = now.Add(24 * time.Hour)
	c.gate.at(now)
	require.NoError(t, list(t.Context(), c.pages.Clientset), "it is asked again after a pause")
	for _, err := range c.all(t, 2) {
		require.NoError(t, err)
	}
	require.Zero(t, server.runs(t))
}

func TestANewTokenInTheKubeconfigIsNotHeldBackByTheOldOne(t *testing.T) {
	server := newSignedIn(t)
	path := server.kubeconfig(t, map[string]any{"token": "old"}, "x")
	c := start(t, path, "x")
	require.True(t, apierrors.IsUnauthorized(list(t.Context(), c.pages.Clientset)))
	data, err := os.ReadFile(path)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(path, []byte(strings.Replace(string(data), `"old"`, `"one"`, 1)), 0o600))
	beside, err := LoadKubeClients(t.Context(), path, "x")
	require.NoError(t, err)
	require.NoError(t, list(t.Context(), beside.Clientset))
}

func TestNoLoginIsMadeWhileTheClusterDoesNotAnswer(t *testing.T) {
	server := newSignedIn(t)
	server.program(t, "exit 255")
	c := start(t, server.kubeconfig(t, server.byProgram(), "x"), "x")
	back := server.away(t)
	now := time.Now()
	c.gate.at(now)
	for range 100 { // nearly an hour
		for _, err := range c.all(t, 1) {
			require.Error(t, err)
		}
		now = now.Add(30 * time.Second)
		c.gate.at(now)
	}
	require.Equal(t, 1, server.runs(t), "the first run found out")
	for _, err := range c.all(t, 1) {
		require.False(t, diag.LoginFailed(err), "the login is not what is missing: %v", err)
	}
	back()
	server.answers(t, "one")
	now = now.Add(loginLook)
	c.gate.at(now)
	for _, err := range c.all(t, 3) {
		require.NoError(t, err, "all wait for the one that finds it back")
	}
	require.Equal(t, 2, server.runs(t), "one run, once it answers")
}

func TestAQuestionThatIsDroppedIsNoClusterThatIsAway(t *testing.T) {
	server := newSignedIn(t)
	c := start(t, server.kubeconfig(t, server.byProgram(), "x"), "x")
	require.NoError(t, list(t.Context(), c.pages.Clientset))
	server.mute.Store(true)
	server.answers(t, "two")
	server.takes.Store("two")
	for _, err := range c.all(t, 3) {
		require.NoError(t, err)
	}
	require.Equal(t, 2, server.runs(t))
}

func TestAPersonGetsPastALookThatIsWrong(t *testing.T) {
	l := newLawful()
	l.seen, l.answer = false, 2
	l.gate.start()
	require.NoError(t, l.ask(http.MethodGet, "pods"))
	l.takes, l.makes = "two", "two"
	require.ErrorIs(t, l.ask(http.MethodGet, "pods"), errAway)
	runs := l.runs
	ticks(time.Hour)(l)
	require.ErrorIs(t, l.ask(http.MethodGet, "pods"), errAway)
	require.Equal(t, runs, l.runs, "none by itself")
	l.gate.start()
	require.NoError(t, l.ask(http.MethodGet, "pods"))
	require.Equal(t, runs+1, l.runs)
}

func TestAPressIsKeptWhereTheLoginOnlySeemedGood(t *testing.T) {
	l := newLawful()
	l.gate.start()
	require.NoError(t, l.ask(http.MethodGet, "pods"))
	l.gate.start()
	require.NoError(t, l.ask(http.MethodGet, "pods"))
	require.Equal(t, 1, l.runs, "a page that starts a connection that works costs nothing")
	ticks(time.Minute)(l)
	l.seen, l.answer, l.takes, l.makes = false, 2, "two", "two"
	l.gate.start()
	require.NoError(t, l.ask(http.MethodGet, "pods"))
	require.Equal(t, 2, l.runs)
}

func TestAPersonWhoPressesDuringALookGetsPastIt(t *testing.T) {
	l := newLawful()
	l.seen, l.makes = false, ""
	l.gate.start()
	require.ErrorIs(t, l.ask(http.MethodGet, "pods"), errAway)
	l.makes = "one"
	ticks(time.Minute)(l)
	l.looking = func() {
		l.looking = nil
		l.gate.start()
	}
	_ = l.ask(http.MethodGet, "pods")
	require.NoError(t, l.ask(http.MethodGet, "pods"))
	require.Equal(t, 2, l.runs)
}

func TestAWriteThatFirstMeetsTheEndOfALoginLeavesNoDoubt(t *testing.T) {
	l := newLawful()
	l.gate.start()
	require.NoError(t, l.ask(http.MethodGet, "pods"))
	l.answer = 1
	for _, token := range []string{"two", "three", "four"} {
		l.takes, l.makes = token, token
		runs := l.runs
		require.Error(t, l.ask(http.MethodPost, "pods"))
		require.NoError(t, l.ask(http.MethodGet, "services"), "any path shows that the new one is good")
		require.Equal(t, runs+1, l.runs)
	}
}

func TestATokenFileThatWasRenewedIsTheSameLogin(t *testing.T) {
	file := func(token string) [32]byte {
		return loginPrint(&rest.Config{Host: "h", BearerToken: token, BearerTokenFile: "/token"})
	}
	require.Equal(t, file("one"), file("two"))
	kept := func(token string) [32]byte { return loginPrint(&rest.Config{Host: "h", BearerToken: token}) }
	require.NotEqual(t, kept("one"), kept("two"))
}

func TestAComputerThatSleptTriesAFailedLoginAgain(t *testing.T) {
	server := newSignedIn(t)
	server.program(t, "exit 1")
	c := start(t, server.kubeconfig(t, server.byProgram(), "x"), "x")
	now, up := time.Now(), time.Hour
	clock := func() {
		c.gate.mu.Lock()
		defer c.gate.mu.Unlock()
		at, awake := now, up
		c.gate.now, c.gate.up = func() time.Time { return at }, func() time.Duration { return awake }
	}
	clock()
	c.all(t, 1)
	require.Equal(t, 1, server.runs(t))
	now, up = now.Add(24*time.Hour), up+24*time.Hour
	clock()
	c.all(t, 3)
	require.Equal(t, 1, server.runs(t), "it was awake all the time")
	for night := 1; night <= 2; night++ {
		now, up = now.Add(8*time.Hour), up+time.Second
		clock()
		c.all(t, 3)
		now, up = now.Add(time.Hour), up+time.Hour
		clock()
		c.all(t, 3)
		require.Equal(t, 1+2*night, server.runs(t), "it failed quickly, so it is made once more")
	}
}

func TestAWatchBesideThePagesRunsNoProgramOfItsOwn(t *testing.T) {
	server := newSignedIn(t)
	server.program(t, "exit 1")
	c := start(t, server.kubeconfig(t, server.byProgram(), "x"), "x")
	c.gate.at(time.Now())
	for range 10 {
		_, err := c.beside.Clientset.CoreV1().Pods("ns").Watch(t.Context(), metav1.ListOptions{})
		require.True(t, diag.LoginFailed(err), "%v", err)
	}
	require.Equal(t, 1, server.runs(t))
}

func TestAComputerWhoseClockIsAheadDoesNotLogInForEachRequest(t *testing.T) {
	server := newSignedIn(t)
	server.program(t, `echo '{"apiVersion":"client.authentication.k8s.io/v1","kind":"ExecCredential","status":{"token":"one","expirationTimestamp":"2020-01-01T00:00:00Z"}}'`)
	c := start(t, server.kubeconfig(t, server.byProgram(), "x"), "x")
	c.gate.at(time.Now())
	for range 10 {
		require.NoError(t, list(t.Context(), c.pages.Clientset))
		require.NoError(t, list(t.Context(), c.beside.Clientset))
	}
	require.Equal(t, 1, server.runs(t))
}

func TestAnAnonymousAnswerIsNoLogin(t *testing.T) {
	server := newSignedIn(t)
	c := start(t, server.kubeconfig(t, map[string]any{"token": "old"}, "x"), "x")
	server.anyone.Store(true)
	require.True(t, apierrors.IsUnauthorized(list(t.Context(), c.pages.Clientset)))
	require.True(t, c.gate.isRefused())
}

func TestALoginThatRanOutAndCannotBeMadeSaysSo(t *testing.T) {
	server := newSignedIn(t)
	server.program(t, `echo '{"apiVersion":"client.authentication.k8s.io/v1","kind":"ExecCredential","status":{"token":"one","expirationTimestamp":"2020-01-01T00:00:00Z"}}'`) // It is over at once for client-go, and the gate uses it for a moment.
	c := start(t, server.kubeconfig(t, server.byProgram(), "x"), "x")
	now := time.Now()
	c.gate.at(now)
	require.NoError(t, list(t.Context(), c.pages.Clientset))
	server.program(t, "exit 1")
	c.gate.at(now.Add(loginFresh))
	for range 5 {
		err := list(t.Context(), c.pages.Clientset)
		require.ErrorIs(t, err, ErrLoggingIn)
	}
	require.Equal(t, 2, server.runs(t))
}

func TestAWriteAsksWhetherItsLoginLasts(t *testing.T) {
	server := newSignedIn(t)
	server.program(t, `echo '{"apiVersion":"client.authentication.k8s.io/v1","kind":"ExecCredential","status":{"token":"one","expirationTimestamp":"2020-01-01T00:00:00Z"}}'`) // It is over at once for client-go, and the gate uses it for a moment.
	c := start(t, server.kubeconfig(t, server.byProgram(), "x"), "x")
	now := time.Now()
	c.gate.at(now)
	require.NoError(t, list(t.Context(), c.pages.Clientset))
	server.answers(t, "two")
	server.takes.Store("two")
	c.gate.at(now.Add(time.Second))
	_, err := c.pages.Clientset.CoreV1().Pods("ns").Create(t.Context(), &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "p"}}, metav1.CreateOptions{})
	require.NoError(t, err, "it is not sent twice, so it goes with a login that lasts")
}

func TestAnAnswerOfAProxyThatIsDownOpensNothing(t *testing.T) {
	for code, opens := range map[int]bool{http.StatusOK: true, http.StatusForbidden: true, http.StatusServiceUnavailable: false, http.StatusBadGateway: false} {
		gate := newLoginGate("none")
		gate.belief = loginBelief{login: loginRefused}
		request := httptest.NewRequest(http.MethodGet, "https://host/api/v1/pods", nil)
		response, err := (&gatedTransport{gate: gate, login: &login{}, base: answering(func(*http.Request) *http.Response {
			return &http.Response{StatusCode: code, Body: http.NoBody}
		})}).RoundTrip(request)
		require.NoError(t, err)
		require.NoError(t, response.Body.Close())
		require.Equal(t, opens, !gate.isRefused(), "%d", code)
	}
}

func TestAGatewayThatBlocksTheQuestionIsNoAnswer(t *testing.T) {
	for _, code := range []int{http.StatusOK, http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusMethodNotAllowed, http.StatusServiceUnavailable} {
		t.Run(http.StatusText(code), func(t *testing.T) {
			server := newSignedIn(t)
			c := start(t, server.kubeconfig(t, server.byProgram(), "x"), "x")
			now := time.Now()
			c.gate.at(now)
			require.NoError(t, list(t.Context(), c.pages.Clientset))
			server.blocks.Store(int32(code))
			if code == http.StatusForbidden {
				server.words.Store(`{"error":"blocked"}`)
			}

			for _, token := range []string{"two", "three"} {
				before := server.runs(t)
				server.answers(t, token)
				server.takes.Store(token)
				require.NoError(t, list(t.Context(), c.pages.Clientset), "it is renewed all the same")
				require.Equal(t, before+1, server.runs(t))
			}

			before := server.runs(t)
			server.takes.Store("another")
			for range 20 {
				require.True(t, apierrors.IsUnauthorized(list(t.Context(), c.pages.Clientset)))
				require.True(t, apierrors.IsUnauthorized(list(t.Context(), c.beside.Clientset)))
			}
			require.Equal(t, before+1, server.runs(t), "one run, and one more try")
			require.True(t, c.gate.isRefused())
			asked := server.asked.Load()
			_ = list(t.Context(), c.pages.Clientset)
			require.Equal(t, asked, server.asked.Load())

			server.takes.Store("three") // what refused it is gone
			c.gate.at(now.Add(time.Hour))
			require.NoError(t, list(t.Context(), c.pages.Clientset), "a path that works opens it")
			require.NoError(t, list(t.Context(), c.beside.Clientset))
			require.Equal(t, before+1, server.runs(t))
		})
	}
}

func TestAPathThatIsRefusedBehindAGatewayThatBlocksTheQuestionIsNoStorm(t *testing.T) {
	for name, user := range map[string]func(*signedIn) map[string]any{
		"with a program": (*signedIn).byProgram, "with a token": func(*signedIn) map[string]any { return map[string]any{"token": "one"} },
	} {
		for _, code := range []int32{http.StatusForbidden, http.StatusUnauthorized} {
			t.Run(fmt.Sprint(name, " ", code), func(t *testing.T) {
				server := newSignedIn(t)
				c := start(t, server.kubeconfig(t, user(server), "x"), "x")
				server.blocks.Store(code)
				server.words.Store(`{"error":"no such route"}`)
				server.refuses.Store("/api/v1/namespaces/ns/secrets")
				now := time.Now()
				works := 0
				for range 50 {
					now = now.Add(10 * time.Second)
					c.gate.at(now)
					_, err := c.pages.Clientset.CoreV1().Secrets("ns").List(t.Context(), metav1.ListOptions{})
					require.True(t, apierrors.IsUnauthorized(err), "%v", err)
					if list(t.Context(), c.pages.Clientset) == nil {
						works++
					}
				}
				require.GreaterOrEqual(t, works, 48, "the other paths go on")
				require.LessOrEqual(t, server.runs(t), 2)
			})
		}
	}
}

func TestAnAPIServerThatDoesNotKnowTheQuestionTookTheLogin(t *testing.T) {
	server := newSignedIn(t)
	c := start(t, server.kubeconfig(t, server.byProgram(), "x"), "x")
	server.blocks.Store(http.StatusNotFound)
	server.words.Store(`{"kind":"Status","apiVersion":"v1","status":"Failure","message":"the server could not find the requested resource","reason":"NotFound","code":404}`)
	server.refuses.Store("/api/v1/namespaces/ns/secrets")
	require.NoError(t, list(t.Context(), c.pages.Clientset))
	for range 3 {
		_, err := c.pages.Clientset.CoreV1().Secrets("ns").List(t.Context(), metav1.ListOptions{})
		require.ErrorContains(t, err, PathRefused)
	}
	require.Equal(t, 1, server.runs(t))

	server.blocks.Store(http.StatusForbidden)
	server.words.Store(`{"kind":"Status","apiVersion":"v1","status":"Failure","message":"selfsubjectreviews is forbidden: User \"system:anonymous\" cannot create resource","reason":"Forbidden","code":403}`)
	require.Error(t, func() error {
		_, err := c.pages.Clientset.CoreV1().Secrets("ns").List(t.Context(), metav1.ListOptions{})
		return err
	}())
	require.True(t, c.gate.isRefused(), "it is nobody to the API server")
}

func TestPagesThatStartAConnectionByThemselvesShareOneLogin(t *testing.T) {
	server := newSignedIn(t)
	server.takes.Store("two")
	path := server.kubeconfig(t, server.byProgram(), "x")
	require.Error(t, list(t.Context(), start(t, path, "x").pages.Clientset))
	var wait sync.WaitGroup
	for range 5 {
		wait.Go(func() {
			pages, err := LoadResourceKubeClients(t.Context(), path, "x")
			if assert.NoError(t, err) {
				assert.Error(t, list(t.Context(), pages.Clientset))
			}
		})
	}
	wait.Wait()
	require.Equal(t, 2, server.runs(t), "the first, and one for all of them after a moment")
}

func TestAStartRightAfterALoginWaitsAMoment(t *testing.T) {
	l := newLawful()
	l.takes = "two"
	l.gate.start()
	require.Error(t, l.ask(http.MethodGet, "pods"))
	before := l.clock
	l.gate.start()
	require.Error(t, l.ask(http.MethodGet, "pods"))
	require.Equal(t, 2, l.runs)
	require.Equal(t, loginGrace, l.clock-before, "whoever starts it meanwhile shares the next one")
}

func TestALoginThatIsSeenToWorkIsNoOther(t *testing.T) {
	l := newLawful()
	l.gate.start()
	_, err := l.gate.pass(t.Context(), l.login(), loginFresh, "")
	require.NoError(t, err)
	sent := l.gate.count()
	l.gate.answered(sent, httptest.NewRequest(http.MethodGet, "https://api/a", nil))
	require.Equal(t, sent, l.gate.count(), "a request that was sent with it is not sent again")
}

func TestAPersonWhoStartsItDuringARunHasOneMoreIfThatOneIsRefused(t *testing.T) {
	for name, right := range map[string]bool{"the run was right": true, "the run came too early": false} {
		t.Run(name, func(t *testing.T) {
			server := newSignedIn(t)
			path := server.kubeconfig(t, server.byProgram(), "x")
			server.program(t, "sleep 1; echo '{\"apiVersion\":\"client.authentication.k8s.io/v1\",\"kind\":\"ExecCredential\",\"status\":{\"token\":\"one\"}}'")
			c := start(t, path, "x")
			first := make(chan error, 1)
			go func() { first <- list(t.Context(), c.pages.Clientset) }()
			require.Eventually(t, func() bool { return server.runs(t) == 1 }, 5*time.Second, 5*time.Millisecond)
			runs := 1
			if !right {
				server.answers(t, "two")
				server.takes.Store("two")
				runs = 2
			}
			c.gate.start()
			require.NoError(t, <-first)
			for _, err := range c.all(t, 3) {
				require.NoError(t, err)
			}
			require.Equal(t, runs, server.runs(t))
		})
	}
}

func TestALoginThatIsOverWhenItIsMadeCostsTwoRunsForAStartAtMost(t *testing.T) {
	server := newSignedIn(t)
	server.program(t, `echo '{"apiVersion":"client.authentication.k8s.io/v1","kind":"ExecCredential","status":{"token":"old","expirationTimestamp":"2020-01-01T00:00:00Z"}}'`)
	path := server.kubeconfig(t, server.byProgram(), "x")
	for range 3 {
		before := server.runs(t)
		c := start(t, path, "x")
		require.True(t, apierrors.IsUnauthorized(list(t.Context(), c.pages.Clientset)))
		require.LessOrEqual(t, server.runs(t)-before, 2)
	}
}

func TestALoginThatEndsIsMadeAnewWhereAPathIsAlwaysRefused(t *testing.T) {
	server := newSignedIn(t)
	c := start(t, server.kubeconfig(t, server.byProgram(), "x"), "x")
	server.blocks.Store(http.StatusForbidden)
	server.refuses.Store("/api/v1/namespaces/ns/secrets")
	secrets := func() {
		_, err := c.pages.Clientset.CoreV1().Secrets("ns").List(t.Context(), metav1.ListOptions{})
		require.ErrorContains(t, err, PathRefused)
	}
	require.NoError(t, list(t.Context(), c.pages.Clientset))
	_, _ = c.pages.Clientset.CoreV1().Secrets("ns").List(t.Context(), metav1.ListOptions{})
	require.NoError(t, list(t.Context(), c.pages.Clientset))
	for _, token := range []string{"two", "three"} {
		secrets()
		before := server.runs(t)
		server.answers(t, token)
		server.takes.Store(token)
		require.NoError(t, list(t.Context(), c.pages.Clientset))
		secrets()
		require.Equal(t, before+1, server.runs(t))
	}
}

func TestAProgramThatFailsAfterARefusalSaysSo(t *testing.T) {
	server := newSignedIn(t)
	c := start(t, server.kubeconfig(t, server.byProgram(), "x"), "x")
	require.NoError(t, list(t.Context(), c.pages.Clientset))
	server.program(t, "exit 1")
	server.takes.Store("two")
	require.ErrorIs(t, list(t.Context(), c.pages.Clientset), ErrLoggingIn, "client-go keeps the failure to itself, as the old login is not over by the clock")
	c.gate.at(time.Now().Add(loginAgain))
	require.True(t, diag.LoginFailed(list(t.Context(), c.pages.Clientset)))
	require.Equal(t, 3, server.runs(t))
}

func TestTheSettingsOfAnAuthProviderAreItsLoginAndItsTokensAreNot(t *testing.T) {
	by := func(key, value string) [32]byte {
		return loginPrint(&rest.Config{Host: "h", AuthProvider: &clientcmdapi.AuthProviderConfig{Name: "oidc", Config: map[string]string{"client-id": "a", key: value}}})
	}
	require.Equal(t, by("id-token", "one"), by("id-token", "two"))
	require.NotEqual(t, by("client-id", "one"), by("client-id", "two"))
}

func TestAStartWithAnotherLoginInTheKubeconfigStartsNothing(t *testing.T) {
	server := newSignedIn(t)
	path := server.kubeconfig(t, server.byProgram(), "x")
	c := start(t, path, "x")
	server.takes.Store("two")
	require.Error(t, list(t.Context(), c.pages.Clientset))
	require.True(t, c.gate.isRefused())
	require.NoError(t, os.WriteFile(path, []byte(strings.ReplaceAll(readFile(t, path), `"Never"`, `"Never","args":["other"]`)), 0o600))
	require.ErrorIs(t, c.pages.StartAgain(t.Context()), errOtherLogin)
	require.True(t, c.gate.isRefused(), "the program of the old one is of no use")
}

func readFile(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	require.NoError(t, err)
	return string(data)
}

func TestAGatewayThatRefusesALoginItselfRefusesItForEverything(t *testing.T) {
	server := newSignedIn(t)
	server.guarded.Store(true)
	path := server.kubeconfig(t, server.byProgram(), "x")
	c := start(t, path, "x")
	now := time.Now()
	c.gate.at(now)
	require.NoError(t, list(t.Context(), c.pages.Clientset))
	server.takes.Store("two") // It ends, and the program has no new one.
	ask := func() {
		for i := range loginPaths + 2 {
			_, err := c.pages.Clientset.CoreV1().Pods(fmt.Sprint("ns", i)).List(t.Context(), metav1.ListOptions{})
			require.ErrorContains(t, err, "Login expired")
		}
	}
	asked := server.asked.Load()
	for range 2 {
		ask()
	}
	require.Equal(t, 2, server.runs(t), "one login more, and none after it")
	require.LessOrEqual(t, server.asked.Load()-asked, int64(loginPaths+5), "each path once, up to a few")
	asked = server.asked.Load()
	for hour := range 6 {
		c.gate.at(now.Add(time.Duration(hour+1) * time.Hour))
		ask()
	}
	require.Equal(t, 2, server.runs(t))
	require.LessOrEqual(t, server.asked.Load()-asked, int64(6), "one at a time, long after another")

	server.answers(t, "two")
	for _, err := range start(t, path, "x").all(t, 2) {
		require.NoError(t, err)
	}
	require.Equal(t, 3, server.runs(t))
}

func TestALoginThatEndsIsMadeAnewBehindAGatewayThatAllowsNobodyTheQuestion(t *testing.T) {
	server := newSignedIn(t)
	path := server.kubeconfig(t, server.byProgram(), "x")
	c := start(t, path, "x")
	server.blocks.Store(http.StatusForbidden)
	server.words.Store(`{"kind":"Status","apiVersion":"v1","status":"Failure","message":"selfsubjectreviews is forbidden","reason":"Forbidden","code":403}`)
	server.refuses.Store("/api/v1/namespaces/ns/secrets")
	refused := func(words string) {
		_, err := c.pages.Clientset.CoreV1().Secrets("ns").List(t.Context(), metav1.ListOptions{})
		require.ErrorContains(t, err, words)
		// The facts of the connection ask it as well.
		_, err = c.pages.Clientset.AuthenticationV1().SelfSubjectReviews().Create(t.Context(), &authenticationv1.SelfSubjectReview{}, metav1.CreateOptions{})
		require.True(t, err != nil)
	}
	require.NoError(t, list(t.Context(), c.pages.Clientset))
	refused(PathRefused)
	for _, token := range []string{"two", "three"} {
		before := server.runs(t)
		server.answers(t, token)
		server.takes.Store(token)
		refused("Login")
		require.NoError(t, list(t.Context(), c.pages.Clientset))
		refused(PathRefused)
		require.Equal(t, before+1, server.runs(t))
	}
	before := server.runs(t)
	server.takes.Store("another")
	for range 5 {
		require.True(t, apierrors.IsUnauthorized(list(t.Context(), c.pages.Clientset)))
		refused("Login")
	}
	require.ErrorContains(t, list(t.Context(), c.pages.Clientset), "Login expired")
	require.Equal(t, before+1, server.runs(t))
}

func TestATokenOfTheKubeconfigThatEndedSaysSoWhateverAGatewayAnswers(t *testing.T) {
	for name, words := range map[string]string{
		"a page of its own": "<html>blocked", "a Status": `{"kind":"Status","apiVersion":"v1","status":"Failure","message":"selfsubjectreviews is forbidden","reason":"Forbidden","code":403}`,
	} {
		t.Run(name, func(t *testing.T) {
			server := newSignedIn(t)
			path := server.kubeconfig(t, map[string]any{"token": "one"}, "x")
			c := start(t, path, "x")
			server.blocks.Store(http.StatusForbidden)
			server.words.Store(words)
			server.refuses.Store("/api/v1/namespaces/ns/secrets")
			secrets := func() error {
				_, err := c.pages.Clientset.CoreV1().Secrets("ns").List(t.Context(), metav1.ListOptions{})
				return err
			}
			require.NoError(t, list(t.Context(), c.pages.Clientset))
			for range 3 {
				require.ErrorContains(t, secrets(), PathRefused)
				require.NoError(t, list(t.Context(), c.pages.Clientset))
			}
			server.takes.Store("two")
			for range 2 {
				for range 3 {
					require.ErrorContains(t, list(t.Context(), c.pages.Clientset), "Login expired")
					require.ErrorContains(t, secrets(), "Login expired")
				}
				c = start(t, path, "x") // A press does not make it another.
			}
		})
	}
}

func TestAChangeOutsideHasATokenOfTheKubeconfigAskedAtOnce(t *testing.T) {
	for name, change := range map[string]func(*lawful){
		"the computer slept":         func(l *lawful) { l.clock += loginNap },
		"the kubeconfig was written": func(l *lawful) { l.written++; ticks(loginFileLook)(l) },
		"neither":                    nil,
	} {
		t.Run(name, func(t *testing.T) {
			l := newLawfulWith(true)
			require.NoError(t, l.ask(http.MethodGet, "pods"))
			l.takes = "another"
			for range 5 {
				require.Error(t, l.ask(http.MethodGet, "pods"))
				ticks(time.Hour)(l)
			}
			require.Error(t, l.ask(http.MethodGet, "pods"), "the pause is at its longest now")
			l.takes = "one"
			if change == nil {
				ticks(loginNap)(l)
				require.Error(t, l.ask(http.MethodGet, "pods"))
				return
			}
			change(l)
			require.NoError(t, l.ask(http.MethodGet, "pods"))
		})
	}
}

// A gateway can send the start of a refusal and never its end.
func TestARefusalWhoseWordsDoNotComeIsNotWaitedFor(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = io.WriteString(w, `{"kind":"Status","message":"Unauth`)
		_ = http.NewResponseController(w).Flush()
		<-r.Context().Done()
	}))
	defer server.Close()
	response, err := server.Client().Get(server.URL)
	require.NoError(t, err)
	said := make(chan string, 1)
	go func() { said <- sentence(response) }()
	select {
	case words := <-said:
		require.Empty(t, words)
	case <-time.After(maxRefusalWait + 5*time.Second):
		t.Error("it waits for the rest")
		server.CloseClientConnections()
	}
}
