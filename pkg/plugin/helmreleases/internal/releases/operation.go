package releases

import (
	"cmp"
	"maps"
	"regexp"
	"slices"
	"strconv"
	"time"
)

// What the operation did that made a record, or that ends it. Helm says little of it: the last run of each hook, a status and one
// sentence. It runs the hooks in a known order and goes on only after each one before has passed. So something is told where
// every way to these runs says the same, and nothing else is.
type operation struct {
	name, status, description string
	revision                  int
	// target is the revision that a rollback went to, where the client stores it.
	target                int
	first, began, deleted time.Time
	hooks                 []hookRun
	// overtaken says that a rollback after it failed, or that nobody knows what came after it. replaced says that an install came
	// after it, over what was uninstalled. denied says that the record contradicts its sentence of a rollback. See among.
	// alone says that Helm had no revision deployed when it began. settled says that it was the one deployed when a rollback after it was refused.
	overtaken, replaced, denied, alone, settled bool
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
	// unsure is a run that can be a copy too, of a revision that is not stored any more.
	unsure bool
	// waited says that Helm stopped waiting. Its phase is Failed then too, and the hook can go on.
	waited bool
	stages map[string]string
}

// allWorks are the operations by the ends of the names of their events.
var allWorks = []string{"install", "upgrade", "rollback", "delete"}

// The sentences of Helm 3 and 4, whole. Both let a person write another one in place of the last word on an install, an upgrade
// and an uninstall, and Helm 4 also on a rollback, whose target it stores.
const (
	saidInstalling = "Initial install underway"
	saidInstalled  = "Install complete"
	saidUpgrading  = "Preparing upgrade"
	saidUpgraded   = "Upgrade complete"
	saidDeleting   = "Deletion in progress (or silently failed)"
	saidReplaced   = "superseded by new release" // An install over a release that was uninstalled.
)

var (
	saidRollback = regexp.MustCompile(`^Rollback to ([0-9]{1,9})$`)
	// saidStage is what both clients put before the reason when a hook stopped an install or an upgrade.
	saidStage = regexp.MustCompile(`^(?:(pre|post)-upgrade hooks failed: |failed (pre|post)-install: )`)
)

// failure answers the verb and the reason of the sentence of a failure.
func (o *operation) failure() (verb, why string) {
	if said := helmFailure.FindStringSubmatch(o.description); said != nil && said[2] == o.name {
		return said[1], said[3]
	}
	return "", ""
}

// works are the operations that can have made the record. A person can write a sentence of Helm too, so none is believed that
// the rest of the record contradicts.
func (o *operation) works() []string {
	const install, upgrade, rollback, remove = 0, 1, 2, 3
	only := func(work int) []string { return allWorks[work : work+1] }
	verb, _ := o.failure()
	timed := !o.first.IsZero() && !o.began.IsZero()
	switch {
	case o.status == "uninstalling", o.status == "uninstalled", o.status == "failed" && verb == "Uninstall":
		return only(remove)
	case o.status == "pending-install", o.begins(), !timed && (o.description == saidInstalled || o.description == saidInstalling):
		return only(install)
	case o.status == "pending-rollback", o.target != 0, o.failed() && verb == "Rollback", o.saysRollback():
		return only(rollback)
	case o.status == "pending-upgrade", verb == "Upgrade", o.description == saidUpgraded, o.description == saidUpgrading:
		return only(upgrade)
	case !timed:
		return allWorks[:3]
	case o.failed() && verb == "Release":
		return only(rollback)
	}
	return only(upgrade) // Helm names every rollback, by its sentence or by its target.
}

func (o *operation) saysRollback() bool { return !o.denied && saidRollback.MatchString(o.description) }

// failed says that the operation ended without its goal. Helm calls one of them superseded where a rollback after it was refused, and
// where the next upgrade had none that was deployed to begin from. A refused rollback itself leaves none. It keeps its sentence then.
// Anywhere else such a sentence is of a person.
func (o *operation) failed() bool {
	verb, _ := o.failure()
	return o.status == "failed" || verb != "" && o.status == "superseded" && (o.overtaken || o.alone || verb == "Rollback")
}

// begins says that it is the first of the life of a release, which only an install is.
func (o *operation) begins() bool {
	return o.revision == 1 || !o.first.IsZero() && o.first.Equal(o.began)
}

// finished says that the operation came to a good end.
func (o *operation) finished() bool {
	switch o.status {
	case "deployed", "uninstalled":
		return true
	case "superseded":
		return !o.failed() && (!o.overtaken || o.description != saidInstalling && o.description != saidUpgrading)
	}
	return false
}

// doubted says that nobody knows whether it finished: a rollback has its sentence from its beginning on.
func (o *operation) doubted() bool {
	return o.status == "superseded" && o.overtaken && !o.settled && !o.failed() && slices.Contains(o.works(), "rollback")
}

// among gives what the revisions beside it say of the operation. The rows are the newest first, and whole says that all of the
// older ones were read.
func (o operation) among(rows []Revision, i int, whole, alone bool, runs map[run]bool) *operation {
	o.overtaken, o.alone = true, alone
	if i > 0 && rows[i-1].Revision == o.revision+1 {
		if next := rows[i-1].contents.did; next != nil {
			verb, _ := next.failure()
			o.settled = !alone && next.status == "superseded" && verb == "Rollback"
			o.overtaken = o.settled || verb == "Rollback" || next.status == "failed" && slices.Contains(next.works(), "rollback")
			o.replaced = o.description == saidReplaced && next.works()[0] == "install"
		}
	}
	if o.disproved(rows, i, whole, runs) {
		o.description = "" // It is of a person, and says nothing.
	}
	to := saidRollback.FindStringSubmatch(o.description)
	if to == nil || o.target != 0 {
		return &o
	}
	at := slices.IndexFunc(rows[i+1:], func(row Revision) bool { return strconv.Itoa(row.Revision) == to[1] && row.contents.did != nil })
	if at < 0 {
		o.denied = whole
		return &o
	}
	// A rollback stores the objects of its target again, and has no run but copies and those of its own hooks.
	target := &rows[i+1+at].contents
	o.denied = !maps.Equal(rows[i].contents.objects, target.objects) || slices.ContainsFunc(o.hooks, func(h hookRun) bool {
		return !h.started.IsZero() && !h.started.Before(o.began) && !runs[runOf(&h)] && !slices.ContainsFunc(h.events, func(event string) bool {
			return event == "pre-rollback" || event == "post-rollback" || event == eventTest
		})
	})
	return &o
}

// mayBeLate is a reason that can end an operation at any time, also after its last hook.
var mayBeLate = regexp.MustCompile(`context (?:canceled|deadline exceeded)|in Omniview|hook failed`)

// disproved says that the rest of the record contradicts its sentence of a failure.
func (o *operation) disproved(rows []Revision, i int, whole bool, runs map[run]bool) bool {
	verb, why := o.failure()
	switch {
	case verb == "" || o.status == "failed":
		return false
	case o.status == "deployed" || o.status == "uninstalled", o.begins() != (verb == "Release") && (o.begins() || verb == "Release" && !o.alone && !o.overtaken):
		return true
	}
	work := map[string]string{"Upgrade": "upgrade", "Rollback": "rollback", "Release": "rollback", "Uninstall": "delete"}[verb]
	if o.begins() {
		work = "install"
	}
	if work == "rollback" {
		if !whole { // What it copied can be gone.
			return false
		}
		// It stores the objects of an older revision again.
		if objects := rows[i].contents.objects; !slices.ContainsFunc(rows[i+1:], func(row Revision) bool { return maps.Equal(row.contents.objects, objects) }) {
			return true
		}
	}
	return slices.ContainsFunc(o.hooks, func(h hookRun) bool {
		if h.started.IsZero() || h.started.Before(o.began) || runs[runOf(&h)] || slices.Contains(h.events, eventTest) {
			return false
		}
		before, after := slices.Contains(h.events, "pre-"+work), slices.Contains(h.events, "post-"+work)
		// The hooks after the objects run only once nothing failed before them, and Helm names their stage where one of them fails.
		return !before && (!after || h.phase == "Succeeded" && o.stoppedIn() == "" && !mayBeLate.MatchString(why))
	})
}

// stoppedIn is the stage of the hooks that the sentence of Helm names.
func (o *operation) stoppedIn() string {
	_, why := o.failure()
	switch said := saidStage.FindStringSubmatch(why); {
	case said == nil:
		return ""
	case said[1]+said[2] == "pre":
		return stoppedBefore
	}
	return stoppedAfter
}

// refused says that the server refused one of its objects. Helm deletes what a chart dropped only after all of them.
func (o *operation) refused() bool {
	_, why := o.failure()
	return why != "" && o.failed() && o.stoppedIn() == "" && !waitEnded.MatchString(why) && !sawFail.MatchString(why)
}

// goesTo is the revision that a rollback went to, or 0 where the record does not say.
func (o *operation) goesTo() int {
	if said := saidRollback.FindStringSubmatch(o.description); said != nil && o.target == 0 && !o.denied {
		to, _ := strconv.Atoi(said[1])
		return to
	}
	return o.target
}

var (
	waitEnded = regexp.MustCompile(`timed out waiting for the condition|context deadline exceeded|context canceled|stopped in Omniview|the connection was closed in Omniview`)
	sawFail   = regexp.MustCompile(`status: Failed\b|\b(?:job|pod) \S+ failed\b|\bjob is failed\b|\bwarning: Hook \S+ \S+ failed: `)
)

// run is one run of a hook. Two records that have the same one have a copy of it.
type run struct {
	hookKey
	at int64
}

func runOf(h *hookRun) run { return run{h.key, h.started.UnixNano()} }

// before is what the older revisions say of an operation.
type before struct {
	// runs are those of the older revisions: a rollback copies them, and a clock that was ahead can make them look new.
	runs map[run]bool
	// lost says that the revision which a rollback copied can be one that is not stored any more.
	lost bool
}

func (o *operation) account(past before) account {
	works := o.works()
	deletes, rollsBack := works[0] == "delete", slices.Contains(works, "rollback")
	began := o.began
	if deletes {
		began = o.deleted
	}
	out := account{hooks: make([]hookAccount, len(o.hooks)), finished: o.finished() && !o.doubted()}
	some := false
	for i, h := range o.hooks {
		it := &out.hooks[i]
		it.stages = make(map[string]string, len(h.events))
		if h.started.IsZero() {
			continue
		}
		tests := slices.Contains(h.events, eventTest)
		isOwn := tests && !deletes || slices.ContainsFunc(h.events, func(event string) bool {
			return slices.ContainsFunc(works, func(work string) bool { return event == "pre-"+work || event == "post-"+work })
		})
		it.copied = past.runs[runOf(&h)] || h.started.Before(o.began) || rollsBack && !isOwn
		// Helm copies no run that has not ended.
		it.unsure = !it.copied && rollsBack && past.lost && h.phase != "Running"
		it.ran = !it.copied && !it.unsure && !began.IsZero() && !h.started.Before(began) && isOwn
		some = some || it.ran && !tests
		it.waited = it.ran && h.phase == "Failed" && o.failed() && !tests && waitEnded.MatchString(o.description) && !sawFail.MatchString(o.description)
		if rollsBack && it.ran && !tests && h.phase != "Succeeded" {
			out.finished = false
		}
	}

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
	if stage := o.stoppedIn(); stage != "" {
		out.stoppedAt = stage
	}
	if o.doubted() {
		out.stoppedAt = ""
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
	stage := o.stoppedIn()
	for n := range before {
		last, stopped := &o.hooks[before[n]], ""
		// Of the last hook a client that is gone, or still at work, had nothing to write any more.
		if n+1 < len(before) || last.phase == "Failed" || stage == stoppedBefore {
			stopped = stoppedBefore
		}
		if stage != stoppedAfter {
			add(before[:n+1], stopped)
		}
	}
	for n := range after {
		if stage != stoppedBefore {
			add(all[:len(before)+n+1], stoppedAfter)
		}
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
	case it.unsure:
		return stageUnknown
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
