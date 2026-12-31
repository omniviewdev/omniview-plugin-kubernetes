package kubeauth

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/util/flowcontrol"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/writeoutcome"
	"github.com/omniview/kubernetes/pkg/utils/tie"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// refusedPauses are the pauses after which a refused login that costs no program is tried again with a request, the last of them for good.
var refusedPauses = []time.Duration{time.Second, 5 * time.Second, 30 * time.Second, 2 * time.Minute}

const (
	// loginQuestionTimeout bounds the one request that says whether the API server takes a login.
	loginQuestionTimeout = 10 * time.Second
	// loginLook is the pause between two looks for a cluster that does not answer. No login is made by itself before it does. It is short: whoever is told that the
	// cluster is away waits longer each time before it asks again, and a look costs one connection without a login.
	loginLook = 2 * time.Second
	// loginFresh is how long a login is used without a question whether it lasts. A computer whose clock is ahead takes each new one for one that is over.
	loginFresh = 5 * time.Second
	// loginGrace is the least time between two logins that are made for starts. Every page that is open starts the connection by itself, and all of them wait for one.
	loginGrace = 3 * time.Second
	// loginQuick is how soon a program that asked nobody ends, and loginAgain the pause before such a one is run once more.
	loginQuick = 3 * time.Second
	loginAgain = 30 * time.Second
	// loginPaths bounds the paths that are tried, once each, with a login that is refused behind something that blocks the question.
	loginPaths = 10
	// provenPaths bounds what is kept of the requests that a login worked for.
	provenPaths = 100
	// loginFileLook is how often a closed gate looks whether the kubeconfig was written.
	loginFileLook = time.Second
	// loginNap is the least time by which the clock ran ahead of the computer for it to have slept.
	loginNap = 30 * time.Second
	// answerLimit bounds what is read of an answer that says something of the login.
	answerLimit = 64 << 10
)

// login is how the clients of one bundle sign in.
type login struct {
	// ready makes a login where there is none that lasts, and answers the header of the ones that have one. ran says that it did. Nil: it is in the kubeconfig
	// and is not made.
	ready func() (header string, ran bool, err error)
	// renew makes one, whether the one there is lasts or not. Nil with ready.
	renew func() (header string, err error)
	// base reaches the API server and makes no login by itself. It signs what ready answers no header for.
	base http.RoundTripper
	// server is the API server.
	server *url.URL
	// reach says, without a login, whether the API server answers.
	reach func(context.Context) bool
}

func (l *login) makes() bool { return l.ready != nil }

// loginGate stands before all clients of one connection. client-go remembers nothing of a login that was refused: it runs the login program again after each 401,
// for each request and each watch, and again before each request where the program failed. A program can open a browser, and a server can lock an account that
// asks too often. What the gate lets through follows from what it believes (loginBelief).
type loginGate struct {
	// print is that of the login, and program what makes it, if a program does.
	print   [sha256.Size]byte
	program *programOf
	// before is the gate of a login that the context had before, for which a program still ran when this one was made.
	before *loginGate

	now func() time.Time
	// file is the kubeconfig as it is now.
	file func() fileStamp
	// up is how long the computer has been awake.
	up func() time.Duration
	// after is time.After.
	after func(time.Duration) <-chan time.Time

	mu     sync.Mutex
	belief loginBelief
	// busy is closed when the login that is being made or looked at is settled. running says that nothing is sent before.
	busy    chan struct{}
	running bool
	// looks says that it is seen whether the cluster answers, and that no login is made meanwhile.
	looks bool
	// ended says that a person ended the program that runs for it.
	ended bool
	// settled counts the changes of the login. A request that began before the last one says nothing of it.
	settled uint64
	// failed is why there is no login (loginFailed).
	failed error
	// header is the login that was made last, made when that was looked at last, and ran when the program ended last.
	header    string
	made, ran time.Time
	// tries counts the refusals in a row, and next is when a request is tried again, or the cluster is looked for.
	tries int
	next  time.Time
	tried map[string]bool
	// proven is what the login worked for since it was made, by method and path.
	proven map[string]bool
	// apart are the paths that were refused with a login that works for others, whichever login it was. The API server could not be asked about them.
	apart map[string]bool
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
	gate := newLoginGate(kubeconfigPath)
	gate.print = print
	if signs := config.ExecProvider; signs != nil {
		gate.program = newProgramOf(signs, loginLongest)
	}
	gate.before = loginGates.m[key].gate.stillRuns()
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
	write(config.Host, config.Username, config.Password, config.BearerTokenFile, config.CertFile, config.KeyFile)
	if config.BearerTokenFile == "" {
		write(config.BearerToken) // Else it is what the file held just now, which client-go reads anew.
	}
	write(string(config.CertData), string(config.KeyData))
	if run := config.ExecProvider; run != nil {
		write(run.Command, run.Args, run.Env, run.APIVersion)
	}
	if provider := config.AuthProvider; provider != nil {
		write(provider.Name)
		for _, key := range slices.Sorted(maps.Keys(provider.Config)) {
			// It keeps its tokens beside what names it.
			if !slices.Contains([]string{"access-token", "id-token", "refresh-token", "expiry", "expires-in", "expires-on"}, key) {
				write(key, provider.Config[key])
			}
		}
	}
	return [sha256.Size]byte(hash.Sum(nil))
}

func newLoginGate(path string) *loginGate {
	return &loginGate{file: func() fileStamp { return stampOf(path) }, now: time.Now, up: awake, after: time.After, belief: loginBelief{spare: true}}
}

// start is a person who starts the connection.
func (g *loginGate) start() {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.onLocked(pressed, "")
}

// stillRuns is the gate, or one before it, that has a program running. Nil: there is none, and so none is kept.
func (g *loginGate) stillRuns() *loginGate {
	for ; g != nil; g = g.before {
		if p := g.program; p != nil && p.launched != nil && p.launched.Runs() {
			return g
		}
	}
	return nil
}

// end ends the program that is running for the login.
func (g *loginGate) end() {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.before != nil {
		g.before.end()
	}
	if p := g.program; p != nil && p.launched != nil && p.launched.End() && g.busy != nil {
		g.ended = true
	}
}

// onLocked takes in what happened. What was asked before a change of the login says nothing of it after.
func (g *loginGate) onLocked(event loginEvent, path string) {
	was := g.belief
	g.belief = was.on(event, path)
	is := g.belief
	learned := was.login == loginUntested && is.login == loginGood // It is the same login.
	if is.login != was.login && !learned || is.owed != was.owed || event == loginMade {
		g.settled++
	}
	switch {
	case is.cluster == clusterAway:
		g.next = g.now().Add(loginLook)
		g.closedLocked()
	case is.login == loginRefused && was.login != loginRefused:
		g.tries, g.tried = 0, map[string]bool{path: true}
		g.pauseLocked()
		g.closedLocked()
	case is.login == loginWaits && was.login != loginWaits:
		g.next = g.now().Add(loginAgain)
		g.closedLocked()
	case is.login == loginFailed:
		g.closedLocked()
	}
	if is.owed != owedNothing {
		g.made = time.Time{}
	}
	if event == loginMade {
		g.proven = nil
	}
}

// pauseLocked says when a request is tried again with a refused login.
func (g *loginGate) pauseLocked() {
	g.next = g.now().Add(refusedPauses[min(g.tries, len(refusedPauses)-1)])
	g.tries++
}

func (g *loginGate) closedLocked() {
	g.stamp, g.looked, g.closedAt, g.closedUp = g.file(), g.now(), g.now(), g.up()
}

// lookOutsideLocked notices, while the gate is closed, that the kubeconfig was written or that the computer slept.
func (g *loginGate) lookOutsideLocked() {
	if b := g.belief; g.busy != nil || b.login != loginRefused && b.login != loginFailed && b.login != loginWaits && b.cluster != clusterAway {
		return
	}
	now, up := g.now(), g.up()
	// The wall clock: without Round, the difference is that of the clock that stands still.
	happened := now.Round(0).Sub(g.closedAt.Round(0))-(up-g.closedUp) >= loginNap
	if now.Sub(g.looked) >= loginFileLook {
		g.looked = now
		happened = happened || g.file() != g.stamp
	}
	if happened {
		g.onLocked(changed, "")
		g.closedLocked()
	}
}

// pass returns once a request may be sent, with the header of its login where that was made here, or says why none is sent. fresh is how old a look at the login
// may be, and path what is asked for, if that is known.
func (g *loginGate) pass(ctx context.Context, l *login, fresh time.Duration, path string) (string, error) {
	for {
		g.mu.Lock()
		g.lookOutsideLocked()
		b, due := g.belief, !g.now().Before(g.next)
		makes := b.owed != owedNothing && b.cluster != clusterAway
		var wait <-chan time.Time
		var do func(*login) error
		switch {
		case g.running:
		case makes:
			if early := loginGrace - g.now().Sub(g.ran); b.owed == owedToPerson && !g.ran.IsZero() && early > 0 {
				wait = g.after(early)
			}
			do = g.make
		case b.cluster == clusterAway && (!due || g.busy != nil):
			g.mu.Unlock()
			return "", errAway
		case b.cluster == clusterAway:
			do = g.look
		case b.login == loginFailed:
			defer g.mu.Unlock()
			return "", g.failed
		case b.login == loginWaits && !due:
			g.mu.Unlock()
			return "", ErrLoggingIn
		case b.login == loginWaits:
			do = g.make
		case b.login == loginRefused:
			defer g.mu.Unlock()
			return g.tryLocked(l, path, due)
		case !l.makes():
			g.mu.Unlock()
			return "", nil
		case g.now().Sub(g.made).Abs() < fresh:
			defer g.mu.Unlock()
			return g.header, nil
		default:
			do = g.check
		}
		if wait != nil || g.busy != nil {
			busy := g.busy
			g.mu.Unlock()
			select {
			case <-ctx.Done():
				return "", ctx.Err()
			case <-wait:
			case <-busy:
			}
			continue
		}
		g.busy, g.running = make(chan struct{}), true
		if b.cluster != clusterAway {
			g.onLocked(loginBegun, "")
		}
		g.mu.Unlock()
		done := make(chan error, 1)
		// It goes on when the caller gives up: a person may be signing in.
		go func() { done <- do(l) }()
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

// tryLocked lets a request through a gate that is closed over a refused login, where that costs no program: each path once where only some may be refused, and
// one after each pause.
func (g *loginGate) tryLocked(l *login, path string, due bool) (string, error) {
	switch {
	case !g.belief.clear && path != "" && !g.tried[path] && len(g.tried) < loginPaths:
		g.tried[path] = true
	case (!l.makes() || !g.belief.clear) && due:
		g.pauseLocked()
	default:
		return "", errLoginRefused()
	}
	return g.header, nil
}

func (g *loginGate) endLocked() {
	close(g.busy)
	g.busy, g.running, g.ended = nil, false, false
}

// look looks for the cluster without a login.
func (g *loginGate) look(l *login) error {
	answers := g.finds(l)
	g.mu.Lock()
	defer g.mu.Unlock()
	defer g.endLocked()
	if answers {
		g.onLocked(clusterFound, "")
		return nil
	}
	g.onLocked(clusterLost, "")
	return errAway
}

// finds says whether the cluster answers. g.mu is not held.
func (g *loginGate) finds(l *login) bool {
	looks := func(now bool) {
		g.mu.Lock()
		defer g.mu.Unlock()
		g.looks = now
	}
	looks(true)
	defer looks(false)
	return l.reach(context.Background())
}

// check has a login made where there is none that lasts.
func (g *loginGate) check(l *login) error { return g.login(l, l.ready) }

// make has a login made.
func (g *loginGate) make(l *login) error {
	return g.login(l, func() (string, bool, error) {
		header, err := l.renew()
		return header, true, err
	})
}

func (g *loginGate) login(l *login, by func() (string, bool, error)) error {
	g.mu.Lock()
	began := g.now()
	g.mu.Unlock()
	header, ran, err := by()
	quick := g.clock().Sub(began) < loginQuick
	lost := err != nil && !g.finds(l)
	g.mu.Lock()
	defer g.mu.Unlock()
	defer g.endLocked()
	if err == nil && !ran {
		g.onLocked(loginLasts, "")
		g.header, g.made = header, g.now()
		return nil
	}
	return g.madeLocked(header, err, lost, quick)
}

// madeLocked takes in how a login ended. There is no error where one is owed to a person who started the connection meanwhile.
func (g *loginGate) madeLocked(header string, err error, lost, quick bool) error {
	if g.ran = g.now(); g.ended {
		g.ran, quick = time.Time{}, false // The next start does not wait, and this one is not made once more by itself.
	}
	if err == nil {
		g.onLocked(loginMade, "")
		g.header, g.made = header, g.now()
		return nil
	}
	event := loginNotMade
	if quick && !lost {
		event = loginNotMadeQuickly
	}
	g.onLocked(event, "")
	g.failed = err
	switch {
	case g.belief.owed == owedToPerson:
		return nil
	case lost:
		g.onLocked(clusterLost, "")
		return errAway
	case g.belief.login == loginWaits:
		return ErrLoggingIn
	}
	return err
}

// ErrLoggingIn is a login that is made once more in a while. It is no failure of the login, so that whoever asks goes on asking.
var ErrLoggingIn error = resourcev2.NewError("UNAVAILABLE", "Logging in")

// errAway is a login that waits for its cluster. It is no error that client-go sends a request again for, as it does ten times for an end of a connection.
var errAway error = &net.OpError{Op: "dial", Net: "tcp", Err: errors.New("the cluster does not answer")}

// verdict is what a 401 comes to.
type verdict int

const (
	// again: there is a login that was made since, or that the API server takes.
	again verdict = iota
	// apart: the login is taken, and what the request asked refuses it by itself, as an aggregated API can.
	apart
	// closed: the login is refused.
	closed
)

// settle settles a 401 to a request that was sent at settled.
func (g *loginGate) settle(ctx context.Context, l *login, settled uint64, request *http.Request) (verdict, error) {
	for {
		g.mu.Lock()
		if g.belief.login == loginRefused {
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
		g.busy = make(chan struct{})
		g.mu.Unlock()
		type answer struct {
			verdict verdict
			err     error
		}
		done := make(chan answer, 1)
		path := request.URL.Path
		if !repeated(request) {
			path = anyPath
		}
		go func() {
			result, err := g.ask(l, settled, request, path)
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

// ask finds out whether a 401 is about the login that the request was sent with, and has one made if it is and none was since the last change.
func (g *loginGate) ask(l *login, settled uint64, request *http.Request, path string) (verdict, error) {
	sent, what := request.Header.Get("Authorization"), provenAs(request)
	g.mu.Lock()
	// One that was made just now is asked about as it is: where it is over by the clock already, a look at it would make another.
	header, held := sent, g.belief.login == loginUntested && !g.belief.spare && g.now().Sub(g.made).Abs() < loginFresh
	g.mu.Unlock()
	for anew := false; ; anew = true { // anew: this is the login that was made here.
		if !anew {
			g.begin()
		}
		began := g.clock()
		used, ran, said, err := l.asked(header, held || anew)
		header = used
		quick := g.clock().Sub(began) < loginQuick
		if err != nil {
			lost := !g.finds(l)
			var failed unmade
			g.mu.Lock()
			switch {
			case g.settled != settled:
				g.endLocked()
				g.mu.Unlock()
				return again, nil
			case errors.As(err, &failed):
				err = g.madeLocked("", failed.error, lost, quick)
				if err == nil {
					g.endLocked()
					g.mu.Unlock()
					return again, nil // It is made before the request is sent again.
				}
			case ran || anew || held:
				err = nil // The request says how the new login stands, and whether the cluster is there.
			case lost:
				g.onLocked(clusterLost, "")
				if g.belief.owed == owedToPerson {
					g.endLocked()
					g.mu.Unlock()
					return again, nil // It is made before the request is sent again.
				}
				err = errAway
			default:
				err = nil // The cluster is there. Who dropped the question is not known, and nor is the login.
			}
			if err != nil {
				g.endLocked()
				g.mu.Unlock()
				return closed, err
			}
			g.mu.Unlock()
		}
		g.mu.Lock()
		if g.settled != settled {
			g.endLocked()
			g.mu.Unlock()
			return again, nil // A person started it meanwhile.
		}
		if ran {
			anew = true
			_ = g.madeLocked(header, nil, false, false)
		}
		if said == saidKnown {
			if said = saidNothing; g.belief.login == loginGood && !g.proven[what] {
				said = saidYes
			}
		}
		if said == saidNothing && anew {
			g.endLocked()
			g.mu.Unlock()
			return again, nil // The request says how the new login stands.
		}
		switch {
		case said == saidNothing && g.proven[what]:
			delete(g.proven, what)
			said = refusedNow
		case said == saidNothing && g.apart[request.URL.Path] && g.belief.login == loginGood:
			g.endLocked()
			g.mu.Unlock()
			return apart, nil
		}
		g.onLocked(said, path)
		g.header = header
		if b := g.belief; b.owed == owedNothing {
			g.endLocked()
			g.mu.Unlock()
			switch {
			case b.login == loginRefused:
				return closed, nil
			case said == saidYes && l.makes() && (header != sent || anew):
				return again, nil
			}
			return apart, nil
		}
		g.running = true
		g.onLocked(loginBegun, "")
		g.mu.Unlock()
		began = g.clock()
		made, err := l.renew()
		quick = g.clock().Sub(began) < loginQuick
		lost := err != nil && !g.finds(l)
		g.mu.Lock()
		err = g.madeLocked(made, err, lost, quick)
		if err != nil || g.belief.owed == owedToPerson {
			g.endLocked()
			g.mu.Unlock()
			if err != nil {
				return closed, err
			}
			return again, nil // It is made before the request is sent again.
		}
		header, g.running = made, false
		settled = g.settled
		g.mu.Unlock()
	}
}

// provenAs is how a request is kept that its login worked for.
func provenAs(request *http.Request) string { return request.Method + " " + request.URL.Path }

// answered is told of an answer that is no refusal, to a request that was sent at settled.
func (g *loginGate) answered(settled uint64, request *http.Request) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.settled != settled || g.busy != nil || strings.HasSuffix(request.URL.Path, questionPath) {
		return // The question itself is answered by whatever stands in front, too.
	}
	path, alone := request.URL.Path, g.belief.culprit
	g.onLocked(worked, path)
	delete(g.apart, path)
	if alone != "" && alone != anyPath && alone != path && len(g.apart) < provenPaths {
		if g.apart == nil {
			g.apart = map[string]bool{}
		}
		g.apart[alone] = true
	}
	if g.proven == nil {
		g.proven = map[string]bool{}
	}
	if len(g.proven) < provenPaths {
		g.proven[provenAs(request)] = true
	}
}

// unmade is the error of a login that could not be made, where another would be that of a request.
type unmade struct{ error }

func (e unmade) Unwrap() error { return e.error }

func (g *loginGate) begin() {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.onLocked(loginBegun, "")
}

func (g *loginGate) clock() time.Time {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.now()
}

func (g *loginGate) count() uint64 {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.settled
}

// questionPath is where question is asked.
const questionPath = "/apis/authentication.k8s.io/v1/selfsubjectreviews"

// question asks the API server who the login is. Everyone who is signed in may ask it.
const question = `{"apiVersion":"authentication.k8s.io/v1","kind":"SelfSubjectReview"}`

// anonymous is who the API server takes a login for that it does not know, where it lets such in.
const anonymous = "system:anonymous"

// asked asks the API server whether it takes the login there is now, and answers the header of that.
func (l *login) asked(made string, held bool) (header string, ran bool, said loginEvent, err error) {
	ctx, cancel := context.WithTimeout(context.Background(), loginQuestionTimeout)
	defer cancel()
	target := *l.server
	target.Path += questionPath
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, target.String(), strings.NewReader(question))
	if err != nil {
		return "", false, saidNothing, err
	}
	request.Header.Set("User-Agent", userAgent())
	request.Header.Set("Accept", "application/json")
	request.Header.Set("Content-Type", "application/json")
	if l.makes() {
		if header = made; !held {
			if header, ran, err = l.ready(); err != nil {
				return "", ran, saidNothing, unmade{err}
			}
		}
		if header != "" {
			request.Header.Set("Authorization", header)
		}
	}
	response, err := l.base.RoundTrip(request)
	if err != nil {
		return header, ran, saidNothing, err
	}
	defer func() { _ = response.Body.Close() }()
	return header, ran, saidOf(response), nil
}

// saidOf is what an answer to the question says. Only the API server itself says yes or no.
func saidOf(response *http.Response) loginEvent {
	var answer struct {
		Kind    string `json:"kind"`
		Message string `json:"message"`
		Status  json.RawMessage
	}
	if json.NewDecoder(io.LimitReader(response.Body, answerLimit)).Decode(&answer) != nil {
		return saidNothing
	}
	switch code := response.StatusCode; {
	case code == http.StatusUnauthorized && answer.Kind == "Status":
		return saidNo // One of a gateway in front of it is about its own login, or its own routes.
	case code < http.StatusMultipleChoices && answer.Kind == "SelfSubjectReview":
		var status struct {
			UserInfo struct {
				Username string `json:"username"`
			} `json:"userInfo"`
		}
		switch err := json.Unmarshal(answer.Status, &status); {
		case err != nil || status.UserInfo.Username == "":
			return saidNothing
		case status.UserInfo.Username == anonymous:
			return saidNo
		}
		return saidYes
	case (code == http.StatusForbidden || code == http.StatusNotFound) && answer.Kind == "Status":
		// It does not know the question, or does not allow it.
		if strings.Contains(answer.Message, anonymous) {
			return saidNo
		}
		return saidKnown
	}
	return saidNothing
}

// PathRefused is the message of the answer 401 where the login is taken, and the path alone refuses it.
const PathRefused = diag.PathRefused

// LoginExpired is the message of the answer 401 where the login itself is not taken.
const LoginExpired = "Login expired"

// errLoginRefused is the answer 401 of a gate that is closed.
func errLoginRefused() error { return unauthorized(LoginExpired) }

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
	if _, err := l.gate.gate.pass(ctx, l.gate.login, loginFresh, ""); err != nil {
		return err
	}
	return l.RateLimiter.Wait(ctx)
}

// tryKey marks the request that a closed gate let through, for the layer below client-go.
type tryKey struct{}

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
			fresh = time.Second // It is not sent twice, so it is not sent with a login that has just run out.
		}
		header, err := t.gate.pass(request.Context(), t.login, fresh, request.URL.Path)
		if err != nil {
			return nil, tie.RefuseRequest(request, err)
		}
		if header != "" && request.Header.Get("Authorization") == "" {
			request = signed(request, header) // client-go asks for no login where there is one.
		}
		if t.below && t.gate.isRefused() {
			request = request.WithContext(context.WithValue(request.Context(), tryKey{}, true))
		}
	} else if t.gate.isRefused() && t.login.makes() && request.Context().Value(tryKey{}) == nil {
		return nil, tie.RefuseRequest(request, errLoginRefused())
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
			t.gate.answered(settled, request)
		}
		return response, nil
	}
	said := sentence(response)
	result, err := t.gate.settle(request.Context(), t.login, settled, request)
	if err != nil {
		return nil, writeoutcome.Answered(err, said) // It says why there is no login, and not that the server refused the request.
	}
	if result == again && repeated(request) {
		header, err := t.gate.pass(request.Context(), t.login, loginFresh, request.URL.Path)
		if err != nil {
			return nil, err
		}
		next := request.Clone(request.Context())
		if t.below {
			next = signed(request, header)
		}
		settled := t.gate.count()
		if response, err = t.base.RoundTrip(next); err != nil {
			return nil, err
		}
		if response.StatusCode != http.StatusUnauthorized {
			if response.StatusCode < http.StatusInternalServerError {
				t.gate.answered(settled, request)
			}
			return response, nil
		}
		_ = response.Body.Close()
		if result, err = t.gate.settle(request.Context(), t.login, settled, next); err != nil {
			return nil, err
		}
		if result == again {
			result = apart
		}
	}
	refused := errLoginRefused()
	if result == apart {
		refused = unauthorized(PathRefused)
	}
	return nil, writeoutcome.Answered(refused, said)
}

// maxRefusal and maxRefusalWait bound what is read of a refusal.
const (
	maxRefusal     = 64 << 10
	maxRefusalWait = 3 * time.Second
)

// sentence closes the answer 401 and is what the API server says in it: "Unauthorized" of a login, and else the words of what
// refused the request behind it, such as a policy. It is empty of an answer that is no Status, or that does not come to its end.
func sentence(response *http.Response) string {
	defer func() { _ = response.Body.Close() }()
	defer time.AfterFunc(maxRefusalWait, func() { _ = response.Body.Close() }).Stop() // It ends the read.
	var status metav1.Status
	if json.NewDecoder(io.LimitReader(response.Body, maxRefusal)).Decode(&status) != nil {
		return ""
	}
	return status.Message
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
	return g.belief.login == loginRefused
}

// repeated says that a request may be sent once more. A write never is.
func repeated(request *http.Request) bool {
	return (request.Method == http.MethodGet || request.Method == http.MethodHead) && (request.Body == nil || request.Body == http.NoBody)
}

// signsIn says that a request with this configuration has a login. One that has none is refused for good reason, and no gate helps.
func signsIn(config *rest.Config) bool {
	return config.ExecProvider != nil || config.AuthProvider != nil || config.BearerToken != "" || config.BearerTokenFile != "" || config.Username != "" ||
		len(config.CertData) > 0 || config.CertFile != ""
}

// gated has the clients of config ask the gate of its context, and returns what stands above a transport of theirs. Every bundle of a context has the same gate.
// started says that the bundle is of a connection that starts, which opens it. Nil, nil: there is no login to hold back.
func gated(config *rest.Config, kubeconfigPath, kubeContext string, tokens *eksAuthTransport, eks http.RoundTripper, started bool) (func(http.RoundTripper) http.RoundTripper, error) {
	if tokens == nil && !signsIn(config) {
		return nil, nil
	}
	gate := loginGateOf(kubeconfigPath, kubeContext, config)
	var signs *login
	var err error
	below := false
	switch asked := config.ExecProvider; {
	case tokens != nil:
		signs, err = eksLogin(config, tokens, eks)
	case asked != nil:
		// All that is built from the configuration runs the program in the same way, shells and tunnels too.
		config.ExecProvider = gate.program.runs
		if signs, err = execLogin(config, gate.program); errors.Is(err, errNoProgram) {
			config.ExecProvider = asked
			signs, err = keptLogin(config)
			break
		}
		below = true
	default:
		signs, err = keptLogin(config)
	}
	if err != nil {
		return nil, err
	}
	gate.fix(!signs.makes())
	if started {
		gate.start()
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

// errOtherLogin is a start of a connection whose clients have a login that the kubeconfig has no more.
var errOtherLogin = resourcev2.NewError("CONFLICT", "The kubeconfig has another login now. Disconnect, then connect.")

// startAgain is a start of a connection that runs already. Such a start makes no new clients, so those there are ask once more for their login. Clients cannot
// take another login than the one they were built with.
func startAgain(gate *loginGate, kubeconfigPath, kubeContext string, built *rest.Config) func(context.Context) error {
	return func(ctx context.Context) error {
		// A login that is signed here is read anew each time that it is made.
		if gate.works() || !signsIn(built) {
			gate.start()
			return nil
		}
		if config, err := new(DefaultAuthStrategy).BuildRestConfig(ctx, kubeconfigPath, kubeContext); err == nil && loginPrint(config) != gate.print {
			return errOtherLogin // The program of the old one is of no use.
		}
		gate.start()
		return nil
	}
}

// fix says whether the login is in the kubeconfig, which is so for as long as the gate lives.
func (g *loginGate) fix(fixed bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.belief.fixed = fixed
}

func (g *loginGate) works() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.belief.login == loginGood && g.belief.cluster != clusterAway
}
