package kubeauth

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/plugin/pkg/client/auth/exec"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/transport"
	"k8s.io/client-go/util/flowcontrol"
)

// loginPauses are the pauses after a login that could not be made: its program failed, or could not be run. After the last one it is not tried by itself.
var loginPauses = []time.Duration{time.Second, 5 * time.Second, 30 * time.Second, 2 * time.Minute}

const (
	// loginProbeTimeout bounds the one request that says whether the API server takes a login.
	loginProbeTimeout = 10 * time.Second
	// loginFileLook is how often a closed gate looks whether the kubeconfig was written.
	loginFileLook = time.Second
	// refusalLimit bounds what is read of the body of a refusal.
	refusalLimit = 64 << 10
)

// login is how the clients of one bundle sign in.
type login struct {
	// ready makes a login where there is none that lasts. Nil: it is in the kubeconfig and is not made.
	ready func() error
	// renew makes a new one, although the one there is may last. Nil with ready.
	renew func()
	// sign puts the login on a request that goes to base, below the layer that does it. Nil: base does it.
	sign func(*http.Request) error
	// base reaches the API server and makes no login by itself.
	base http.RoundTripper
	// server is the API server.
	server *url.URL
}

func (l *login) made() bool { return l.ready != nil }

// loginGate is what the clients of one connection know of its login. client-go remembers nothing of a login that was refused: it runs the login program again
// after each 401, for each request and each watch, and again before each request where the program failed. A program can open a browser, and a server can lock an
// account that asks too often. So one 401 has the program run once. If the API server refuses that login too, the gate closes: no request is sent and no program
// runs until the connection is started again or its kubeconfig is written. All else waits while one login is made.
type loginGate struct {
	path string
	now  func() time.Time

	mu sync.Mutex
	// busy is closed when the login that is being made or looked at is settled.
	busy chan struct{}
	// settled counts the logins that were looked at. A request that began before the last one says nothing of it.
	settled uint64
	refused bool
	// failed is why the last login could not be made.
	failed error
	// tries counts the failures in a row, or the refusals of a login that is in the kubeconfig. next is when it is tried again; it is zero for never.
	tries  int
	next   time.Time
	stamp  fileStamp
	looked time.Time
}

type fileStamp struct {
	at   time.Time
	size int64
}

func stampOf(path string) fileStamp {
	info, err := os.Stat(path)
	if err != nil {
		return fileStamp{}
	}
	return fileStamp{at: info.ModTime(), size: info.Size()}
}

// loginGates holds the gate of each context of each kubeconfig, for the login that it has now.
var loginGates = struct {
	mu sync.Mutex
	m  map[[2]string]keptGate
}{m: map[[2]string]keptGate{}}

type keptGate struct {
	login [sha256.Size]byte
	gate  *loginGate
}

// loginGateOf is the gate of a context, which every bundle of its connection shares. A context that has another login now has another gate: what is known of the old
// one says nothing of it.
func loginGateOf(kubeconfigPath, kubeContext string, config *rest.Config) *loginGate {
	key, print := [2]string{kubeconfigPath, kubeContext}, loginPrint(config)
	loginGates.mu.Lock()
	defer loginGates.mu.Unlock()
	if kept, ok := loginGates.m[key]; ok && kept.login == print {
		return kept.gate
	}
	gate := &loginGate{path: kubeconfigPath, now: time.Now}
	loginGates.m[key] = keptGate{login: print, gate: gate}
	return gate
}

// loginPrint tells one login from another. It cannot be turned back into one.
func loginPrint(config *rest.Config) [sha256.Size]byte {
	hash := sha256.New()
	write := func(parts ...any) {
		for _, part := range parts {
			_, _ = fmt.Fprintf(hash, "%q\x00", fmt.Sprint(part)) // A hash never fails.
		}
	}
	write(config.Host, config.Username, config.Password, config.BearerToken, config.BearerTokenFile, config.CertFile, config.KeyFile)
	write(string(config.CertData), string(config.KeyData))
	if run := config.ExecProvider; run != nil {
		write(run.Command, run.Args, run.Env, run.APIVersion)
	}
	if provider := config.AuthProvider; provider != nil {
		write(provider.Name, provider.Config)
	}
	return [sha256.Size]byte(hash.Sum(nil))
}

// open forgets what was known of the login: a person started the connection, or its kubeconfig was written.
func (g *loginGate) open() {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.openLocked()
}

func (g *loginGate) openLocked() {
	g.refused, g.failed, g.tries, g.next = false, nil, 0, time.Time{}
	g.settled++
}

// laterLocked says when a login is tried again after a failure. A login that is in the kubeconfig costs a request alone, so it is tried again for good.
func (g *loginGate) laterLocked(made bool) {
	switch {
	case g.tries < len(loginPauses):
		g.next = g.now().Add(loginPauses[g.tries])
	case made:
		g.next = time.Time{}
	default:
		g.next = g.now().Add(loginPauses[len(loginPauses)-1])
	}
	g.tries++
	g.stamp, g.looked = stampOf(g.path), g.now()
}

// writtenLocked says that the kubeconfig was written since the gate closed.
func (g *loginGate) writtenLocked() bool {
	if now := g.now(); now.Sub(g.looked) >= loginFileLook {
		g.looked = now
		return stampOf(g.path) != g.stamp
	}
	return false
}

// pass returns once a request may be sent with the login, or says why none is.
func (g *loginGate) pass(ctx context.Context, l *login) error {
	for {
		g.mu.Lock()
		if (g.refused || g.failed != nil) && g.busy == nil && g.writtenLocked() {
			g.openLocked()
		}
		due := !g.next.IsZero() && !g.now().Before(g.next)
		switch {
		case g.busy != nil && l.made():
			busy := g.busy
			g.mu.Unlock()
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-busy:
			}
			continue
		case g.refused && !l.made() && due:
			g.laterLocked(false) // This request is the next try.
			g.mu.Unlock()
			return nil
		case g.refused:
			g.mu.Unlock()
			return errLoginRefused()
		case g.failed != nil && !due:
			defer g.mu.Unlock()
			return g.failed
		case !l.made():
			g.mu.Unlock()
			return nil
		}
		done := make(chan error, 1)
		settled := g.beginLocked()
		g.mu.Unlock()
		// It goes on when the caller gives up: a person may be signing in.
		go func() {
			err := l.ready()
			g.mu.Lock()
			if err != nil && g.settled == settled {
				g.failed = err
				g.laterLocked(true)
			} else if err == nil {
				g.failed = nil
			}
			g.endLocked()
			g.mu.Unlock()
			done <- err
		}()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case err := <-done:
			return err
		}
	}
}

func (g *loginGate) beginLocked() uint64 {
	g.busy = make(chan struct{})
	return g.settled
}

func (g *loginGate) endLocked() {
	close(g.busy)
	g.busy = nil
}

// verdict is what a 401 comes to.
type verdict int

const (
	// again: there is a login that the API server takes.
	again verdict = iota
	// apart: the API server takes the login, and what the request asked refuses it by itself, as an aggregated API can.
	apart
	// closed: the login is refused.
	closed
)

// after settles a 401 to a request that was sent when settled logins had been looked at.
func (g *loginGate) after(ctx context.Context, l *login, settled uint64, request *http.Request) (verdict, error) {
	for {
		g.mu.Lock()
		if g.refused {
			g.mu.Unlock()
			return closed, nil
		}
		if g.settled != settled {
			g.mu.Unlock()
			return again, nil
		}
		if busy := g.busy; busy != nil {
			g.mu.Unlock()
			select {
			case <-ctx.Done():
				return closed, ctx.Err()
			case <-busy:
			}
			continue
		}
		g.beginLocked()
		g.mu.Unlock()
		done := make(chan verdict, 1)
		go func() { done <- g.settle(l, settled, request) }()
		select {
		case <-ctx.Done():
			return closed, ctx.Err()
		case result := <-done:
			return result, nil
		}
	}
}

func (g *loginGate) settle(l *login, settled uint64, request *http.Request) verdict {
	path := l.probe(request)
	taken, err := l.taken(path)
	result := again
	switch {
	case err != nil:
	case taken && !l.made():
		result = apart
	case taken: // Another connection with the same program has renewed it, or the request is refused by itself: it is sent once more, and says which.
	case l.made():
		l.renew()
		if taken, err = l.taken(path); err == nil && !taken {
			result = closed
		}
	default:
		result = closed
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	defer g.endLocked()
	if g.settled != settled {
		return again // It was opened meanwhile.
	}
	if err != nil {
		// Nobody answered. The refusal stands, and is looked at again after a pause.
		g.failed = errLoginRefused()
		g.laterLocked(l.made())
		return closed
	}
	g.settled++
	if result == closed {
		g.refused, g.tries, g.next = true, 0, time.Time{}
		g.stamp, g.looked = stampOf(g.path), g.now()
		if !l.made() {
			g.laterLocked(false)
		}
	}
	return result
}

// worked is told of an answer that is no refusal.
func (g *loginGate) worked(settled uint64) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.settled == settled && (g.refused || g.tries > 0) && g.busy == nil {
		g.openLocked()
	}
}

func (g *loginGate) count() uint64 {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.settled
}

// probe is what is asked to see whether the login is taken: what was refused, where the API server answers for it by itself, and else the list of its APIs.
func (l *login) probe(refused *http.Request) string {
	path, own := refused.URL.Path, l.server.Path+"/api/v1/"
	if refused.Method != http.MethodGet || refused.Header.Get("Upgrade") != "" || !strings.HasPrefix(path, own) || strings.Contains(path, "/proxy/") {
		return l.server.Path + "/api"
	}
	for _, reaches := range []string{"/log", "/exec", "/attach", "/portforward", "/proxy"} {
		if strings.HasSuffix(path, reaches) {
			return l.server.Path + "/api"
		}
	}
	return path
}

// taken asks the API server for path with the login there is now, and says whether it takes it.
func (l *login) taken(path string) (bool, error) {
	ctx, cancel := context.WithTimeout(context.Background(), loginProbeTimeout)
	defer cancel()
	target := url.URL{Scheme: l.server.Scheme, Host: l.server.Host, Path: path, RawQuery: "limit=1"}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), nil)
	if err != nil {
		return false, err
	}
	request.Header.Set("User-Agent", userAgent())
	request.Header.Set("Accept", "application/json")
	if l.sign != nil {
		if err := l.sign(request); err != nil {
			return false, err
		}
	}
	response, err := l.base.RoundTrip(request)
	if err != nil {
		return false, err
	}
	_ = response.Body.Close()
	return response.StatusCode != http.StatusUnauthorized, nil
}

// errLoginRefused is the answer 401 of a gate that is closed.
func errLoginRefused() error {
	return &apierrors.StatusError{ErrStatus: metav1.Status{
		Status: metav1.StatusFailure, Code: http.StatusUnauthorized, Reason: metav1.StatusReasonUnauthorized, Message: "Login expired",
	}}
}

// gatedLimiter asks the gate before it asks the limiter of the connection, so every client that is built from the configuration does, whatever client-go puts above it to sign in.
type gatedLimiter struct {
	flowcontrol.RateLimiter
	gate *gatedTransport
}

func (l gatedLimiter) Wait(ctx context.Context) error {
	if err := l.gate.gate.pass(ctx, l.gate.login); err != nil {
		return err
	}
	return l.RateLimiter.Wait(ctx)
}

// gatedTransport settles a 401 before anything above it hears of it.
type gatedTransport struct {
	base  http.RoundTripper
	gate  *loginGate
	login *login
	// first has it ask the gate before each request too, for what is sent with no limiter.
	first bool
	// below says that client-go signs in above it, and would run the program again at each 401 that it saw. It is told an error in its place.
	below bool
}

func (t *gatedTransport) WrappedRoundTripper() http.RoundTripper { return t.base }

func (t *gatedTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	if t.first {
		if err := t.gate.pass(request.Context(), t.login); err != nil {
			closeBody(request)
			return nil, err
		}
	} else if t.gate.isRefused() && t.login.made() {
		closeBody(request)
		return nil, errLoginRefused()
	}
	settled := t.gate.count()
	response, err := t.base.RoundTrip(request)
	if err != nil {
		return nil, err
	}
	if response.StatusCode != http.StatusUnauthorized {
		t.gate.worked(settled)
		return response, nil
	}
	result, err := t.gate.after(request.Context(), t.login, settled, request)
	if err != nil {
		_ = response.Body.Close()
		return nil, err
	}
	if result == again && repeated(request) {
		if next := request.Clone(request.Context()); t.sign(next) == nil {
			_ = response.Body.Close()
			if response, err = t.base.RoundTrip(next); err != nil || response.StatusCode != http.StatusUnauthorized {
				return response, err
			}
		}
	}
	if !t.below {
		return response, nil
	}
	refused := refusal(response)
	_ = response.Body.Close()
	return nil, refused
}

func (t *gatedTransport) sign(request *http.Request) error {
	if !t.below {
		return nil
	}
	request.Header.Del("Authorization")
	return t.login.sign(request)
}

func (g *loginGate) isRefused() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.refused
}

func closeBody(request *http.Request) {
	if request.Body != nil {
		_ = request.Body.Close()
	}
}

// repeated says that a request may be sent once more. A write never is.
func repeated(request *http.Request) bool {
	return (request.Method == http.MethodGet || request.Method == http.MethodHead) && (request.Body == nil || request.Body == http.NoBody)
}

// refusal is the 401 of the API server as an error, in its own words where it has any.
func refusal(response *http.Response) error {
	refused := errLoginRefused()
	body, err := io.ReadAll(io.LimitReader(response.Body, refusalLimit))
	var status metav1.Status
	if err == nil && json.Unmarshal(body, &status) == nil && status.Kind == "Status" && status.Code == http.StatusUnauthorized {
		return &apierrors.StatusError{ErrStatus: status}
	}
	return refused
}

// execLogin is the login of a configuration that names a program. client-go runs it, one at a time, and holds what it answered for every client that names the
// same one. A certificate that it answered is in the connections of base.
func execLogin(config *rest.Config) (*login, error) {
	bare := rest.CopyConfig(config)
	bare.ExecProvider = nil
	to, err := bare.TransportConfig()
	if err != nil {
		return nil, err
	}
	provider := config.ExecProvider
	cluster, err := rest.ConfigToExecCluster(config)
	if err != nil {
		return nil, err
	}
	if !provider.ProvideClusterInfo {
		cluster = nil
	}
	program, err := exec.GetAuthenticator(provider, cluster)
	if err != nil {
		return nil, err
	}
	wraps := to.WrapTransport
	to.WrapTransport = nil
	if err := program.UpdateTransportConfig(to); err != nil {
		return nil, err
	}
	signs := to.WrapTransport
	if signs == nil || to.TLS.GetCertHolder == nil {
		return nil, errNoProgram
	}
	to.WrapTransport = wraps
	base, err := transport.New(to)
	if err != nil {
		return nil, err
	}
	server, err := serverOf(config)
	if err != nil {
		return nil, err
	}
	answers := func(code int, saw func(*http.Request)) error {
		request, err := http.NewRequest(http.MethodGet, server.String(), nil)
		if err != nil {
			return err
		}
		response, err := signs(answering(func(request *http.Request) *http.Response {
			saw(request)
			return &http.Response{StatusCode: code, Body: http.NoBody, Request: request}
		})).RoundTrip(request)
		if err == nil {
			_ = response.Body.Close()
		}
		return err
	}
	return &login{
		ready: func() error {
			if _, err := to.TLS.GetCertHolder.GetCert(); err != nil {
				return fmt.Errorf("getting credentials: %w", err)
			}
			return nil
		},
		// client-go runs the program anew when a request comes back with a 401, and this one does without being sent.
		renew: func() { _ = answers(http.StatusUnauthorized, func(*http.Request) {}) },
		sign: func(request *http.Request) error {
			return answers(http.StatusOK, func(signed *http.Request) {
				if token := signed.Header.Get("Authorization"); token != "" {
					request.Header.Set("Authorization", token)
				}
			})
		},
		base:   base,
		server: server,
	}, nil
}

// errNoProgram is a configuration that has another login beside its program, which client-go then does not run.
var errNoProgram = errors.New("the login program is not used")

type answering func(*http.Request) *http.Response

func (a answering) RoundTrip(request *http.Request) (*http.Response, error) { return a(request), nil }

// eksLogin is the login that is signed here and runs no program of the kubeconfig. The profile of the person may name one.
func eksLogin(config *rest.Config, tokens *eksAuthTransport, base http.RoundTripper) (*login, error) {
	server, err := serverOf(config)
	if err != nil {
		return nil, err
	}
	return &login{ready: tokens.ready, renew: tokens.renew, base: base, server: server}, nil
}

// keptLogin is a login that is in the kubeconfig: a token, a password or a certificate.
func keptLogin(config *rest.Config) (*login, error) {
	base, err := rest.TransportFor(config)
	if err != nil {
		return nil, err
	}
	server, err := serverOf(config)
	if err != nil {
		return nil, err
	}
	return &login{base: base, server: server}, nil
}

// serverOf is where the API server is, with the path that comes before those of its APIs.
func serverOf(config *rest.Config) (*url.URL, error) {
	server, _, err := rest.DefaultServerUrlFor(config)
	if err != nil {
		return nil, err
	}
	return &url.URL{Scheme: server.Scheme, Host: server.Host, Path: strings.TrimSuffix(server.Path, "/")}, nil
}

// signsIn says that a request with this configuration has a login. One that has none is refused for good reason, and no gate helps.
func signsIn(config *rest.Config) bool {
	return config.ExecProvider != nil || config.AuthProvider != nil || config.BearerToken != "" || config.BearerTokenFile != "" || config.Username != "" ||
		len(config.CertData) > 0 || config.CertFile != ""
}

// gated has the clients of config ask the gate of its context, and returns what stands above a transport of theirs. Every bundle of a context has the same gate.
// started says that the bundle is of a connection that starts, which opens it. Nil, nil: there is no login to hold back.
func gated(config *rest.Config, kubeconfigPath, kubeContext string, tokens *eksAuthTransport, eks http.RoundTripper, started bool) (func(http.RoundTripper) http.RoundTripper, error) {
	var signs *login
	var err error
	below := false
	switch {
	case tokens != nil:
		signs, err = eksLogin(config, tokens, eks)
	case config.ExecProvider != nil:
		signs, err = execLogin(config)
		below = true
	case signsIn(config):
		signs, err = keptLogin(config)
	default:
		return nil, nil
	}
	if errors.Is(err, errNoProgram) {
		signs, err = keptLogin(config)
		below = false
	}
	if err != nil {
		return nil, err
	}
	gate := loginGateOf(kubeconfigPath, kubeContext, config)
	if started {
		gate.open()
	}
	if below {
		config.Wrap(func(base http.RoundTripper) http.RoundTripper {
			return &gatedTransport{base: base, gate: gate, login: signs, below: true}
		})
	}
	return func(base http.RoundTripper) http.RoundTripper {
		return &gatedTransport{base: base, gate: gate, login: signs, first: true}
	}, nil
}
