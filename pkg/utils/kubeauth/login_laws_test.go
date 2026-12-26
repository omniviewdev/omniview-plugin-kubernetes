package kubeauth

import (
	"context"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

// loginWorld is all that is outside of a gate: the program and the logins it makes, the API server and what stands before it, the kubeconfig and the computer.
type loginWorld struct {
	// fixed is a login that is in the kubeconfig: the token "one".
	fixed        bool
	clock, awake time.Duration
	written      int

	// makes is what the program answers now, or "" where it fails, after took.
	makes string
	took  time.Duration
	// held is what client-go holds of it, and runs how often it ran.
	held string
	runs int
	// during happens once, while the program runs.
	during func()
	// over has each login be over by the clock when it is made.
	over bool
	// quick says that it failed quickly since the last change.
	quick bool

	// sent counts the requests that got past the gate.
	sent    int
	takes   string
	secrets bool // refused to everybody
	up      bool
	seen    bool // what a look for the cluster says while it is up
	looking func()
	answer  int // to the question: 0 the API server, 1 and 3 a gateway in its place, 2 nobody, 4 a gateway that knows the logins itself, 5 one that allows nobody the question
}

func newLoginWorld() *loginWorld {
	return &loginWorld{clock: time.Hour, awake: time.Hour, makes: "one", takes: "one", up: true, seen: true}
}

func (w *loginWorld) run() (string, error) {
	w.runs++
	w.clock, w.awake = w.clock+w.took, w.awake+w.took
	makes := w.makes
	if during := w.during; during != nil {
		w.during = nil
		during()
	}
	if makes == "" {
		w.quick = w.quick || w.took < loginQuick
		return "", errors.New("getting credentials: exec: executable login failed with exit code 1")
	}
	w.held = makes
	return "Bearer " + w.held, nil
}

func (w *loginWorld) login() *login {
	server, _ := url.Parse("https://api")
	l := &login{server: server, base: answeringOr(w.send), reach: func(context.Context) bool {
		if w.looking != nil {
			w.looking()
		}
		return w.up && w.seen
	}}
	if w.fixed {
		return l
	}
	l.renew = w.run
	l.end = func() {} // The run ends as the test says.
	l.ready = func() (string, bool, error) {
		if w.held == "" || w.over {
			header, err := w.run()
			return header, true, err
		}
		return "Bearer " + w.held, false, nil
	}
	return l
}

type answeringOr func(*http.Request) (*http.Response, error)

func (a answeringOr) RoundTrip(request *http.Request) (*http.Response, error) { return a(request) }

func (w *loginWorld) send(request *http.Request) (*http.Response, error) {
	answer := func(code int, body string) (*http.Response, error) {
		return &http.Response{StatusCode: code, Body: io.NopCloser(strings.NewReader(body))}, nil
	}
	if !strings.HasSuffix(request.URL.Path, "/selfsubjectreviews") {
		w.sent++
	}
	if !w.up {
		return nil, errors.New("connection refused")
	}
	good := request.Header.Get("Authorization") == "Bearer "+w.takes || w.fixed && w.takes == "one"
	if strings.HasSuffix(request.URL.Path, "/selfsubjectreviews") {
		switch {
		case w.answer == 1:
			return answer(http.StatusForbidden, "blocked")
		case w.answer == 2:
			return nil, errors.New("EOF")
		case w.answer == 5:
			return answer(http.StatusForbidden, `{"kind":"Status","code":403}`)
		case w.answer == 3:
			return answer(http.StatusUnauthorized, "<html>no such route")
		case good:
			return answer(http.StatusCreated, `{"kind":"SelfSubjectReview","status":{"userInfo":{"username":"somebody"}}}`)
		}
		if w.answer == 4 {
			return answer(http.StatusUnauthorized, "<html>log in")
		}
		return answer(http.StatusUnauthorized, `{"kind":"Status","code":401}`)
	}
	if !good || w.secrets && strings.HasSuffix(request.URL.Path, "/secrets") {
		return answer(http.StatusUnauthorized, "")
	}
	return answer(http.StatusOK, "")
}

// lawful is a gate in a world, driven as the clients of a connection drive it.
type lawful struct {
	*loginWorld
	gate *loginGate
	send http.RoundTripper
	// allowed is how often the program may have run by itself or for a person.
	allowed int
	// joined says that a person put things right and started it while the program ran.
	joined bool
}

func newLawful() *lawful { return newLawfulWith(false) }

func newLawfulWith(fixed bool) *lawful {
	w := newLoginWorld()
	w.fixed = fixed
	start := time.Unix(1_000_000, 0)
	gate := &loginGate{belief: loginBelief{spare: true, fixed: fixed}, file: func() fileStamp { return fileStamp{size: int64(w.written)} }}
	gate.now = func() time.Time { return start.Add(w.clock) }
	gate.up = func() time.Duration { return w.awake }
	gate.after = func(d time.Duration) <-chan time.Time {
		w.clock, w.awake = w.clock+d, w.awake+d
		over := make(chan time.Time)
		close(over)
		return over
	}
	l := w.login()
	if fixed {
		return &lawful{loginWorld: w, gate: gate, send: &gatedTransport{base: l.base, gate: gate, login: l, first: true}}
	}
	below := &gatedTransport{base: l.base, gate: gate, login: l, below: true}
	return &lawful{loginWorld: w, gate: gate, send: &gatedTransport{base: below, gate: gate, login: l, first: true, below: true}}
}

func (l *lawful) ask(method, path string) error {
	request, _ := http.NewRequest(method, "https://api/api/v1/namespaces/ns/"+path, nil)
	response, err := l.send.RoundTrip(request)
	if err == nil && response.StatusCode >= 300 {
		return errors.New(response.Status)
	}
	return err
}

type lawEvent struct {
	name string
	// changes says that something outside changed.
	changes bool
	do      func(*lawful)
}

func ticks(d time.Duration) func(*lawful) {
	return func(l *lawful) { l.clock, l.awake = l.clock+d, l.awake+d }
}

var lawEvents = []lawEvent{
	{"a person starts it", true, func(l *lawful) { l.gate.start() }},
	{"pods", false, func(l *lawful) { _ = l.ask(http.MethodGet, "pods") }},
	{"secrets", false, func(l *lawful) { _ = l.ask(http.MethodGet, "secrets") }},
	{"a write", false, func(l *lawful) { _ = l.ask(http.MethodPost, "pods") }},
	{"a minute goes by", false, ticks(time.Minute)},
	{"the login ends and a new one can be had", true, func(l *lawful) { l.takes += "+"; l.makes = l.takes }},
	{"the login ends and none can be had", true, func(l *lawful) { l.takes += "+" }},
	{"the login is over by the clock", true, func(l *lawful) { l.held = "" }},
	{"the program breaks", true, func(l *lawful) { l.makes, l.took = "", 0 }},
	{"a person takes long and gives up", true, func(l *lawful) { l.makes, l.took = "", time.Minute }},
	{"the login can be had again", true, func(l *lawful) {
		if l.fixed {
			l.takes = "one"
		}
		l.makes, l.took = l.takes, 0
	}},
	{"the cluster goes or comes", true, func(l *lawful) { l.up = !l.up }},
	{"looks are wrong, or right again", true, func(l *lawful) { l.seen = !l.seen }},
	{"the question is answered in another way", true, func(l *lawful) { l.answer = (l.answer + 1) % 6 }},
	{"secrets are refused, or no more", true, func(l *lawful) { l.secrets = !l.secrets }},
	{"the kubeconfig is written", true, func(l *lawful) { l.written++; ticks(2 * loginFileLook)(l) }},
	{"a person puts it right and starts it while the program next runs", true, func(l *lawful) {
		l.during = func() {
			l.takes += "+"
			l.makes, l.took, l.joined = l.takes, 0, true
			l.gate.start()
		}
	}},
	{"new logins are over by the clock, or last again", true, func(l *lawful) { l.over = !l.over }},
	{"the computer sleeps", true, func(l *lawful) { l.clock += time.Hour }},
}

// obeys drives a new gate through the events and says which law was broken.
func obeys(events []int, fixed bool) (broken string) {
	l := newLawfulWith(fixed)
	l.gate.start()
	l.allowed = 1
	for _, i := range events {
		event := lawEvents[i]
		if event.changes {
			l.allowed++
			l.quick = false
		}
		event.do(l)
		joined := l.joined
		if joined {
			l.joined = false
			l.allowed += 2 // The login ended, and a person started it.
		}
		if l.over {
			l.allowed = max(l.allowed, l.runs) // Each request that asks whether its login lasts has one made.
		}
		quick := 0
		if l.quick {
			quick = 1
		}
		if l.runs > l.allowed+quick {
			return "by itself: more logins than changes"
		}
		if l.quick {
			l.allowed++ // The one that is made once more after a quick failure was had.
			l.quick = false
		}
		if i == 0 || joined {
			// The first law.
			before, sent := l.runs, l.sent
			healthy := l.up && l.makes == l.takes && l.during == nil
			if fixed {
				healthy = l.up && l.takes == "one"
			}
			err := l.ask(http.MethodGet, "pods")
			switch {
			case healthy && err != nil:
				return "a person: it works, and is refused: " + err.Error()
			case err != nil && l.runs == before && l.sent == sent:
				return "a person: refused, and no login was made: " + err.Error()
			case l.joined:
				l.joined = false
				l.allowed += 2
				if err := l.ask(http.MethodGet, "pods"); err != nil && l.up {
					return "a person who started it during a run: it works, and is refused: " + err.Error()
				}
			case l.runs > before+2 || l.runs > before+1 && !l.over && !joined:
				return "a person: too many logins"
			}
		}
		if l.gate.busy != nil {
			return "it is busy for good"
		}
	}
	// The third law, where a login works at the end.
	if l.during = nil; l.over || l.ask(http.MethodGet, "pods") != nil {
		return ""
	}
	lost := l.answer == 2 && !l.seen
	// What is refused for its path stops nothing else.
	refused := l.secrets
	l.secrets = true
	if !fixed {
		l.makes, l.took = l.takes, 0
	}
	if l.ask(http.MethodGet, "secrets") == nil {
		return "secrets are refused, and are answered"
	}
	if err := l.ask(http.MethodGet, "pods"); err != nil && !lost {
		return "one path is refused, and nothing else goes on: " + err.Error()
	}
	if l.secrets = refused; lost {
		return ""
	}
	if fixed {
		l.takes = "another"
		if err := l.ask(http.MethodGet, "pods"); err == nil || !strings.Contains(err.Error(), "Login expired") {
			return fmt.Sprint("a login of the kubeconfig ended, and that is not said: ", err)
		}
		if l.runs != 0 {
			return "a login of the kubeconfig was made"
		}
		l.takes = "one"
		if ticks(time.Hour)(l); l.ask(http.MethodGet, "pods") != nil {
			return "by itself: a login of the kubeconfig that is taken again is not used"
		}
		return ""
	}
	l.takes += "+"
	l.makes = l.takes
	runs := l.runs
	err := l.ask(http.MethodGet, "pods")
	if err != nil {
		return "by itself: a login that worked and ended is not made anew: " + err.Error()
	}
	if l.runs > runs+1 {
		return "by itself: more than one login for one that ended"
	}
	l.takes += "+" // The program goes on answering the old one.
	if err := l.ask(http.MethodGet, "pods"); err == nil || !strings.Contains(err.Error(), "Login expired") {
		return fmt.Sprint("a login ended and no other can be had, and that is not said: ", err)
	}
	return ""
}

// told is the shortest order that is left of one that breaks a law.
func told(events []int, fixed bool) string {
	for i := 0; i < len(events); i++ {
		if fewer := slices.Delete(slices.Clone(events), i, i+1); obeys(fewer, fixed) != "" {
			events, i = fewer, -1
		}
	}
	names := make([]string, len(events))
	for i, event := range events {
		names[i] = lawEvents[event].name
	}
	return strings.Join(names, ", then ")
}

// Each order of lawDepth events is tried, and lawOrders random ones of 30.
var lawDepth, lawOrders = 4, 20_000

// The laws of loginBelief, in every order of a few events and in many of a lot of them.
func TestTheLawsOfTheGate(t *testing.T) {
	t.Run("with a program", func(t *testing.T) { inEveryOrder(t, false) })
	t.Run("with a login in the kubeconfig", func(t *testing.T) { inEveryOrder(t, true) })
}

func inEveryOrder(t *testing.T, fixed bool) {
	t.Helper()
	depth := lawDepth
	events := make([]int, depth)
	tried, broken := 0, 0
	for {
		// Each order ends with a person who starts it, and with requests that must not have a login made for themselves.
		for _, end := range [][]int{{0}, {1, 2, 4, 1, 2, 3, 4, 1, 2}} {
			order := append(append([]int(nil), events...), end...)
			tried++
			if why := obeys(order, fixed); why != "" {
				if broken++; broken < 6 {
					t.Errorf("%s\n   after %s", why, told(order, fixed))
				}
			}
		}
		i := depth - 1
		for ; i >= 0; i-- {
			if events[i]++; events[i] < len(lawEvents) {
				break
			}
			events[i] = 0
		}
		if i < 0 {
			break
		}
	}
	random := rand.New(rand.NewPCG(1, 2))
	for range lawOrders {
		order := make([]int, 30)
		for i := range order {
			order[i] = random.IntN(len(lawEvents))
		}
		tried++
		if why := obeys(order, fixed); why != "" {
			if broken++; broken < 6 {
				t.Errorf("%s\n   after %s", why, told(order, fixed))
			}
		}
	}
	require.Zero(t, broken, "of %d", tried)
}
