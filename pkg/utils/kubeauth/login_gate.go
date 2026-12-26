package kubeauth

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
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
	// loginQuestionTimeout bounds the one request that says whether the API server takes a login.
	loginQuestionTimeout = 10 * time.Second
	// loginLook is the pause between two looks for a cluster that does not answer. No login is made before it does.
	loginLook = 10 * time.Second
	// loginFresh is how long a login is used without a question whether it lasts. A computer whose clock is ahead takes each new one for one that is over.
	loginFresh = 5 * time.Second
	// loginFileLook is how often a closed gate looks whether the kubeconfig was written.
	loginFileLook = time.Second
	// loginNap is the least time by which the clock ran ahead of the computer for it to have slept.
	loginNap = 30 * time.Second
	// answerLimit bounds what is read of an answer that says something of the login.
	answerLimit = 64 << 10
)

// login is how the clients of one bundle sign in.
type login struct {
	// ready makes a login where there is none that lasts, and answers the header of the ones that have one. Nil: it is in the kubeconfig and is not made.
	ready func() (header string, err error)
	// renew makes a new one, although the one there is may last. Nil with ready.
	renew func()
	// base reaches the API server and makes no login by itself. It signs what ready answers no header for.
	base http.RoundTripper
	// server is the API server.
	server *url.URL
	// reach says, without a login, whether the API server answers.
	reach func(context.Context) bool
}

func (l *login) makes() bool { return l.ready != nil }

// loginGate is what the clients of one connection know of its login. client-go remembers nothing of a login that was refused: it runs the login program again
// after each 401, for each request and each watch, and again before each request where the program failed. A program can open a browser, and a server can lock an
// account that asks too often. So one 401 has the program run once. If the API server refuses that login too, the gate closes: no request is sent and no program
// runs until the connection is started again or its kubeconfig is written. All else waits while one login is made.
type loginGate struct {
	path string
	now  func() time.Time
	// up is how long the computer has been awake.
	up func() time.Duration

	mu sync.Mutex
	// busy is closed when the login that is being made or looked at is settled. running says that it is being made.
	busy    chan struct{}
	running bool
	// settled counts the logins that were looked at. A request that began before the last one says nothing of it.
	settled uint64
	refused bool
	// failed is why there is no login. away says that it is because the cluster does not answer.
	failed error
	away   bool
	// tries counts the failures in a row, or the refusals of a login that is in the kubeconfig. next is when it is tried again; it is zero for never.
	tries int
	next  time.Time
	// header is the login that was made last, and made when that was.
	header string
	made   time.Time
	// stamp, looked, closedAt and closedUp are of the time when the gate closed.
	stamp    fileStamp
	looked   time.Time
	closedAt time.Time
	closedUp time.Duration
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
	gate := &loginGate{path: kubeconfigPath, now: time.Now, up: awake}
	loginGates.m[key] = keptGate{login: print, gate: gate}
	return gate
}

// started is when the plugin started. The clock that Go measures with stands still while the computer sleeps, on macOS and Linux.
var started = time.Now()

func awake() time.Duration { return time.Since(started) }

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
	g.refused, g.failed, g.away, g.tries, g.next = false, nil, false, 0, time.Time{}
	g.made = time.Time{}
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
	g.closedLocked()
}

func (g *loginGate) closedLocked() {
	g.stamp, g.looked, g.closedAt, g.closedUp = stampOf(g.path), g.now(), g.now(), g.up()
}

// awayLocked keeps that the cluster does not answer. That is no failure of the login, and is not counted as one.
func (g *loginGate) awayLocked() {
	g.failed, g.away, g.next = errAway, true, g.now().Add(loginLook)
	g.closedLocked()
}

// wokenLocked says that the computer slept since the login failed last. What the program needs may be there again.
func (g *loginGate) wokenLocked() bool {
	now, up := g.now(), g.up()
	// The wall clock: without Round, the difference is that of the clock that stands still.
	return now.Round(0).Sub(g.closedAt.Round(0))-(up-g.closedUp) >= loginNap
}

// writtenLocked says that the kubeconfig was written since the gate closed.
func (g *loginGate) writtenLocked() bool {
	if now := g.now(); now.Sub(g.looked) >= loginFileLook {
		g.looked = now
		return stampOf(g.path) != g.stamp
	}
	return false
}

// pass returns once a request may be sent, with the header of its login where that was made here, or says why none is sent. fresh is how old a look at the login may be.
func (g *loginGate) pass(ctx context.Context, l *login, fresh time.Duration) (string, error) {
	for {
		g.mu.Lock()
		if (g.refused || g.failed != nil) && g.busy == nil && g.writtenLocked() {
			g.openLocked()
		}
		due := !g.next.IsZero() && !g.now().Before(g.next) || g.failed != nil && !g.away && g.wokenLocked()
		switch {
		case g.refused && !l.makes() && due:
			g.laterLocked(false) // This request is the next try.
			g.mu.Unlock()
			return "", nil
		case g.refused:
			g.mu.Unlock()
			return "", errLoginRefused()
		case g.failed != nil && (!due || g.busy != nil && !g.running):
			defer g.mu.Unlock()
			return "", g.failed
		case g.failed == nil && !l.makes():
			g.mu.Unlock()
			return "", nil
		case g.failed == nil && !g.running && g.now().Sub(g.made).Abs() < fresh:
			defer g.mu.Unlock()
			return g.header, nil
		case g.busy != nil:
			busy := g.busy
			g.mu.Unlock()
			select {
			case <-ctx.Done():
				return "", ctx.Err()
			case <-busy:
			}
			continue
		}
		settled := g.beginLocked()
		g.running = l.makes() && !g.away // Others wait for a login, and not for a look at the cluster.
		g.mu.Unlock()
		done := make(chan error, 1)
		// It goes on when the caller gives up: a person may be signing in.
		go func() { done <- g.make(l, settled) }()
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case err := <-done:
			if err != nil {
				return "", err
			}
		}
	}
}

// make has a login made, once the cluster answers. It is run by one at a time, between beginLocked and endLocked.
func (g *loginGate) make(l *login, settled uint64) error {
	g.mu.Lock()
	away := g.away
	g.mu.Unlock()
	if away && !l.reach(context.Background()) {
		g.mu.Lock()
		defer g.mu.Unlock()
		defer g.endLocked()
		if g.settled == settled {
			g.awayLocked()
		}
		return errAway
	}
	var header string
	var err error
	dark := false
	if l.makes() {
		g.mu.Lock()
		g.running = true
		g.mu.Unlock()
		if header, err = l.ready(); err != nil {
			dark = !l.reach(context.Background())
		}
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	defer g.endLocked()
	switch {
	case err == nil:
		g.failed, g.away, g.header, g.made = nil, false, header, g.now()
	case g.settled != settled: // It was opened meanwhile: what was tried before says nothing.
		return nil
	default:
		return g.failLocked(err, dark)
	}
	return nil
}

// failLocked keeps why there is no login, and answers it. dark says that the cluster did not answer either.
func (g *loginGate) failLocked(err error, dark bool) error {
	if dark {
		g.awayLocked()
		return errAway
	}
	g.failed, g.away = err, false
	g.laterLocked(true)
	return err
}

// unmade is the error of a login that could not be made, where another would be that of a request.
type unmade struct{ error }

func (e unmade) Unwrap() error { return e.error }

// errAway is a login that waits for its cluster. It is no error that client-go sends a request again for, as it does ten times for an end of a connection.
var errAway error = &net.OpError{Op: "dial", Net: "tcp", Err: errors.New("the cluster does not answer")}

func (g *loginGate) beginLocked() uint64 {
	g.busy = make(chan struct{})
	return g.settled
}

func (g *loginGate) endLocked() {
	close(g.busy)
	g.busy, g.running = nil, false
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
		type answer struct {
			verdict verdict
			err     error
		}
		done := make(chan answer, 1)
		go func() {
			result, err := g.settle(l, settled, request.Header.Get("Authorization"))
			done <- answer{result, err}
		}()
		select {
		case <-ctx.Done():
			return closed, ctx.Err()
		case result := <-done:
			return result.verdict, result.err
		}
	}
}

// settle finds out whether a 401 is about the login that the request had, and has a new one made if it is.
func (g *loginGate) settle(l *login, settled uint64, sent string) (verdict, error) {
	header, taken, err := l.asked()
	result := again
	switch {
	case err != nil:
	case taken && (!l.makes() || header == sent):
		result = apart
	case taken: // Another connection with the same program has renewed it.
	case !l.makes():
		result = closed
	default:
		g.mu.Lock()
		g.running = true
		g.mu.Unlock()
		l.renew()
		if header, taken, err = l.asked(); err == nil && !taken {
			result = closed
		}
	}
	var failed unmade
	dark := errors.As(err, &failed) && !l.reach(context.Background())
	g.mu.Lock()
	defer g.mu.Unlock()
	defer g.endLocked()
	if g.settled != settled {
		return again, nil // It was opened meanwhile.
	}
	if failed.error != nil {
		return closed, g.failLocked(failed.error, dark)
	}
	if err != nil {
		return closed, g.failLocked(err, true) // Nobody answered, so nothing is known of the login.
	}
	g.header, g.made = header, g.now()
	if result == apart {
		return apart, nil // The login is as good as it was.
	}
	g.settled++
	if result == closed {
		g.refused, g.tries, g.next = true, 0, time.Time{}
		g.closedLocked()
		if !l.makes() {
			g.laterLocked(false)
		}
	}
	return result, nil
}

// worked is told of an answer of the API server that is no refusal.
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

// question asks the API server who the login is. Everyone who is signed in may ask it, and one that does not know it says so to them alone.
const question = `{"apiVersion":"authentication.k8s.io/v1","kind":"SelfSubjectReview"}`

// asked asks the API server whether it takes the login there is now, and answers the header of that.
func (l *login) asked() (header string, taken bool, err error) {
	ctx, cancel := context.WithTimeout(context.Background(), loginQuestionTimeout)
	defer cancel()
	target := *l.server
	target.Path += "/apis/authentication.k8s.io/v1/selfsubjectreviews"
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, target.String(), strings.NewReader(question))
	if err != nil {
		return "", false, err
	}
	request.Header.Set("User-Agent", userAgent())
	request.Header.Set("Accept", "application/json")
	request.Header.Set("Content-Type", "application/json")
	if l.makes() {
		if header, err = l.ready(); err != nil {
			return "", false, unmade{err}
		}
		if header != "" {
			request.Header.Set("Authorization", header)
		}
	}
	response, err := l.base.RoundTrip(request)
	if err != nil {
		return "", false, err
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode == http.StatusUnauthorized {
		return header, false, nil
	}
	var review struct {
		Status struct {
			UserInfo struct {
				Username string `json:"username"`
			} `json:"userInfo"`
		} `json:"status"`
	}
	_ = json.NewDecoder(io.LimitReader(response.Body, answerLimit)).Decode(&review)
	return header, review.Status.UserInfo.Username != "system:anonymous", nil
}

// errLoginRefused is the answer 401 of a gate that is closed.
func errLoginRefused() error { return unauthorized("Login expired") }

func unauthorized(message string) *apierrors.StatusError {
	return &apierrors.StatusError{ErrStatus: metav1.Status{
		TypeMeta: metav1.TypeMeta{Kind: "Status", APIVersion: "v1"},
		Status:   metav1.StatusFailure, Code: http.StatusUnauthorized, Reason: metav1.StatusReasonUnauthorized, Message: message,
	}}
}

// gatedLimiter asks the gate before it asks the limiter of the connection, so every client that is built from the configuration does, whatever client-go puts above it to sign in.
type gatedLimiter struct {
	flowcontrol.RateLimiter
	gate *gatedTransport
}

func (l gatedLimiter) Wait(ctx context.Context) error {
	if _, err := l.gate.gate.pass(ctx, l.gate.login, loginFresh); err != nil {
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
	// below says that client-go signs in between, and would run the program again at each 401 that it saw. It is told an error in its place. With first, the layer
	// stands above client-go, and one of the same gate below.
	below bool
}

func (t *gatedTransport) WrappedRoundTripper() http.RoundTripper { return t.base }

func (t *gatedTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	if t.first {
		fresh := loginFresh
		if !repeated(request) {
			fresh = time.Second // A login that ran out is made anew for a read alone.
		}
		header, err := t.gate.pass(request.Context(), t.login, fresh)
		if err != nil {
			closeBody(request)
			return nil, err
		}
		if header != "" && request.Header.Get("Authorization") == "" {
			request = signed(request, header) // client-go asks for no login where there is one.
		}
	} else if t.gate.isRefused() && t.login.makes() {
		closeBody(request)
		return nil, errLoginRefused()
	}
	if t.first && t.below {
		return t.base.RoundTrip(request) // The layer below client-go's hears the answer.
	}
	settled := t.gate.count()
	response, err := t.base.RoundTrip(request)
	if err != nil {
		return nil, err
	}
	if response.StatusCode != http.StatusUnauthorized {
		if response.StatusCode < http.StatusInternalServerError {
			t.gate.worked(settled)
		}
		return response, nil
	}
	_ = response.Body.Close()
	result, err := t.gate.after(request.Context(), t.login, settled, request)
	if err != nil {
		return nil, err
	}
	if result == again && repeated(request) {
		header, err := t.gate.pass(request.Context(), t.login, loginFresh)
		if err != nil {
			return nil, err
		}
		next := request.Clone(request.Context())
		if t.below {
			next = signed(request, header)
		}
		if response, err = t.base.RoundTrip(next); err != nil || response.StatusCode != http.StatusUnauthorized {
			return response, err
		}
		_ = response.Body.Close()
		result = apart
	}
	refused := errLoginRefused()
	if result == apart {
		refused = unauthorized("Login not accepted")
	}
	return nil, refused
}

func signed(request *http.Request, header string) *http.Request {
	request = request.Clone(request.Context())
	request.Header.Del("Authorization")
	if header != "" {
		request.Header.Set("Authorization", header)
	}
	return request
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
	// client-go signs a request that is not sent: that has the program run where no login lasts, and once more where the answer is a 401.
	sign := func(code int) (header string, err error) {
		request, err := http.NewRequest(http.MethodGet, server.String(), nil)
		if err != nil {
			return "", err
		}
		response, err := signs(answering(func(request *http.Request) *http.Response {
			header = request.Header.Get("Authorization")
			return &http.Response{StatusCode: code, Body: http.NoBody, Request: request}
		})).RoundTrip(request)
		if err == nil {
			_ = response.Body.Close()
		}
		return header, err
	}
	return &login{
		ready:  func() (string, error) { return sign(http.StatusOK) },
		renew:  func() { _, _ = sign(http.StatusUnauthorized) },
		base:   base,
		server: server,
		reach:  reachOf(config),
	}, nil
}

func reachOf(config *rest.Config) func(context.Context) bool {
	return func(ctx context.Context) bool { return Reachable(ctx, config) }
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
	ready := func() (string, error) { return "", tokens.ready() }
	return &login{ready: ready, renew: tokens.renew, base: base, server: server, reach: reachOf(config)}, nil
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
	return &login{base: base, server: server, reach: reachOf(config)}, nil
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
		return &gatedTransport{base: base, gate: gate, login: signs, first: true, below: below}
	}, nil
}
