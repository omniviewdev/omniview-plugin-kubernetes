package operate

import (
	"context"
	"slices"
	"sync"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/way"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
)

const (
	// A run tells of its Pods no more often than this.
	rolloutEvery = 500 * time.Millisecond
	// lastLook is how long the end of a run waits for the last state of its Pods.
	lastLook = time.Second
	// maxRolled bounds what one run follows.
	maxRolled = 100
)

// rolls follows the Pods of what a run waits for and of its hooks, for the page. It reads through the watches that the
// connection shares, and nothing of it decides anything: the run goes on whatever it finds, and also without it.
type rolls struct {
	run  *Run
	from cluster.Connection
	ctx  context.Context
	read func(context.Context, manifests.Fallen) ([]logLine, error)
	asks chan sighting

	mu   sync.Mutex
	of   []manifests.Rolling
	over bool
	// causes are those whose log was asked for, reads those questions, and waited how long hooks were held up for them.
	causes map[string]*caught
	reads  []chan struct{}
	waited time.Duration
	// more is told of another object to follow, and of news, and last that the end came. ended is closed when nothing is read any more.
	more, last, ended chan struct{}
	leave             context.CancelFunc
}

func newRolls(ctx context.Context, r *Run, from cluster.Connection, access way.Looking) *rolls {
	out := &rolls{run: r, from: from, read: logsThrough(access), asks: make(chan sighting), causes: make(map[string]*caught), more: make(chan struct{}, 1), last: make(chan struct{})}
	out.ctx, out.leave = context.WithCancel(ctx)
	return out
}

func (f *rolls) poke() {
	select {
	case f.more <- struct{}{}:
	default:
	}
}

// add follows more objects, from now until the end.
func (f *rolls) add(of ...manifests.Rolling) {
	f.mu.Lock()
	defer f.mu.Unlock()
	of = slices.DeleteFunc(of, func(o manifests.Rolling) bool { return !o.RunsPods() || slices.Contains(f.of, o) })
	of = of[:min(len(of), maxRolled-len(f.of))]
	if f.over || len(of) == 0 {
		return
	}
	f.of = append(f.of, of...)
	if f.ended == nil {
		f.ended = make(chan struct{})
		go f.follow()
	}
	f.poke()
}

func (f *rolls) follow() {
	defer close(f.ended)
	defer func() { _ = recover() }() // The change itself is somewhere else, and has to end well.
	rollout := manifests.OpenRollout(f.ctx, f.from, f.run.started, func(tries int) time.Duration { return min(time.Second<<min(tries, 5), 30*time.Second) }, f.poke)
	defer rollout.Close()
	var told map[string]any
	var asked *sighting
	for last := false; ; {
		if !last {
			select {
			case <-f.more:
			case it := <-f.asks:
				asked = &it
			case <-f.last:
				last = true
			}
		}
		f.mu.Lock()
		of := slices.Clone(f.of)
		f.mu.Unlock()
		state, err := rollout.Read(f.ctx, of)
		if err != nil {
			return
		}
		fallen := rollout.Fallen()
		f.catch(fallen, last)
		if asked != nil && slices.ContainsFunc(fallen, func(p manifests.Fallen) bool { return p.Of == asked.of && p.Failed }) {
			close(asked.done)
			asked = nil
		}
		if len(state["items"].([]any)) == 0 && state["state"] == "known" {
			state = nil // Nothing has Pods yet.
		}
		if state != nil && !manifests.SameRollout(state, told) {
			told = state
			shown := make(map[string]any, len(state)+1)
			for name, value := range state {
				shown[name] = value
			}
			shown["at"] = stamp(time.Now())
			f.run.change(func() { f.run.rollout = shown })
		}
		if last {
			return
		}
		if asked != nil && asked.ends.Err() == nil {
			continue // Somebody waits for the next news.
		}
		asked = nil
		select {
		case <-time.After(rolloutEvery):
		case it := <-f.asks:
			asked = &it // News that came since the last look has poked already.
		case <-f.last:
			last = true
		}
	}
}

// end takes the last state and the last logs, and closes the watches. It is called more than once.
func (f *rolls) end() {
	limit, cancel := context.WithTimeout(f.ctx, logFor)
	defer cancel()
	f.mu.Lock()
	ended, first := f.ended, !f.over
	f.over = true
	f.mu.Unlock()
	if first {
		close(f.last)
	}
	if ended != nil {
		select {
		case <-ended:
		case <-time.After(lastLook): // A cluster that does not answer holds nobody up.
		}
	}
	f.awaitLogs(limit.Done())
	f.leave()
}

// rolling is what the run waits for: the objects that it applied, and no other ones of these names.
func (p *plan) rolling() (out []manifests.Rolling) {
	for _, o := range p.objects {
		if !slices.Contains([]string{remove, keep, notOurs, gone, existing}, o.action) {
			out = append(out, manifests.Rolling{Object: o.Object, ID: o.id, UID: o.who.uid})
		}
	}
	return out
}

// follows adds the object that a hook just made.
func (x *execution) follows(step string, uid string) {
	for _, h := range x.plan.hooks {
		if h.step() == step && uid != "" {
			x.rolls.add(manifests.Rolling{Object: h.Object, ID: h.id, Hook: h.event.String(), UID: uid})
		}
	}
}
