package releases

import (
	"cmp"
	"regexp"
	"slices"
	"strings"
	"time"
)

// What the operation did that made the newest record, or that ends it. Helm says little of it: the last run of each hook, a
// status and one sentence. It runs the hooks in a known order and goes on only after each one before has passed. So something is
// told where every way to these runs says the same, and nothing else is.
type operation struct {
	status, description string
	revision            int
	began, deleted      time.Time
	hooks               []hookRun
}

type hookRun struct {
	key     hookKey
	events  []string
	weight  int
	phase   string
	started time.Time
}

// hookKey tells the hooks of a revision apart. Two templates can have one of the same name.
type hookKey struct{ kind, name, path string }

const (
	stoppedBefore = "before"
	stoppedAfter  = "after"

	// What a hook did at a stage. The run that is kept is `last` where it was at this stage, and its phase says how it went.
	stagePassed, stageNotRun, stageLast, stageUnknown = "passed", "notRun", "last", "unknown"

	eventTest = "test"
)

// account is what is proven of an operation.
type account struct {
	// work is install, upgrade, rollback or delete.
	work string
	// finished says that it came to a good end. stoppedAt is the stage of the hooks, before or after the objects, at which it
	// stopped. With neither nobody knows how many objects were written.
	finished  bool
	stoppedAt string
	hooks     []hookAccount
}

type hookAccount struct {
	// ran says that the run is of this operation, or of a test after it. copied is one of an older revision.
	ran, copied bool
	// waited says that Helm stopped waiting. Its phase is Failed then too, and the hook can go on.
	waited bool
	stages map[string]string
}

// allWorks are the operations by the ends of the names of their events.
var allWorks = []string{"install", "upgrade", "rollback", "delete"}

// works are the operations that can have made the record. Helm begins its sentence with the verb, and says `Release` of the
// failure of an install and of a rollback.
func (o *operation) works() []string {
	switch o.status {
	case "pending-install":
		return allWorks[:1]
	case "pending-upgrade":
		return allWorks[1:2]
	case "pending-rollback":
		return allWorks[2:3]
	case "uninstalling", "uninstalled":
		return allWorks[3:]
	}
	verb, rest, _ := strings.Cut(o.description, " ")
	switch {
	case o.revision == 1, verb == "Install", verb == "Initial":
		return allWorks[:1]
	case verb == "Upgrade", verb == "Preparing":
		return allWorks[1:2]
	case verb == "Rollback":
		return allWorks[2:3]
	case verb == "Release" && strings.Contains(rest, "failed:"):
		return []string{"install", "rollback"}
	}
	return allWorks[:3]
}

// failed says that the operation ended without its goal. A later one can give the record another status, but not another sentence.
func (o *operation) failed() bool {
	return o.status == "failed" || helmFailure.MatchString(strings.TrimSpace(o.description)) && (o.status == "superseded" || o.status == "deployed")
}

var (
	waitEnded = regexp.MustCompile(`timed out waiting for the condition|context deadline exceeded|context canceled|stopped in Omniview|the connection was closed in Omniview`)
	sawFail   = regexp.MustCompile(`status: Failed\b|\b(?:job|pod) \S+ failed\b|\bjob is failed\b|\bwarning: Hook \S+ \S+ failed: `)
)

// account answers what is proven. ofOlder says that an older revision has the same run of a hook: a rollback copies them, and a
// clock that was ahead can make them look new.
func (o *operation) account(ofOlder func(hookKey, time.Time) bool) account {
	works, deletes := o.works(), o.status == "uninstalling" || o.status == "uninstalled"
	began := o.began
	if deletes {
		began = o.deleted
	}
	out := account{hooks: make([]hookAccount, len(o.hooks))}
	some := false
	for i, h := range o.hooks {
		it := &out.hooks[i]
		it.stages = make(map[string]string, len(h.events))
		if h.started.IsZero() {
			continue
		}
		it.copied = ofOlder(h.key, h.started) || h.started.Before(o.began)
		it.ran = !it.copied && !began.IsZero() && !h.started.Before(began) && slices.ContainsFunc(h.events, func(event string) bool {
			return event == eventTest && !deletes || slices.ContainsFunc(works, func(work string) bool { return event == "pre-"+work || event == "post-"+work })
		})
		some = some || it.ran && !slices.Contains(h.events, eventTest)
		it.waited = it.ran && h.phase == "Failed" && o.failed() && !slices.Contains(h.events, eventTest) && waitEnded.MatchString(o.description) && !sawFail.MatchString(o.description)
	}
	out.finished = !o.failed() && (o.status == "deployed" || o.status == "superseded" || o.status == "uninstalled")

	var read []reading
	if some && len(o.hooks) <= maxHooks {
		for _, work := range works {
			read = append(read, o.readings(work, out)...)
		}
	}
	if len(read) != 0 {
		if same(read, func(r reading) string { return r.work }) {
			out.work = read[0].work
		}
		if same(read, func(r reading) string { return r.stopped }) {
			out.stoppedAt = read[0].stopped
		}
	} else if len(works) == 1 {
		out.work = works[0]
	}
	for i, h := range o.hooks {
		for _, event := range h.events {
			out.hooks[i].stages[event] = o.stageOf(i, event, out.hooks[i], works, read, some)
		}
	}
	return out
}

// reading is one way in which the runs that are kept can have come to be.
type reading struct {
	work, stopped string
	before, after string
	// order has the places of the runs before the objects, at the last place of each hook, and split where those after the objects begin.
	order, at map[int]int
	split     int
	length    int
}

func (o *operation) readings(work string, told account) []reading {
	before, after := o.hooksAt("pre-"+work), o.hooksAt("post-"+work)
	var out []reading
	add := func(order []int, stopped string) {
		if o.ranAs(order, told) {
			out = append(out, reading{work: work, stopped: stopped, before: "pre-" + work, after: "post-" + work, at: lastOf(order), order: firstOf(order[:min(len(order), len(before))]), split: len(before), length: len(order)})
		}
	}
	all := slices.Concat(before, after)
	if told.finished {
		add(all, "")
		return out
	}
	for n := range before {
		last, stopped := &o.hooks[before[n]], ""
		// Of the last hook a client that is gone, or still at work, had nothing to write any more.
		if n+1 < len(before) || last.phase == "Failed" {
			stopped = stoppedBefore
		}
		add(before[:n+1], stopped)
	}
	for n := range after {
		add(all[:len(before)+n+1], stoppedAfter)
	}
	return out
}

func firstOf(order []int) map[int]int {
	out := make(map[int]int, len(order))
	for at, i := range order {
		if _, ok := out[i]; !ok {
			out[i] = at
		}
	}
	return out
}

func lastOf(order []int) map[int]int {
	out := make(map[int]int, len(order))
	for at, i := range order {
		out[i] = at
	}
	return out
}

// stageAt answers what a hook did at a stage of the operation, in this reading.
func (r *reading) stageAt(i int, event string) string {
	at, ran := r.order[i]
	if event == r.after {
		at, ran = r.at[i]
		ran = ran && at >= r.split
	}
	switch {
	case !ran:
		return stageNotRun
	case at == r.length-1:
		return stageLast
	}
	return stagePassed
}

func (o *operation) stageOf(i int, event string, it hookAccount, works []string, read []reading, some bool) string {
	h := &o.hooks[i]
	isOwn := slices.ContainsFunc(works, func(work string) bool { return event == "pre-"+work || event == "post-"+work })
	switch {
	case h.started.IsZero() || it.copied:
		return stageNotRun
	case !it.ran: // It is a run of the operation that made the revision, and another one deletes it now.
		return o.madeAt(h, event)
	case event == eventTest && len(h.events) == 1:
		return stageLast
	case event != eventTest && !isOwn:
		return stageNotRun
	case slices.Contains(h.events, eventTest):
		return stageUnknown // The run is of the operation, or of a test after it.
	case !some || len(read) == 0:
		return stageUnknown
	}
	word := func(r reading) string {
		if said := r.stageOf(i, event); said != stageLast || h.phase != "Succeeded" {
			return said
		}
		return stagePassed
	}
	if !same(read, word) {
		return stageUnknown
	}
	return word(read[0])
}

// stageOf is stageAt for an event that can be of another operation than that of the reading.
func (r *reading) stageOf(i int, event string) string {
	if event != r.before && event != r.after {
		return stageNotRun
	}
	return r.stageAt(i, event)
}

// madeAt is the stage of a run that an uninstall found. Only an install makes a first revision.
func (o *operation) madeAt(h *hookRun, event string) string {
	if event == "pre-delete" || event == "post-delete" {
		return stageNotRun
	}
	events := slices.DeleteFunc(slices.Clone(h.events), func(other string) bool {
		return other == "pre-delete" || other == "post-delete" || o.revision == 1 && other != "pre-install" && other != "post-install" && other != eventTest
	})
	switch {
	case !slices.Contains(events, event):
		return stageNotRun
	case len(events) == 1:
		return stageLast
	}
	return stageUnknown
}

func same[T any](all []T, of func(T) string) bool {
	return !slices.ContainsFunc(all, func(one T) bool { return of(one) != of(all[0]) })
}

// hooksAt are the places of the hooks of an event in the order in which Helm runs them. One that is a test too can have run later.
func (o *operation) hooksAt(event string) []int {
	var out []int
	for i := range o.hooks {
		if slices.Contains(o.hooks[i].events, event) && !slices.Contains(o.hooks[i].events, eventTest) {
			out = append(out, i)
		}
	}
	slices.SortStableFunc(out, func(a, b int) int {
		return cmp.Or(cmp.Compare(o.hooks[a].weight, o.hooks[b].weight), cmp.Compare(o.hooks[a].key.name, o.hooks[b].key.name))
	})
	return out
}

// ranAs says whether the runs that are kept are what is left of these, one after another.
func (o *operation) ranAs(order []int, told account) bool {
	last := lastOf(order)
	for i := range o.hooks {
		if _, is := last[i]; told.hooks[i].ran != is && !slices.Contains(o.hooks[i].events, eventTest) {
			return false
		}
	}
	var past time.Time
	for at, i := range order {
		if last[i] != at {
			continue // It ran again.
		}
		run := &o.hooks[i]
		if run.started.Before(past) || (at < len(order)-1 || told.finished) && run.phase != "Succeeded" {
			return false
		}
		past = run.started
	}
	return true
}
