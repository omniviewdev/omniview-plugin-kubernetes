package operate

import (
	"cmp"
	"context"
	"crypto/rand"
	"errors"
	"maps"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"helm.sh/helm/v4/pkg/release/common"
	release "helm.sh/helm/v4/pkg/release/v1"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/way"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/limit"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/writeoutcome"
)

const (
	RollbackAction = "helm.release.rollback"
	UpgradeAction  = "helm.release.upgrade"
	InstallAction  = "helm.release.install"
	RecoverAction  = "helm.release.recover"

	UninstallAction = "helm.release.uninstall"

	// Runs that ended and can still be read, for one connection.
	maxRuns = 64

	// The most characters that Helm takes as a note.
	maxNote = 256

	// The limits that a person can give to each wait.
	shortestWait, longestWait = time.Minute, time.Hour

	// Changes of this process at once, over all connections. Each holds requests and memory of its own.
	maxTogether = 8
)

// operation is what tells one kind of change from another. Everything else of a run is the same.
type operation struct {
	name, a, title, action string
	pre, post              release.HookEvent
	pending                common.Status
}

var (
	rollbacks  = &operation{"rollback", "a rollback", "Rollback", RollbackAction, release.HookPreRollback, release.HookPostRollback, common.StatusPendingRollback}
	upgrades   = &operation{"upgrade", "an upgrade", "Upgrade", UpgradeAction, release.HookPreUpgrade, release.HookPostUpgrade, common.StatusPendingUpgrade}
	installs   = &operation{"install", "an install", "Release", InstallAction, release.HookPreInstall, release.HookPostInstall, common.StatusPendingInstall}
	uninstalls = &operation{"uninstall", "an uninstall", "Uninstall", UninstallAction, release.HookPreDelete, release.HookPostDelete, common.StatusUninstalling}
	recoveries = &operation{name: "recover", action: RecoverAction}
)

// together counts the changes of this process.
var together atomic.Int32

// Operations are the plans and runs of one connection. They live in memory alone, and outlive a reconnect.
type Operations struct {
	secret []byte
	// clock is the one on the wall. It goes on while the computer sleeps.
	clock limit.Clock

	mu       sync.Mutex
	plans    []*plan
	touches  []*touching
	runs     []*Run // the newest last, one for each release
	busy     map[Key]bool
	watching map[*watcher]bool

	occupied occupied
}

func New() *Operations {
	secret := make([]byte, 32)
	_, _ = rand.Read(secret) // It never fails: see its documentation.
	return &Operations{secret: secret, busy: make(map[Key]bool), watching: make(map[*watcher]bool)}
}

func (o *Operations) remember(p *plan) {
	// A plan of an upgrade holds the values that a person typed. They go when it cannot be used any more.
	time.AfterFunc(p.expires.Left(), func() {
		o.mu.Lock()
		defer o.mu.Unlock()
		o.plans = slices.DeleteFunc(o.plans, func(other *plan) bool { return other == p })
	})
	o.mu.Lock()
	defer o.mu.Unlock()
	held := o.plans[:0]
	for _, other := range o.plans {
		if !other.expires.Over() {
			held = append(held, other)
		}
	}
	size := p.size
	for _, other := range held {
		size += other.size
	}
	for len(held) == maxPlans || len(held) != 0 && size > maxHeld {
		size -= held[0].size
		held = append(held[:0], held[1:]...)
	}
	clear(o.plans[len(held):])
	o.plans = append(held, p)
}

func (o *Operations) running(key Key) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.busy[key]
}

// approve takes the plan that an input names, once, and holds its release for one change. An input that says
// anything else than the plan is refused, because a person was asked about the input. Only a note and the limit of the
// waits come with the start: they change nothing that a plan says.
func (o *Operations) approve(key Key, input map[string]any, op *operation) (*plan, error) {
	id, _ := input["plan"].(string)
	note := ""
	if given, ok := input["note"]; ok && op != uninstalls && op != recoveries {
		text, _ := given.(string)
		if note = strings.TrimSpace(text); utf8.RuneCountInString(note) > maxNote || strings.ContainsAny(note, "\n\t") || manifests.Plain(note) != note {
			return nil, invalid("note", "The note has to be one line of at most 256 characters. Nothing was changed.")
		}
		input = maps.Clone(input)
		delete(input, "note")
	}
	limit := time.Duration(0)
	if given, ok := input["timeoutSeconds"]; ok && op != recoveries {
		seconds, _ := given.(int64)
		if limit = time.Duration(seconds) * time.Second; limit < shortestWait || limit > longestWait {
			return nil, invalid("timeoutSeconds", "The time limit has to be 60 to 3600 seconds. Nothing was changed.")
		}
		input = maps.Clone(input)
		delete(input, "timeoutSeconds")
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	var found *plan
	at := 0
	for i, p := range o.plans {
		if p.id == id {
			found, at = p, i
		}
	}
	switch {
	case found == nil || found.expires.Over():
		return nil, refusal("CONFLICT", "plan", "This plan was used, is older than 15 minutes, or Omniview was restarted. Plan again. Nothing was changed.")
	case found.key != key || found.op != op || !reflect.DeepEqual(found.input, input):
		return nil, invalid("plan", "This is not what the plan says. Nothing was changed.")
	case o.busy[key]:
		return nil, refusal("CONFLICT", "plan", "Omniview changes this release already. Nothing was changed.")
	}
	if op != recoveries && together.Add(1) > maxTogether {
		together.Add(-1)
		return nil, refusal("CONFLICT", "busy", "Omniview changes "+strconv.Itoa(maxTogether)+" releases already. Wait until one ends. Nothing was changed, and this plan can still be used.")
	}
	o.plans = slices.Delete(o.plans, at, at+1)
	o.busy[key] = true
	found.options.Note, found.options.Timeout = note, cmp.Or(limit, found.limit)
	return found, nil
}

// giveBack undoes approve for a plan that nothing began of.
func (o *Operations) giveBack(p *plan) {
	together.Add(-1)
	o.release(p.key)
	o.mu.Lock()
	defer o.mu.Unlock()
	if !p.expires.Over() {
		o.plans = append(o.plans, p)
	}
}

func (o *Operations) release(key Key) {
	o.mu.Lock()
	delete(o.busy, key)
	o.mu.Unlock()
}

// tellEvery is the shortest time between two looks at the runs while none of them ends. Each look reads the whole run.
const tellEvery = 250 * time.Millisecond

// watcher is somebody who follows the runs.
type watcher struct {
	changed chan struct{}
	at      time.Time
	// later tells what changed too soon after the last time.
	later *time.Timer
}

// Watch answers a channel that is told of the changes of the runs: of an end at once, and else at most each tellEvery.
func (o *Operations) Watch() (changed <-chan struct{}, leave func()) {
	w := &watcher{changed: make(chan struct{}, 1)}
	o.mu.Lock()
	defer o.mu.Unlock()
	o.watching[w] = true
	return w.changed, func() {
		o.mu.Lock()
		defer o.mu.Unlock()
		delete(o.watching, w)
		if w.later != nil {
			w.later.Stop()
			w.later = nil
		}
	}
}

// tell says that a run changed. The end of one does not wait.
func (o *Operations) tell(ended bool) {
	o.mu.Lock()
	defer o.mu.Unlock()
	for w := range o.watching {
		rest := tellEvery - time.Since(w.at)
		switch {
		case ended || rest <= 0:
			w.now()
		case w.later == nil:
			var timer *time.Timer
			timer = time.AfterFunc(rest, func() {
				o.mu.Lock()
				defer o.mu.Unlock()
				if w.later == timer { // Else something was told meanwhile.
					w.now()
				}
			})
			w.later = timer
		}
	}
}

// now has the watcher look again. It is called with the lock of the runs.
func (w *watcher) now() {
	if w.later != nil {
		w.later.Stop()
		w.later = nil
	}
	w.at = time.Now()
	select {
	case w.changed <- struct{}{}:
	default:
	}
}

// Run answers the last run of a release, or nil.
func (o *Operations) Run(key Key) *Run {
	o.mu.Lock()
	defer o.mu.Unlock()
	for _, r := range o.runs {
		if r.Key == key {
			return r
		}
	}
	return nil
}

func (o *Operations) Runs() []*Run {
	o.mu.Lock()
	defer o.mu.Unlock()
	return append([]*Run(nil), o.runs...)
}

func (o *Operations) add(r *Run) {
	o.mu.Lock()
	held := o.runs[:0]
	for _, other := range o.runs {
		if other.Key != r.Key {
			held = append(held, other)
		}
	}
	for len(held) >= maxRuns {
		at := 0
		for at < len(held) && o.busy[held[at].Key] {
			at++
		}
		if at == len(held) {
			break
		}
		held = append(held[:at], held[at+1:]...)
	}
	clear(o.runs[len(held):])
	o.runs = append(held, r)
	o.mu.Unlock()
	o.tell(false)
}

// start does a plan that approve took. The run goes on for as long as the connection is open. A caller that goes away
// changes nothing.
func (o *Operations) start(ctx context.Context, from host.Connection, p *plan) *Run {
	r := newRun(o, p)
	r.sees, r.keep, r.charts = from, from.KeepSource, from
	o.add(r)
	// It goes on when its action returns early, so until its end nobody can say that nothing was sent.
	over, _ := writeoutcome.Sending(ctx)
	go func() {
		defer close(r.done)
		defer over()
		defer func() { p.next = nil }() // It holds values. What a page reads of a run never comes from it.
		defer o.release(p.key)
		defer together.Add(-1)
		// Closing the connection ends leased, and waits until this returns. So the run has its result stored.
		err := way.Change(context.WithoutCancel(ctx), from, func(leased context.Context, access way.Changing) error {
			defer r.recovers()
			r.work(leased, access)
			return nil
		})
		if err != nil && !r.ended() {
			said := "The connection is not available."
			// A connection that hands out no clients for a change says why, such as that its file leads to another cluster now.
			if why := new(sdk.ResourceOperationError); errors.As(err, &why) && why.Code == "CONFLICT" {
				said = why.Message
			}
			r.finish(refused, "clusterLost", said)
		}
	}()
	return r
}

// recovers ends a run that panicked, so that the plugin and the other runs go on.
func (r *Run) recovers() {
	if recover() == nil {
		return
	}
	r.stop(errors.New("a failure of Omniview")) // So that nothing of it writes any more. No person asked for it.
	r.change(func() { r.why, r.asked = nil, time.Time{} })
	working.Delete(r.record)
	text := "Omniview failed while it worked on this."
	r.finish(failed, "internal", text)
}

// Stop has a run start nothing more. It does not wait for the end: that would keep the place of a stop of another run.
func (o *Operations) Stop(key Key, id string) (map[string]any, error) {
	r := o.Run(key)
	if r == nil || r.id != id || !r.stop(errByPerson) {
		return nil, refusal("CONFLICT", "run", "This run ended already, or it writes its result now.")
	}
	return map[string]any{"state": r.state()}, nil
}

var (
	errByPerson = errors.New("stopped in Omniview")
	// errBySleep ends a run whose time passed while the computer slept. Hours later the cluster is not what it was, so
	// nothing is changed by itself any more, and no rollback starts.
	errBySleep   = errors.New("timed out while the computer slept")
	errByClosing = errors.New("the connection was closed in Omniview")
	errByOther   = errors.New("another client changed the record")
)
