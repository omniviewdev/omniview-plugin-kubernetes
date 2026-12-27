package operate

import (
	"cmp"
	"context"
	"crypto/rand"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"helm.sh/helm/v4/pkg/release/common"
	"k8s.io/apimachinery/pkg/types"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/way"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/limit"
)

// States of a run.
const (
	checking  = "checking"
	running   = "running"
	stopping  = "stopping"
	succeeded = "succeeded"
	failed    = "failed"
	stopped   = "stopped"
	refused   = "refused"
)

// Phases of a run, in their order.
const (
	atCheck  = "check"
	atRecord = "record"
	before   = "before"
	apply    = "apply"
	atWait   = "wait"
	after    = "after"
	atResult = "result"
	// rollingBack is after the last phase of an upgrade that failed.
	rollingBack = "rollback"
)

// States of a step.
const (
	queued     = "queued"
	active     = "active"
	passed     = "passed"
	skipped    = "skipped"
	notApplied = "notApplied"
	notRun     = "notRun"
	timedOut   = "timedOut"
)

type step struct {
	id, phase, kind, object, name, planned string
	state, result, text                    string
	started, ended                         time.Time
}

func (s step) answer() map[string]any {
	return map[string]any{
		"id": s.id, "phase": s.phase, "kind": s.kind, "object": s.object, "name": s.name, "planned": s.planned,
		"state": s.state, "result": s.result, "text": s.text, "started": stamp(s.started), "ended": stamp(s.ended),
	}
}

type waiting struct {
	what    string
	objects []string
	limit   limit.Limit
}

type outcome struct {
	code, text string
	notReady   []string
	// reason is why there was no rollback.
	reason string
	// rolledBack says why there was no rollback after a failure, when there was none.
	rolledBack string
	// uninstalled is how the uninstall after the failure of an install went.
	uninstalled string
}

// Run is one change as it went, step by step. Everything in it was seen by the storage driver, the cluster client
// or the transport that Helm works through.
type Run struct {
	Key  Key
	id   string
	plan *plan
	from *Operations
	done chan struct{}

	mu             sync.Mutex
	condition      string
	phase          string
	steps          []step
	waits          *waiting
	started, over_ time.Time
	// looked is when somebody saw the run go on last, on the wall. slept says that it overslept.
	looked  time.Time
	slept   bool
	outcome *outcome
	// Why it stops, when that was asked, and what ends its waits.
	why     error
	asked   time.Time
	closing []func(error)
	// What was stored of the new revision and of the one before it.
	status, former string
	settled        bool
	// record is the uid of the new record, and marker the time in it, which no other record has. Its number says
	// nothing: another client gives the same one.
	record types.UID
	marker time.Time
	// gone says that the new record was stored and is not there any more.
	gone bool
	// hooksOut are the hooks that were started and whose end nobody saw.
	hooksOut []string
	// left is what an install made, or an uninstall has to delete, and what is still there.
	left []made_
	// unread are those that could not be looked for at the end.
	unread []string
	// undo is the rollback that followed a failure. It never locks this run, so this one may ask it while it is locked.
	undo *Run
	// sees is the shared watches of the connection. rolls follows the Pods with them, and rollout is what it saw last.
	sees cluster.Connection
	keep func(name, address, chart, version string) (string, error) // host.Charts.KeepSource
	// charts knows where charts come from. home is the source of the one that this run stores.
	charts  host.Charts
	home    host.Home
	rolls   *rolls
	rollout map[string]any
	// logs are the last lines of what failed. Only Logs tells them. forgets says that no more are kept.
	logs    []lastWords
	forgets bool
}

// last is the part of the run that wrote the newest record.
func (r *Run) last() *Run {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.undo != nil {
		return r.undo
	}
	return r
}

func newRun(o *Operations, p *plan) *Run {
	r := &Run{Key: p.key, id: rand.Text(), plan: p, from: o, done: make(chan struct{}), condition: checking, phase: atCheck, started: time.Now(), looked: o.clock.Now(), former: p.deployed.status}
	add := func(s step) { s.state = queued; r.steps = append(r.steps, s) }
	add(step{id: atCheck, phase: atCheck, kind: "check"})
	if p.newNamespace {
		add(step{id: atNamespace, phase: atNamespace, kind: "namespace", object: "/Namespace//" + p.key.Namespace, name: "Namespace/" + p.key.Namespace, planned: create})
	}
	add(step{id: atRecord, phase: atRecord, kind: "record"})
	for _, c := range p.newDefinitions() {
		add(step{id: definitionStep(c.name), phase: atDefinitions, kind: "definition", object: definitionID(c.name), name: definition + "/" + c.name, planned: c.action})
	}
	hooks := func(early bool, phase string) {
		for _, h := range p.hooks {
			if h.before() == early {
				add(step{id: h.step(), phase: phase, kind: "hook", object: h.id, name: h.name(), planned: "run"})
			}
		}
	}
	hooks(true, before)
	for _, o := range p.objects {
		add(step{id: "apply:" + o.id, phase: apply, kind: "object", object: o.id, name: o.name(), planned: o.action})
		if p.op == uninstalls && o.action == remove {
			r.left = append(r.left, made_{o.place(), o.name()})
		}
	}
	if p.options.Wait == WaitWorkloads || p.op == uninstalls && !p.historyOnly {
		add(step{id: atWait, phase: atWait, kind: "wait"})
	}
	hooks(false, after)
	add(step{id: atResult, phase: atResult, kind: "result"})
	r.steps[0].state, r.steps[0].started = active, r.started
	return r
}

// change does something to the run and tells who follows it.
func (r *Run) change(f func()) {
	r.mu.Lock()
	f()
	ended := r.over()
	r.mu.Unlock()
	r.from.tell(ended)
}

func (r *Run) at(id string) *step {
	for i := range r.steps {
		if r.steps[i].id == id {
			return &r.steps[i]
		}
	}
	return &step{} // Helm did something that the plan does not know. The fence makes that impossible.
}

func (r *Run) begin(id, phase string) {
	r.change(func() {
		r.phase = phase
		if s := r.at(id); s.state == queued {
			s.state, s.started = active, time.Now()
		}
	})
}

func (r *Run) end(id, state, result, text string) {
	r.change(func() {
		s := r.at(id)
		s.state, s.result, s.text, s.ended = state, result, text, time.Now()
	})
}

func (r *Run) await(w *waiting) {
	_ = r.wakes() // The wait that ends here can be over for hours, and its own timer says no more than that it is.
	r.change(func() { r.waits = w })
}

func (r *Run) state() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.condition
}

func (r *Run) ended() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.over()
}

func (r *Run) over() bool { return !r.over_.IsZero() }

// stop has nothing more start. It answers false when the run is over, or writes its result.
func (r *Run) stop(why error) bool {
	r.mu.Lock()
	if r.over() || r.phase == atResult && why != errByOther {
		r.mu.Unlock()
		return false
	}
	if r.why == nil {
		if r.why = why; why != errBySleep { // Nobody asked for that one.
			r.asked = time.Now()
		}
		r.condition = stopping
		for _, end := range r.closing {
			end(why)
		}
	}
	r.mu.Unlock()
	r.from.tell(false)
	return true
}

// onStop has f told of a stop, also of one that was asked for already.
func (r *Run) onStop(f func(error)) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.closing = append(r.closing, f)
	if r.why != nil {
		f(r.why)
	}
}

func (r *Run) stoppedBy() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.why
}

// overslept says that the time of the run passed while the computer slept: its wait is over for longer than a running
// program needs to see it, or nobody looked at the run for as long as a wait can take. What it had to do was reviewed for
// then and not for now. Each sleep counts alone.
func (r *Run) overslept() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.from.clock.Now()
	if w := r.waits; w != nil && w.limit.Late() || now.Sub(r.looked) >= max(r.plan.options.Timeout, limit.Lateness) {
		r.slept = true
	}
	r.looked = now
	return r.slept
}

// wakes ends a run that overslept, and answers why nothing more may start. It is asked before each write.
func (r *Run) wakes() error {
	if r.overslept() {
		r.stop(errBySleep)
	}
	return r.stoppedBy()
}

// looksAwake ends the waits of a run that overslept soon after the computer woke up.
func (r *Run) looksAwake(until context.Context) {
	for sleep(until, time.Second) {
		_ = r.wakes() // A stop ends the waits itself.
	}
}

// toldStop is how a run ends that did not go on, with its code and why. Only what somebody asked for was stopped.
func toldStop(why error) (state, code, text string) {
	switch why {
	case errBySleep:
		return failed, "timedOut", "Timed out while the computer slept."
	case errByClosing:
		return stopped, "connectionClosed", "The connection was closed."
	case errByOther:
		return stopped, "takenOver", "Stopped in Omniview."
	}
	return stopped, "stoppedByPerson", "Stopped in Omniview."
}

// stoppedStep is the result of a step that was under way then.
func (r *Run) stoppedStep() (result, text string) {
	if r.stoppedBy() == errBySleep {
		return timedOut, "Timed out while the computer slept."
	}
	return stopped, "It was stopped."
}

const notAlone = "The computer slept past the time of this run, so nothing more is changed without a person."

// notUndone is why what follows a failure did not go on.
func (r *Run) notUndone() (how, why string) {
	if r.stoppedBy() == errBySleep {
		return refused, notAlone
	}
	return stopped, "Stopped."
}

func (r *Run) finish(state, code, text string, notReady ...string) {
	r.conclude(state, &outcome{code: code, text: text, notReady: notReady})
}

func (r *Run) conclude(state string, how *outcome) {
	if r.rolls != nil {
		r.rolls.end()
	}
	r.change(func() {
		now := time.Now()
		r.condition, r.over_, r.waits = state, now, nil
		r.outcome = how
		for i := range r.steps {
			s := &r.steps[i]
			switch s.state {
			case active:
				s.state, s.ended = failed, now
				if s.kind == "hook" && s.result == "" {
					s.result = state
				}
				if s.kind == "check" && state == stopped {
					s.state = skipped
				}
			case queued:
				s.state = skipped
				switch s.kind {
				case "object", "namespace", "definition":
					s.result = notApplied
				case "hook":
					s.result = notRun
				}
			}
		}
	})
}

// tally counts what happened to the objects.
func (r *Run) tally() (applied, open, lost int) {
	for _, s := range r.steps {
		if s.kind != "object" {
			continue
		}
		switch s.result {
		case "created", "changed", "unchanged", "deleted", wasKept, notOurs, gone, "removed":
			applied++
		case unknown:
			lost++
		default:
			open++
		}
	}
	return applied, open, lost
}

const wasKept = "kept"

// touched says that an object of the cluster is not what it was, or may not be.
func (r *Run) touched() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.dirty()
}

func (r *Run) dirty() bool {
	for _, s := range r.steps {
		if s.kind == "object" {
			switch s.result {
			case "created", "changed", "deleted", "removed", unknown:
				return true
			}
		}
	}
	// A hook that took the place of an object replaced it.
	return slices.ContainsFunc(r.plan.hooks, func(h *hook) bool {
		return h.who.uid != h.held && slices.ContainsFunc(r.plan.becomes, h.replaces)
	})
}

// lostData names what this run deleted and what had data in it.
func (r *Run) lostData() []string {
	var out []string
	for i, id := range r.plan.lost.ids {
		if r.at("apply:"+id).result == "deleted" {
			out = append(out, r.plan.lost.names[i])
		}
	}
	if r.plan.op == installs {
		for i, id := range r.plan.undone.ids {
			if r.at("apply:"+id).result == "removed" {
				out = append(out, r.plan.undone.names[i])
			}
		}
	}
	return out
}

// stands is what became of the rollback after an upgrade that did not succeed, in the words of the page, and which
// revisions there are now. Nothing is said of a release that another client took over.
func (r *Run) stands() string {
	how := r.outcome.rolledBack
	if r.plan.op != upgrades || r.plan.options.OnFailure != RollBack || r.condition != failed && r.condition != stopped || r.outcome.code == "takenOver" {
		return ""
	}
	last, why, theirs := r, r.outcome.reason, r.outcome.reason == elsewhere
	if r.undo != nil {
		r.undo.mu.Lock()
		defer r.undo.mu.Unlock()
		last, how, why = r.undo, r.undo.condition, ""
		if r.undo.outcome != nil {
			why, theirs = r.undo.outcome.text, r.undo.outcome.code == "takenOver"
		}
	}
	said := ""
	switch how {
	case succeeded:
		return " " + why
	case failed, refused:
		said = " Rollback " + how + ". " + why
	case stopped:
		said = " Rollback stopped."
	case unknown:
		return " Rollback result unknown. " + why
	default:
		if said = " No rollback."; r.condition == failed {
			said = " Rollback not needed."
		}
	}
	if theirs {
		return said // Its revisions are not those that were seen here.
	}
	return said + last.revisions()
}

// revisions says how the new revision and the deployed one are stored, as far as that was seen.
func (r *Run) revisions() string {
	if r.status == "" || r.status == unknown || r.former == "" || r.plan.deployed.revision == 0 {
		return ""
	}
	return " r" + strconv.Itoa(r.plan.result()) + " " + r.status + ", r" + strconv.Itoa(r.plan.deployed.revision) + " " + r.former + "."
}

func (r *Run) sentence() string {
	if r.outcome != nil {
		return r.outcome.text + r.stands()
	}
	switch {
	case r.phase == rollingBack && r.undo != nil:
		r.undo.mu.Lock()
		defer r.undo.mu.Unlock()
		if r.undo.phase == atCheck {
			return "Checking the rollback once more before it starts."
		}
		return "Rolling back. " + r.undo.sentence()
	case r.phase == rollingBack:
		return "The " + r.plan.op.name + " failed. Checking whether it can be rolled back."
	case r.waits != nil && r.waits.what == "deletion" && r.phase == atWait && r.condition != stopping:
		return "Waiting until " + count(len(r.waits.objects), "object") + number(len(r.waits.objects), " is gone.", " are gone.")
	case r.phase == uninstalling:
		return "The install failed. Uninstalling what it made."
	case r.waits != nil && r.waits.what == "definitions" && r.condition != stopping:
		return "Waiting until the cluster serves " + count(len(r.waits.objects), "definition") + "."
	case r.condition == stopping:
		return "Stopping. No further change starts. A request that is on its way is awaited."
	case r.waits != nil && r.waits.what == "workloads":
		return "Waiting until " + count(len(r.waits.objects), "object") + number(len(r.waits.objects), " is ready.", " are ready.")
	case r.waits != nil && r.waits.what == "deletion":
		return "Waiting until the object of an earlier hook is gone."
	}
	for _, s := range r.steps {
		if s.state != active {
			continue
		}
		switch s.kind {
		case "check":
			return "Checking the plan again. Nothing was changed yet."
		case "record":
			if r.plan.op == uninstalls {
				return "Marking revision " + strconv.Itoa(r.plan.result()) + " as uninstalling."
			}
			return "Storing revision " + strconv.Itoa(r.plan.result()) + " as pending."
		case "hook":
			return "Running the hook " + s.name + "."
		case "object":
			if r.plan.op == uninstalls {
				return "Deleting " + s.name + "."
			}
			return "Applying " + s.name + "."
		}
	}
	return "Storing the result."
}

// Object answers the run in the format of the page.
func (r *Run) Object() map[string]any {
	r.mu.Lock()
	defer r.mu.Unlock()
	p := r.plan
	steps := make([]any, len(r.steps))
	for i, s := range r.steps {
		steps[i] = s.answer()
	}
	possible := r.why == nil && !r.over() && r.phase != atResult
	why := ""
	if r.why != nil {
		why = r.why.Error()
	}
	out := map[string]any{
		"metadata": map[string]any{"name": r.Key.Name, "namespace": r.Key.Namespace},
		"source":   "live", "run": r.id, "plan": p.id, "operation": p.op.name, "state": r.condition, "phase": r.phase, "text": r.sentence(),
		"from": int64(p.head.revision), "result": int64(p.result()), "options": p.options.answer(), "storage": p.storage,
		"started": stamp(r.started), "ended": stamp(r.over_), "steps": steps, "waiting": nil, "outcome": nil,
		"stop":   map[string]any{"possible": possible, "requested": stamp(r.asked), "reason": why},
		"record": nil, "rollout": nil, "look": p.about.look(),
	}
	if r.rollout != nil {
		out["rollout"] = r.rollout
	}
	switch p.op {
	case upgrades:
		out["base"], out["rollback"] = int64(p.base.revision), nil
		out["chart"] = map[string]any{"name": p.chart.Name, "from": p.chart.from.version, "to": p.chart.Version, "origin": p.chart.origin}
		if r.undo != nil {
			out["rollback"] = r.undo.Object()
		}
	case rollbacks:
		out["to"] = int64(p.options.To)
	}
	if w := r.waits; w != nil {
		out["waiting"] = map[string]any{"what": w.what, "objects": manifests.List(w.objects), "since": stamp(w.limit.Since()), "until": stamp(w.limit.Until())}
	}
	if r.status != "" {
		var former any
		if p.deployed.revision != 0 && p.deployed.revision != p.result() {
			former = map[string]any{"revision": int64(p.deployed.revision), "status": r.former}
		}
		out["record"] = map[string]any{"revision": int64(p.result()), "status": r.status, "settled": r.settled, "previous": former}
	}
	if r.outcome != nil {
		applied, open, lost := r.tally()
		out["outcome"] = map[string]any{
			"code": r.outcome.code, "text": r.outcome.text, "applied": int64(applied), "notApplied": int64(open), "unknown": int64(lost),
			"stillRunning": manifests.List(r.hooksOut), "notReady": manifests.List(r.outcome.notReady),
			"login": strings.HasPrefix(r.outcome.text, loginEnded),
		}
		gone, why := r.lostData(), r.outcome.reason
		unsettled := r.unsettled()
		if p.op == upgrades {
			how := cmp.Or(r.outcome.rolledBack, "no")
			if r.undo != nil {
				r.undo.mu.Lock()
				how, unsettled = r.undo.condition, r.undo.unsettled()
				gone = append(gone, r.undo.lostData()...)
				if how == refused || how == failed || how == stopped || how == unknown {
					why = r.undo.sentence()
				}
				r.undo.mu.Unlock()
			}
			out["outcome"].(map[string]any)["rolledBack"] = how
			out["outcome"].(map[string]any)["rollbackReason"] = why
		}
		out["outcome"].(map[string]any)["lostData"] = manifests.List(gone)
		out["recovery"] = map[string]any{"possible": unsettled}
	}
	switch p.op {
	case installs:
		r.installAnswer(out)
	case uninstalls:
		r.awayAnswer(out)
	}
	return out
}

func (r *Run) unsettled() bool { return !r.settled && (pending(r.status) || r.status == unknown) }

// LeftOpen says that a run ended and left this revision with this status, which is no result. Another client can work on the
// same revision since: an uninstall marks the newest one with a status of its own, and another record has another time.
func (o *Operations) LeftOpen(k Key, revision int, status, updated string) bool {
	at, err := time.Parse(time.RFC3339, updated)
	if err != nil {
		return false
	}
	r := o.Run(k)
	if r == nil {
		return false
	}
	r = r.last()
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.over() && r.unsettled() && r.plan.result() == revision && r.status == status && r.marker.Truncate(time.Second).Equal(at.Truncate(time.Second))
}

// Unsure says that a run ended and nobody knows what the store holds of it.
func (r *Run) Unsure() bool {
	r = r.last()
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.over() && r.unsettled()
}

// Settle reads the record of a run that ended unsure. Only a result is learned: that there is no record, or a pending
// one, can still change. A record of another client under the same number says that ours is not there.
func (o *Operations) Settle(ctx context.Context, from host.Connection, r *Run) error {
	r = r.last()
	return within(ctx, from, func(ctx context.Context, access way.Looking) error {
		in, _, _, err := find(ctx, newLane(ctx, access, r.Key.Namespace).plain, r.Key, r.plan.storage)
		if err != nil {
			return err
		}
		body, held, err := in.raw(ctx, keyOf(r.Key.Name, r.plan.result()))
		if err != nil {
			return err
		}
		stored, unread := opened(body)
		r.mu.Lock()
		defer r.mu.Unlock()
		if !r.over() || !r.unsettled() {
			return nil
		}
		ours := unread == nil && stored.Info.LastDeployed.Equal(r.marker) && (r.record == "" || r.record == held.UID)
		if !ours {
			r.status, r.gone = "", true
			r.outcome.text = "Nobody knows whether the result was stored. Revision " + strconv.Itoa(r.plan.result()) + " is the record of another client now, and says nothing of this " + r.plan.op.name + "."
			return nil
		}
		r.status = manifests.Clip(stored.Info.Status.String(), 40)
		if pending(r.status) {
			return nil
		}
		r.settled = true
		if r.condition == unknown && r.status == common.StatusDeployed.String() {
			r.condition = succeeded
			r.outcome = &outcome{code: "deployed", text: r.plan.done()}
			if s := r.at(atResult); s.state != passed {
				s.state, s.text = passed, ""
			}
			return nil
		}
		r.outcome.text += " Later its record said " + r.status + "."
		return nil
	})
}
