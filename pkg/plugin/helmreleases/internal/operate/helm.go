package operate

import (
	"context"
	"crypto/sha256"
	"errors"
	"io"
	"maps"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"helm.sh/helm/v4/pkg/action"
	"helm.sh/helm/v4/pkg/kube"
	releaser "helm.sh/helm/v4/pkg/release"
	"helm.sh/helm/v4/pkg/release/common"
	release "helm.sh/helm/v4/pkg/release/v1"
	"helm.sh/helm/v4/pkg/storage"
	"helm.sh/helm/v4/pkg/storage/driver"
	v1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/cli-runtime/pkg/resource"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/releases"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/way"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

var (
	// settleFor is how long a record is tried to be stored when the cluster does not answer.
	settleFor = 30 * time.Second
	// lookFor is how long an object is looked at after the answer to its write was lost.
	lookFor = 5 * time.Second
	// readFor is the limit of each look at the records.
	readFor = 10 * time.Second
	// hookEvery is how often a run looks whether the object of a hook is still there. Helm waits for one that is gone.
	hookEvery = 5 * time.Second
)

const (
	// closeFor is how long a run may hold a connection that is being closed. The host ends a plugin after 5 seconds. What
	// is not stored by then is left to the recovery.
	closeFor = 4 * time.Second
	// answerFor is the part of it that a request on its way has, so that some of it is left for the record.
	answerFor = 2500 * time.Millisecond
)

// working are the records of the runs of this process, by the uid that the cluster gave them. Another connection can
// lead to the same cluster.
var working sync.Map

var (
	errTaken   = errors.New("another client stored this revision first")
	errDiffers = errors.New("what Helm would store is not what was reviewed")
)

// execution is one run at work. Helm calls its driver and its client from one goroutine.
type execution struct {
	*Run
	leased context.Context
	access way.Changing
	acts   *actor
	reads  *lane
	store  ledger
	// records is Helm's driver without the run between.
	records   driver.Driver
	made      bool
	last      *release.Release
	open      map[int]*release.Release // records that Helm could not write
	hooksMade []built                  // the objects of the hooks of an uninstall
	denied    error                    // why the last write of the result was refused
	failure   outcome
	applied   bool
	seen      *revisions
	// built is what an install made and what is still there, in that order.
	built []built
	// toDelete is what an uninstall deletes, was what the record said before, and hooked that a hook was started.
	toDelete kube.ResourceList
	was      *release.Info
	hooked   bool
	// stuck says that an object which an uninstall had to delete is still there.
	stuck bool
	// taken says that another client changed the release while this ran.
	taken bool
	// broken is a panic in a goroutine that Helm started, which nobody else would catch.
	broken any

	until context.Context
	// acting ends when no more is waited for an object.
	acting context.Context
	names  map[string]string    // the place of an object to its id
	who    map[string]*identity // and to which object it is, as the plan or this run left it
}

// origin is the source of the chart that a run stores. A chart of the release itself has that of the revision which it is
// taken from.
func (r *Run) origin(kept string) host.Home {
	if r.charts == nil {
		return host.Home{}
	}
	switch p := r.plan; {
	case p.chart.asked != (host.ChartRef{}):
		return r.charts.Home(p.chart.asked, kept)
	case p.op == upgrades:
		return r.charts.Origin(p.base.revision, p.base.uid)
	case p.op == rollbacks:
		return r.charts.Origin(p.target.revision, p.target.uid)
	}
	return host.Home{}
}

// work does the whole run. leased ends when the connection is being closed.
func (r *Run) work(leased context.Context, access way.Changing) {
	whole, end := context.WithCancel(context.Background())
	defer end()
	acting, cut := context.WithCancel(whole)
	defer cut()
	defer context.AfterFunc(leased, func() {
		r.forget() // Also when somebody had stopped it before.
		r.stop(errByClosing)
		time.AfterFunc(answerFor, cut)
		time.AfterFunc(closeFor, end)
	})()
	waits, cancel := context.WithCancel(context.Background())
	defer cancel()
	x := &execution{Run: r, leased: leased, access: access, acting: acting, reads: newLane(whole, access.Looking(), r.Key.Namespace), open: make(map[int]*release.Release), until: waits, names: make(map[string]string), who: make(map[string]*identity)}
	r.rolls = newRolls(leased, r, r.sees, access.Looking())
	defer r.rolls.end()
	x.acts = newActor(acting, access, r.Key.Namespace, func() error {
		if err := x.still(); err != nil {
			return err
		}
		return x.wakes() // The computer can have slept during that question too.
	})
	go r.looksAwake(whole)
	r.onStop(func(why error) {
		x.acts.close(why)
		cancel()
	})
	for _, o := range r.plan.objects {
		x.names[o.place()], x.who[o.place()] = o.id, &o.who
	}
	for _, h := range r.plan.hooks {
		x.names[h.place()] = h.id
		if x.who[h.place()] == nil { // One object can run before and after.
			x.who[h.place()] = &h.who
		}
	}
	fence := x.fence
	switch r.plan.op {
	case installs:
		fence = x.fenceNew
	case uninstalls:
		fence = x.fenceAway
	}
	if differs, err := fence(waits); err != nil || differs != "" {
		switch {
		case r.stoppedBy() != nil:
			r.nothingDone(r.stoppedBy())
		case err != nil:
			r.finish(refused, "clusterLost", because(explain(err, "the objects of the release"), "the plan could not be checked again"))
		default:
			r.finish(refused, "planDiffers", differs)
		}
		return
	}
	from, kept := r.plan.chart, ""
	if from.home != "" {
		// The release needs its source for the next upgrade, whatever comes of this run.
		var err error
		if kept, err = r.keep(from.keep, from.home, from.Name, from.Version); err != nil {
			r.finish(refused, "sourceNotKept", "The source of the chart could not be kept. Nothing was changed.")
			return
		}
	}
	r.home = r.origin(kept)
	r.end(atCheck, passed, "", "")
	r.change(func() {
		if r.why == nil {
			r.condition = running
		}
	})
	err := x.helm()
	if x.broken != nil {
		panic(x.broken) // In the goroutine that ends the run with it.
	}
	if r.plan.op == uninstalls {
		x.settleAway(err)
		return
	}
	x.settle(err)
}

var errBroken = errors.New("a failure of Omniview")

// caught has a panic end this run and not the plugin. An upgrade of Helm works in a goroutine of its own.
func (x *execution) caught(err *error) {
	if why := recover(); why != nil {
		*err = x.breaks(why)
	}
}

func (x *execution) breaks(why any) error {
	x.broken = why
	x.stop(errBroken)
	return errBroken
}

// nothingDone ends a run that was stopped before it changed anything.
func (r *Run) nothingDone(why error) {
	state, code, _ := toldStop(why)
	if why == errBySleep {
		r.finish(refused, code, "Timed out while the computer slept. Nothing was changed.")
		return
	}
	r.finish(state, code, "Stopped before the first change.")
}

func (o *object) place() string {
	return place(gvkOf(o.APIVersion, o.Kind).GroupKind(), o.Namespace, o.Name)
}

// finds looks for the release again with the login of the run, and says what is another thing now.
func (x *execution) finds(ctx context.Context) (stored []mark, differs string, err error) {
	p := x.plan
	if same, err := p.sameLogin(ctx, x.access.Session(), x.reads.plain); err != nil || !same {
		return nil, anotherLogin, err
	}
	in, stored, other, err := find(ctx, x.reads.plain, x.Key, p.storage)
	switch {
	case apierrors.IsForbidden(err):
		return nil, "This login may not read the records of the release any more.", nil
	case err != nil:
		return nil, "", err
	case stored[0].revision != p.head.revision:
		return nil, "Revision " + strconv.Itoa(stored[0].revision) + " is the newest one now.", nil
	case !other.is(p.other):
		return nil, otherChanged, nil
	}
	x.store, err = newLedger(x.reads.ends, x.access, in)
	return stored, "", err
}

const otherChanged = "What another store holds of this name changed."

// fence looks again at everything that the plan rests on, and says what is another thing now.
func (x *execution) fence(ctx context.Context) (differs string, err error) {
	p := x.plan
	stored, differs, err := x.finds(ctx)
	if err != nil || differs != "" {
		return differs, err
	}
	for _, m := range []mark{p.head, p.target, p.deployed, p.base} {
		if m.name != "" && !slices.ContainsFunc(stored, m.is) {
			return "The record of revision " + strconv.Itoa(m.revision) + " changed.", nil
		}
	}
	base, err := x.store.read(ctx, p.base)
	if err != nil {
		return "", err
	}
	becomes := "revision " + strconv.Itoa(p.target.revision)
	var target *release.Release
	if p.next != nil {
		target, becomes = p.next.release, "the new revision"
	} else if target, err = x.store.read(ctx, p.target); err != nil {
		return "", err
	}
	// Helm reads both manifests only after it stored the new record.
	former, err := build(x.reads.client, base.Manifest, false)
	if err != nil {
		return "The cluster does not take the manifest of revision " + strconv.Itoa(p.base.revision) + " any more.", nil
	}
	next, err := build(x.reads.client, target.Manifest, false)
	if err != nil {
		return "The cluster does not take the manifest of " + becomes + " any more.", nil
	}
	if hidden := p.unplanned(slices.Concat(former, next)...); hidden != "" {
		return hidden + notInPlan, nil
	}
	infos := make(map[string]*resource.Info)
	for _, info := range slices.Concat(former, next) {
		infos[placeOf(info)] = info
	}
	other := make([]string, len(p.objects))
	failures := make([]error, len(p.objects))
	if err := each(ctx, len(p.objects), func(i int) {
		o := p.objects[i]
		info := infos[o.place()]
		if info == nil {
			other[i] = o.name()
			return
		}
		live, err := read(info)
		switch {
		case apierrors.IsForbidden(err):
			other[i] = o.name()
		case err != nil && !apierrors.IsNotFound(err):
			failures[i] = err
		case (live != nil) != o.exists || o.declared.seen(live) != o.live || live != nil && o.who.became(identityOf(live)) != "":
			other[i] = o.name()
		}
	}); err != nil {
		return "", err
	}
	if err := errors.Join(failures...); err != nil {
		return "", err
	}
	for _, event := range []release.HookEvent{p.op.pre, p.op.post} {
		for _, h := range hooksFor(target, event) {
			infos, err := build(x.reads.client, h.Manifest, false)
			if err != nil || len(infos) != 1 || x.who[placeOf(infos[0])] == nil {
				return "The cluster does not take a hook of " + becomes + " any more.", nil
			}
			if hidden := p.unplanned(infos...); hidden != "" {
				return hidden + notInPlan, nil
			}
			live, err := read(infos[0])
			if err != nil && !apierrors.IsNotFound(err) {
				return "", err
			}
			if live != nil && x.who[placeOf(infos[0])].became(identityOf(live)) != "" {
				other = append(other, objectName(infos[0]))
			}
		}
	}
	other = slices.DeleteFunc(other, func(name string) bool { return name == "" })
	if len(other) != 0 {
		return list(other) + " changed since the plan was made.", nil
	}
	lost, err := losses(ctx, x.reads.plain, x.Key, p.risks)
	if err != nil {
		return "", err
	}
	if !lost.same(p.lost) {
		return dataChanged, nil
	}
	return "", nil
}

// losesTheSame looks once more at the data that goes, when hooks ran since the last look: they can take minutes.
func (x *execution) losesTheSame() error {
	if !x.hooked || len(x.plan.risks) == 0 {
		return nil
	}
	ctx, cancel := context.WithTimeout(x.until, readFor)
	defer cancel()
	lost, err := losses(ctx, x.reads.plain, x.Key, x.plan.risks)
	switch {
	case x.wakes() != nil:
		return x.wakes()
	case err != nil:
		x.failure = outcome{code: "clusterLost", text: because(explain(err, "the volume claims"), "nobody could look at the data that goes with this")}
		return err
	case !lost.within(x.plan.lost):
		x.failure = outcome{code: "planDiffers", text: dataChanged}
		return errOthers
	}
	return nil
}

const notInPlan = " would be sent, and the plan does not name it so."

const anotherLogin = "The connection was opened again since the plan was made, or has another login."

// sameLogin says whether a plan was made with the login that is to do it.
func (p *plan) sameLogin(ctx context.Context, session string, reads *getter) (bool, error) {
	if session != p.session {
		return false, nil
	}
	who, err := whoami(ctx, reads)
	return who == p.who, err
}

// helm has Helm do the change.
func (x *execution) helm() error {
	config := action.NewConfiguration(action.ConfigurationSetLogger(silent))
	config.RESTClientGetter = x.acts.getter
	config.KubeClient = &client{Client: x.acts.client, x: x}
	config.HookOutputFunc = func(_, _, _ string) io.Writer { return io.Discard }
	x.seen = &revisions{seen: make(map[string]string), patient: true, ends: x.reads.ends, lost: func(string) { x.lose() }, halted: func() bool { return x.wakes() != nil }}
	x.records = x.store.driver(x.seen)
	config.Releases = storage.Init(recorder{x.records, x})
	config.Releases.SetLogger(silent)
	if x.plan.op == installs {
		return x.install(config)
	}
	if x.plan.op == uninstalls {
		return x.uninstall(config)
	}
	if x.plan.op == upgrades {
		x.begin(atRecord, atRecord)
		return x.plan.next.upgrade(config, x.plan)
	}
	rollback := action.NewRollback(config)
	rollback.Version = x.plan.options.To
	rollback.Timeout = x.plan.options.Timeout
	rollback.WaitStrategy = kube.StatusWatcherStrategy
	rollback.WaitForJobs = true
	rollback.CleanupOnFail = x.plan.options.OnFailure == RemoveCreated
	x.begin(atRecord, atRecord)
	return rollback.Run(x.Key.Name)
}

// lose stops the run because the release is another client's now.
func (x *execution) lose() {
	x.taken = true
	x.stop(errByOther)
}

// still says whether the release is the one that this run changes: its newest record is the one that was stored here,
// as it was stored. It is asked right before every write of an object and of a record.
func (x *execution) still() error {
	if x.taken {
		return errByOther
	}
	ctx, cancel := context.WithTimeout(context.Background(), readFor)
	defer cancel()
	name := keyOf(x.Key.Name, x.plan.result())
	ours := mark{revision: x.plan.result(), name: name, uid: string(x.seen.uids[name]), version: x.seen.seen[name]}
	yes, err := x.store.newest(ctx, ours)
	if yes || err != nil {
		return err
	}
	// An own write whose answer was lost can have come later.
	body, held, err := x.store.raw(ctx, name)
	if err != nil && !apierrors.IsNotFound(err) {
		return err
	}
	if err == nil && held.UID == x.seen.uids[name] && held.ResourceVersion != ours.version && x.seen.ours(name, labelled(held.Labels, body)) {
		x.seen.wrote(&held)
		ours.version = held.ResourceVersion
		if yes, err := x.store.newest(ctx, ours); yes || err != nil {
			return err
		}
	}
	x.lose()
	return errByOther
}

// learn takes what the store says of the records of this run. That wins over what was seen of it. A record of the same
// number that another client stored says nothing of it.
func (x *execution) learn() {
	ctx, cancel := context.WithTimeout(context.Background(), readFor)
	defer cancel()
	stored, err := x.store.marks(ctx, x.Key.Name)
	if err != nil {
		return
	}
	status := func(name, uid string) string {
		if at := slices.IndexFunc(stored, func(m mark) bool { return m.name == name && m.uid == uid }); at >= 0 {
			return manifests.Clip(stored[at].status, 40)
		}
		return ""
	}
	name := keyOf(x.Key.Name, x.plan.result())
	x.change(func() {
		x.status, x.former = status(name, string(x.seen.uids[name])), status(x.plan.deployed.name, x.plan.deployed.uid)
		x.settled, x.gone = x.status != "" && !pending(x.status), x.status == ""
	})
}

// recorder is Helm's storage as the run sees it.
type recorder struct {
	driver.Driver
	x *execution
}

func (d recorder) Create(key string, given releaser.Releaser) error {
	x := d.x
	r, ok := given.(*release.Release)
	if !ok {
		return errDiffers
	}
	if x.plan.next != nil {
		x.plan.next.complete(r)
	}
	body, err := content(r)
	if err != nil {
		return err
	}
	if sha256.Sum256(body) != x.plan.content || r.Version != x.plan.result() || (r.ApplyMethod == string(release.ApplyMethodServerSideApply)) != x.plan.onServer {
		return errDiffers
	}
	// Helm took what to delete out of the newest record that it read.
	for _, m := range []mark{x.plan.head, x.plan.target, x.plan.base} {
		if x.seen.seen[m.name] != m.version {
			return errDiffers
		}
	}
	if x.made { // An install stored it before Helm came to it, and Helm goes on with its own copy.
		r.Info.FirstDeployed, r.Info.LastDeployed = x.last.Info.FirstDeployed, x.last.Info.LastDeployed
		x.last = r
		return nil
	}
	if why := x.wakes(); why != nil {
		return why
	}
	x.last = r
	x.change(func() { x.marker = r.Info.LastDeployed })
	switch err := d.Driver.Create(key, r); {
	case errors.Is(err, errOtherRecord):
		x.end(atRecord, unknown, "", "The answer of the API server was lost, and the record of this name holds something else.")
		return err
	case errors.Is(err, errUnsure):
		x.end(atRecord, unknown, "", "The answer of the API server was lost, and the record could not be read.")
		return err
	case errors.Is(err, driver.ErrReleaseExists):
		x.end(atRecord, failed, "", "Another client stored it first.")
		return errTaken
	case err != nil:
		return err
	}
	x.made = true
	x.change(func() { x.status, x.record = r.Info.Status.String(), x.seen.uids[key] })
	// It counts only while this record says that it is deployed.
	x.charts.TookFrom(r.Version, string(x.seen.uids[key]), x.home)
	working.Store(x.record, true) // Another connection can lead to the same cluster.
	x.end(atRecord, passed, "", "")
	return nil
}

func (d recorder) Update(key string, given releaser.Releaser) (err error) {
	x := d.x
	if x.broken != nil {
		return errBroken
	}
	defer x.caught(&err)
	r, ok := given.(*release.Release)
	if !ok {
		return errDiffers
	}
	if x.plan.op == uninstalls { // Helm works with a stand-in. What becomes of the record is said at the end.
		return nil
	}
	// Helm marks the former revision as superseded also when applying failed before anything was changed. It still
	// is what runs then, so its record stays. After other failures Helm writes it again as it was.
	if r.Version != x.plan.result() && (r.Info.Status != common.StatusSuperseded || !x.applied && !x.touched()) {
		return nil
	}
	// It does so for a failed one as well, which would then look as if it had been deployed.
	if head := x.plan.head; r.Version == head.revision && head.status != common.StatusDeployed.String() {
		return nil
	}
	if x.taken {
		return errByOther
	}
	if r.Version == x.plan.result() && r.Info.Status == common.StatusDeployed {
		x.begin(atResult, atResult)
		x.notes(r)
	}
	return x.put(r)
}

// notes puts the note of the person into the record that says that the change worked. That of a rollback still says where it went.
func (x *execution) notes(r *release.Release) {
	text := x.plan.options.Note
	if text == "" {
		return
	}
	if x.plan.options.To != 0 {
		text = r.Info.Description + ": " + text
	}
	r.Info.Description = text
	r.Labels = maps.Clone(r.Labels)
	if r.Labels == nil {
		r.Labels = make(map[string]string, 1)
	}
	r.Labels[releases.NoteLabel] = releases.NoteMark(text)
}

// put stores a record while the release still is the one of this run.
func (x *execution) put(r *release.Release) error {
	err := x.still()
	if err == nil {
		err = x.records.Update(keyOf(x.Key.Name, r.Version), r)
	}
	if err != nil {
		x.open[r.Version] = r
		return err
	}
	delete(x.open, r.Version)
	x.wrote(r)
	return nil
}

func (x *execution) wrote(r *release.Release) {
	x.change(func() {
		switch r.Version {
		case x.plan.result():
			x.status, x.settled = r.Info.Status.String(), !pending(r.Info.Status.String())
		case x.plan.deployed.revision:
			x.former = r.Info.Status.String()
		}
	})
}

// settle leaves no record pending that this run made, and says how it ended.
func (x *execution) settle(err error) {
	defer working.Delete(x.record)
	why := x.wakes()
	if !x.made {
		x.nothing(err, why)
		return
	}
	first := x.failure.text
	code := x.failure.code
	deployed := x.plan.done()
	switch {
	// Helm passes over it when it cannot store the result of an install.
	case err == nil && (x.plan.op != installs || len(x.open) == 0):
		x.write() // The former record, if Helm could not write it.
		x.end(atResult, passed, "", "")
		x.finish(succeeded, "deployed", deployed)
		return
	case x.taken:
		x.change(func() { x.phase = atResult })
		x.begin(atResult, atResult)
		x.give()
		x.learn()
		x.end(atResult, failed, "", "The release is another client's now.")
		x.conclude(stopped, x.grounds(&outcome{code: "takenOver", text: "The release was uninstalled, or another client changed it, so Omniview stopped."}))
		return
	case why == errBySleep && first != "": // It had failed before. Only what follows a failure is left out.
	case why != nil:
		_, code, first = toldStop(why)
	case first == "":
		told := explain(err, x.store.resource()+" in "+x.Key.Namespace)
		if code, first = "applyFailed", because(told, "the "+x.plan.op.name+" failed"); told.away {
			code = "clusterLost"
		}
	}
	x.change(func() { x.phase = atResult })
	x.begin(atResult, atResult)
	// Every step passed, and only the last record could not be written.
	done := x.last.Info.Status == common.StatusDeployed
	if x.last.Info.Status.IsPending() {
		x.last.SetStatus(common.StatusFailed, x.plan.op.title+" \""+x.Key.Name+"\" failed: "+reason(why, x.failure))
		x.open[x.last.Version] = x.last
	}
	x.write()
	if x.taken {
		x.settle(errByOther)
		return
	}
	if len(x.open) != 0 {
		x.learn()
	}
	settled := func() bool { x.mu.Lock(); defer x.mu.Unlock(); return x.settled }()
	switch {
	case done && settled:
		x.end(atResult, passed, "", "")
		x.finish(succeeded, "deployed", deployed)
		return
	case settled:
		x.end(atResult, passed, "", "")
	case x.denied != nil:
		text := x.notStored()
		x.end(atResult, failed, "", text)
		if done {
			x.finish(failed, "recordDenied", text+" Every step passed.")
			return
		}
	case done:
		x.end(atResult, unknown, "", "Nobody knows whether the result was stored.")
		x.finish(unknown, "recordUnknown", "Every step passed, but the cluster did not confirm the result.")
		return
	default:
		x.end(atResult, failed, "", "The result could not be stored.")
	}
	x.recounts()
	x.rolls.end() // What follows a failure is another rollout.
	how := &outcome{code: code, notReady: x.failure.notReady}
	state := failed
	if why != nil {
		state, _, _ = toldStop(why)
		x.leavesUndo(why, how)
	} else if x.plan.options.OnFailure == RollBack {
		how.rolledBack, how.reason = x.goBack(settled)
	} else if x.plan.options.OnFailure == Uninstall && len(x.built) != 0 {
		how.uninstalled, how.reason = x.takeAway(settled)
	}
	how.text = first
	x.conclude(state, x.grounds(how))
}

// grounds says of a change that did not succeed that its namespace goes or went, where it does: whatever failed follows from that.
func (x *execution) grounds(how *outcome) *outcome {
	ctx, cancel := context.WithTimeout(context.Background(), readFor)
	defer cancel()
	switch phase, err := x.store.home(ctx); {
	case apierrors.IsNotFound(err):
		how.code, how.text = "namespaceGoes", "The namespace was deleted. "+how.text
	case err == nil && phase == "Terminating":
		how.code, how.text = "namespaceGoes", "The namespace is being deleted. "+how.text
	}
	return how
}

// give marks the record of this run as failed when another client has the release, if that record is still as it was
// stored here. Nothing that the other client stored is written over.
func (x *execution) give() {
	x.last.SetStatus(common.StatusFailed, x.plan.op.title+" \""+x.Key.Name+"\" failed: "+errByOther.Error())
	x.seen.lost = nil
	_ = x.records.Update(keyOf(x.Key.Name, x.last.Version), x.last) // The store is asked what became of it.
}

func reason(why error, f outcome) string {
	if why != nil {
		return why.Error()
	}
	switch f.code {
	case "hookFailed", "hookGone":
		return "a hook failed"
	case "hookTimedOut", "notReady":
		return "context deadline exceeded"
	}
	return "it did not end"
}

// notStored says which right the last write of a record lacked.
func (x *execution) notStored() string {
	return because(explain(x.denied, x.store.resource()+" in "+x.Key.Namespace), "the result was not stored")
}

// write tries what Helm could not store, for a while. A right that is missing is no matter of time.
func (x *execution) write() {
	until := time.Now().Add(settleFor)
	for pause := 250 * time.Millisecond; ; pause = min(2*pause, 5*time.Second) {
		x.denied = nil
		refused := 0
		for _, r := range x.open {
			err := x.put(r) // What failed stays open.
			if x.taken {
				return
			}
			if apierrors.IsForbidden(err) && decided(err) {
				refused++
				if r.Version == x.last.Version { // The former record says nothing of the result.
					x.denied = err
				}
			}
		}
		if len(x.open) == refused || time.Now().Add(pause).After(until) || !sleep(x.reads.ends, pause) {
			return
		}
	}
}

// leavesUndo says that what was chosen for a failure is left to a person.
func (x *execution) leavesUndo(why error, how *outcome) {
	switch {
	case why != errBySleep:
	case x.plan.options.OnFailure == RollBack && x.touched():
		how.rolledBack, how.reason = refused, notAlone
	case x.plan.options.OnFailure == Uninstall && len(x.built) != 0:
		how.uninstalled, how.reason = refused, notAlone
	}
}

// nothing ends a run that did not even store its record.
func (x *execution) nothing(err, why error) {
	made := len(x.built) != 0 // The namespace of an install.
	switch {
	case made && why != nil:
		state, code, text := toldStop(why)
		if why != errBySleep {
			text = "Stopped."
		}
		x.finish(state, code, text+" Only the namespace was made.")
	case made && !errors.Is(err, errUnsure):
		x.finish(failed, "denied", because(explain(err, x.store.resource()+" in "+x.Key.Namespace), "only the namespace was made"))
	case x.failure.text != "": // The namespace could not be made.
		state := refused
		if x.failure.code == "clusterLost" {
			state = unknown
		}
		x.finish(state, x.failure.code, x.failure.text)
	case errors.Is(err, errUnsure):
		x.change(func() { x.status = unknown })
		x.finish(unknown, "recordUnknown", "The answer of the cluster was lost, so revision "+strconv.Itoa(x.plan.result())+" can be stored as "+x.plan.op.pending.String()+".")
	case why != nil:
		x.nothingDone(why)
	case x.plan.op == uninstalls && x.taken:
		x.finish(refused, "recordTaken", "Another client changed the release. Nothing was deleted.")
	case errors.Is(err, errTaken):
		x.finish(refused, "recordTaken", "Another client stored revision "+strconv.Itoa(x.plan.result())+" first.")
	case errors.Is(err, errDiffers):
		x.finish(refused, "planDiffers", "The stored revision is not the one that was reviewed.")
	case x.last == nil: // Helm did not come as far as storing it.
		x.finish(refused, "denied", because(explain(err, "the objects of the release"), "the "+x.plan.op.name+" could not start"))
	default:
		x.conclude(refused, x.grounds(&outcome{code: "denied", text: because(explain(err, x.store.resource()+" in "+x.Key.Namespace), "the new record was not stored")}))
	}
}

// client is Helm's client of the cluster as the run sees it. After a stop it starts nothing.
type client struct {
	*kube.Client
	x *execution
}

var (
	_ kube.Interface            = (*client)(nil)
	_ kube.InterfaceWaitOptions = (*client)(nil)
)

func (c *client) halted() error {
	if c.x.stuck { // Helm would go on with the last hooks of an uninstall.
		return errNotGone
	}
	return c.x.wakes()
}

func (c *client) step(list kube.ResourceList) string {
	phase := before
	if c.x.applied {
		phase = after
	}
	id := phase + ":"
	if len(list) == 1 {
		id += c.x.names[placeOf(list[0])]
	}
	return id
}

func (c *client) Build(reader io.Reader, validate bool) (list kube.ResourceList, err error) {
	defer c.x.caught(&err)
	if why := c.halted(); why != nil {
		return nil, why
	}
	if list, err = c.Client.Build(reader, validate); err != nil {
		return list, safely(err, "it")
	}
	if hidden := c.x.plan.unplanned(list...); hidden != "" {
		c.x.failure = outcome{code: "planDiffers", text: hidden + notInPlan}
		return nil, errHidden
	}
	return list, nil
}

// The output of hooks can hold anything, and nobody reads it here.
func (c *client) GetPodList(string, metav1.ListOptions) (*v1.PodList, error) {
	return &v1.PodList{}, nil
}

func (c *client) OutputContainerLogsForPodList(*v1.PodList, string, func(string, string, string) io.Writer) error {
	return nil
}

// touch has the writes from now on be for one object, and for no other one that took its place.
func (c *client) touch(info *resource.Info) *attempt { return c.x.touch(info) }

func (x *execution) touch(info *resource.Info) *attempt {
	contents := x.plan.sends[placeOf(info)]
	if len(contents) == 0 {
		return x.acts.begin(nil, nil)
	}
	at := sentAs(info, x.Key, contents...)
	at.ours = x.isObject(info)
	return x.acts.begin(x.who[placeOf(info)], at)
}

// early says that a hook which ran before anything was applied took this place.
func (x *execution) early(place string) bool {
	return slices.ContainsFunc(x.plan.becomes, func(o *object) bool { return o.place() == place })
}

func objectName(info *resource.Info) string {
	return info.Mapping.GroupVersionKind.Kind + "/" + info.Name
}

// Create starts a hook. Helm makes every other object in Update.
func (c *client) Create(list kube.ResourceList, options ...kube.ClientCreateOption) (made *kube.Result, err error) {
	defer c.x.caught(&err)
	if why := c.halted(); why != nil {
		return nil, why
	}
	if len(list) != 0 && c.x.plan.op == installs && c.x.isObject(list[0]) {
		return c.makeAll(list)
	}
	if len(list) != 1 {
		return nil, errNoPlan
	}
	x, id := c.x, c.step(list)
	x.begin(id, c.phase())
	attempt := c.touch(list[0])
	made, err = c.Client.Create(list, options...)
	if attempt.done || attempt.lost {
		x.hooked = true
		x.change(func() { x.hooksOut = append(x.hooksOut, x.at(id).object) })
	}
	if attempt.done && x.plan.op == installs {
		x.keeps(list[0])
	}
	if attempt.done && x.plan.op == uninstalls {
		x.hooksMade = append(x.hooksMade, built{Info: list[0], uid: x.who[placeOf(list[0])].uid})
	}
	switch {
	case err == nil:
		x.follows(id, x.who[placeOf(list[0])].uid)
		return made, nil
	case attempt.other != "":
		c.hookFailed(id, failed, "objectTaken", " "+attempt.other+", so it was not started.")
	case attempt.lost:
		c.hookFailed(id, unknown, "clusterLost", " can run: the answer of the API server was lost.")
	default:
		c.hookFailed(id, failed, "hookFailed", " could not be started: "+lower(explain(err, list[0].Mapping.Resource.GroupResource().String()).text))
	}
	return made, safely(err, "it")
}

func (c *client) phase() string {
	if c.x.applied {
		return after
	}
	return before
}

func (c *client) hookFailed(id, result, code, text string) {
	x := c.x
	if x.stoppedBy() != nil {
		result, text := x.stoppedStep()
		x.end(id, failed, result, text)
		return
	}
	x.mu.Lock()
	name := x.at(id).name
	x.mu.Unlock()
	state := failed
	if result == unknown {
		state = unknown
	}
	x.end(id, state, result, strings.TrimSpace(strings.ToUpper(text[1:2])+text[2:]))
	x.failure = outcome{code: code, text: "The hook " + name + text}
}

// Update applies one object after the other, so that a stop comes between two of them and each has its own result.
// It ends at the first one that fails, where Helm would go on with the others.
func (c *client) Update(former, target kube.ResourceList, options ...kube.ClientUpdateOption) (all *kube.Result, err error) {
	x := c.x
	defer x.caught(&err)
	if x.plan.op == installs { // Something appeared since the plan was made. Nothing is ever taken over.
		return c.makeAll(target)
	}
	all = &kube.Result{}
	if err := x.still(); err != nil {
		if !x.taken {
			told := explain(err, x.store.resource()+" in "+x.Key.Namespace)
			x.failure = outcome{code: "clusterLost", text: because(told, "the release could not be checked before the first change")}
		}
		return all, err
	}
	if err := x.losesTheSame(); err != nil {
		return all, err
	}
	for _, info := range target {
		if why := c.halted(); why != nil {
			return all, why
		}
		id := "apply:" + x.names[placeOf(info)]
		x.begin(id, apply)
		attempt := c.touch(info)
		was := former.Get(info)
		if at := slices.IndexFunc(former, func(o *resource.Info) bool { return x.plan.moved[placeOf(o)] == placeOf(info) }); at >= 0 {
			was = as(info, former[at].Object)
		}
		did, err := applies(x.acts.client, was, info, options)
		if did != nil {
			all.Updated = append(all.Updated, did.Updated...)
			if attempt.made { // Nothing that this run did not make is ever cleaned up.
				all.Created = append(all.Created, did.Created...)
			}
		}
		created := did != nil && len(did.Created) != 0
		if err != nil {
			c.notApplied(id, was, info, attempt, options, err)
			return all, err
		}
		result := "changed"
		switch {
		case created:
			result = "created"
		case !attempt.done || attempt.before == attempt.after:
			result = "unchanged"
		}
		x.end(id, passed, result, "")
	}
	for _, info := range former.Difference(target) {
		if why := c.halted(); why != nil {
			return all, why
		}
		if x.plan.moved[placeOf(info)] != "" || x.early(placeOf(info)) {
			continue // It is the one that was just applied, or a hook made it.
		}
		id := "apply:" + x.names[placeOf(info)]
		at := slices.IndexFunc(x.plan.objects, func(o *object) bool { return o.place() == placeOf(info) })
		if at < 0 {
			return all, errNoPlan
		}
		// What is there by now of one that was gone is not what the plan saw, or was just made under another group.
		if o := x.plan.objects[at]; o.action == notOurs || o.action == gone {
			x.end(id, passed, o.action, o.reason)
			continue
		}
		x.begin(id, apply)
		attempt := c.touch(info)
		did, err := c.Client.Update(kube.ResourceList{info}, nil, options...)
		if err != nil {
			c.notApplied(id, info, nil, attempt, options, err)
			return all, err
		}
		switch {
		case len(did.Deleted) != 0:
			all.Deleted = append(all.Deleted, did.Deleted...)
			x.end(id, passed, "deleted", "")
		case attempt.missing:
			x.end(id, passed, gone, "")
		case attempt.before != "":
			x.end(id, passed, wasKept, "")
		default: // Helm passes over what it cannot read, and would call that a success.
			err := errors.New("an object that has to be deleted cannot be read")
			x.end(id, failed, failed, "It cannot be read, so it was not deleted.")
			x.failure = outcome{code: "applyFailed", text: objectName(info) + " cannot be read, so it was not deleted."}
			return all, err
		}
	}
	x.applied = true
	return all, nil
}

// notApplied says what is known of an object whose request failed. target is nil for a deletion.
func (c *client) notApplied(id string, former, target *resource.Info, attempt *attempt, options []kube.ClientUpdateOption, err error) {
	x := c.x
	info, does := target, "changed"
	if x.plan.op == installs {
		does = "created"
	}
	if target == nil {
		info, does = former, "deleted"
	}
	name := objectName(info)
	switch {
	case x.taken || !attempt.sent && x.stoppedBy() != nil:
		x.end(id, skipped, notApplied, "")
		return
	case attempt.into:
		x.end(id, failed, does, "It "+attempt.other+", and this change went into it. It is not deleted.")
		x.failure = outcome{code: "objectTaken", text: name + " " + attempt.other + ", and this change went into it."}
		return
	case attempt.other != "":
		x.end(id, failed, failed, "It "+attempt.other+", so it was not "+does+".")
		x.failure = outcome{code: "objectTaken", text: name + " " + attempt.other + ", so it was not " + does + "."}
		return
	}
	told := explain(err, info.Mapping.Resource.GroupResource().String()+" in "+info.Namespace)
	state, result := failed, failed
	if attempt.lost {
		told.text = "The answer of the API server was lost."
		if state, result = passed, c.look(former, target, attempt, options); result == unknown {
			state = unknown
		}
	}
	x.end(id, state, result, told.text)
	x.failure = outcome{code: "applyFailed", text: because(told, name)}
	if told.denied {
		x.failure.code = "denied"
	} else if told.away || attempt.lost {
		x.failure.code = "clusterLost"
	}
}

// look reads an object for a while after an answer was lost, until it shows that the write was done. An object that
// does not show it proves nothing: the API server can still do what it was sent.
func (c *client) look(former, target *resource.Info, attempt *attempt, options []kube.ClientUpdateOption) string {
	info := target
	if info == nil {
		info = former
	}
	done := func() string {
		again, err := c.x.reads.info(info)
		if err != nil {
			return ""
		}
		live, err := read(again)
		now := identityOf(live)
		planned := c.x.who[placeOf(info)]
		if c.x.plan.op == installs && target != nil {
			// Nobody else writes the name of a release whose record this run holds, but for a client of the other store.
			if err != nil || now.release != c.x.Key.Name || now.namespace != c.x.Key.Namespace || !c.x.alone() {
				return ""
			}
			*planned = now
			return "created"
		}
		if target == nil {
			metadata, _ := live["metadata"].(map[string]any)
			if apierrors.IsNotFound(err) || err == nil && (metadata["deletionTimestamp"] != nil || now.uid != planned.uid) {
				return "deleted"
			}
			return ""
		}
		if metadata, _ := live["metadata"].(map[string]any); err != nil || !attempt.missing && (now.uid != planned.uid || metadata["resourceVersion"] == attempt.before) {
			return ""
		}
		// It was written since. When the same change would change nothing more, it is done.
		var was *resource.Info
		if former != nil {
			if was, err = c.x.reads.info(former); err != nil {
				return ""
			}
			was.Object = former.Object.DeepCopyObject()
		}
		again.Object = info.Object.DeepCopyObject()
		if after, err := c.x.reads.try(was, again, options); err != nil || !equal(manifests.Own(live), manifests.Own(after)) {
			return ""
		}
		if attempt.missing {
			return "created"
		}
		return "changed"
	}
	for until := time.Now().Add(lookFor); ; {
		if result := done(); result != "" {
			return result
		}
		if time.Now().After(until) || !sleep(c.x.acting, min(lookFor/4, 500*time.Millisecond)) {
			return unknown
		}
	}
}

// info answers the same object by way of a lane.
func (l *lane) info(of *resource.Info) (*resource.Info, error) {
	client, err := l.client.Factory.(interface {
		UnstructuredClientForMapping(*meta.RESTMapping) (resource.RESTClient, error)
	}).UnstructuredClientForMapping(of.Mapping)
	if err != nil {
		return nil, err
	}
	return &resource.Info{Client: client, Mapping: of.Mapping, Namespace: of.Namespace, Name: of.Name}, nil
}

// Delete removes the object of a hook, or, after applying failed, what this run created.
func (c *client) Delete(list kube.ResourceList, policy metav1.DeletionPropagation) (did *kube.Result, failures []error) {
	defer func() {
		if why := recover(); why != nil {
			failures = append(failures, c.x.breaks(why))
		}
	}()
	if why := c.halted(); why != nil {
		return nil, []error{why}
	}
	x := c.x
	ids := make([]string, 0, len(list))
	for _, info := range list {
		if step := "apply:" + x.names[placeOf(info)]; func() bool { x.mu.Lock(); defer x.mu.Unlock(); return x.at(step).result == "created" }() {
			ids = append(ids, step)
		}
	}
	if len(list) == 0 {
		return &kube.Result{}, nil
	}
	if x.plan.op == uninstalls && x.isObject(list[0]) {
		return c.takeAll(list, policy)
	}
	if len(ids) == 0 {
		return c.deleteHook(list, policy)
	}
	all := &kube.Result{}
	for _, info := range list {
		if why := c.halted(); why != nil {
			return all, append(failures, why)
		}
		id := "apply:" + x.names[placeOf(info)]
		if who := x.who[placeOf(info)]; who.uid == "" || who.release != x.Key.Name || who.namespace != x.Key.Namespace {
			continue // It is not what this run made any more.
		}
		c.touch(info)
		did, errs := c.Client.Delete(kube.ResourceList{info}, policy)
		if len(errs) != 0 {
			failures = append(failures, errs...)
			x.change(func() { x.at(id).text = "It was created and could not be deleted again." })
			continue
		}
		all.Deleted = append(all.Deleted, did.Deleted...)
		x.change(func() { x.at(id).result, x.at(id).text = "removed", "It was created and deleted again." })
	}
	return all, failures
}

// deleteHook removes the object of a hook, before it runs or after.
func (c *client) deleteHook(list kube.ResourceList, policy metav1.DeletionPropagation) (*kube.Result, []error) {
	x := c.x
	if len(list) != 1 {
		return nil, []error{errNoPlan}
	}
	if x.failure.code == "hookFailed" {
		x.rolls.settle(x.names[placeOf(list[0])]) // Its Pods go with it, and their logs say why.
	}
	attempt := c.touch(list[0])
	if attempt.at != nil {
		attempt.at.ours = false // A hook has no marks. Its identity is that of the plan, or of what this run made.
	}
	did, errs := c.Client.Delete(list, policy)
	if len(errs) == 0 {
		return did, nil // It is gone when the wait for it ends.
	}
	err := errors.Join(errs...)
	if x.failure.text == "" && x.stoppedBy() == nil {
		x.failure = outcome{code: "hookFailed", text: because(explain(err, list[0].Mapping.Resource.GroupResource().String()+" in "+list[0].Namespace), "the object of the hook "+objectName(list[0])+" could not be deleted")}
		if attempt.other != "" {
			x.failure = outcome{code: "objectTaken", text: objectName(list[0]) + " " + attempt.other + ", so the hook did not replace it."}
		} else if attempt.lost {
			x.failure = outcome{code: "clusterLost", text: "The answer of the API server was lost, so the object of the hook " + objectName(list[0]) + " can still be there."}
		}
	}
	return nil, []error{safely(err, "it")} // Helm writes it to the log of the process.
}

func (c *client) GetWaiter(strategy kube.WaitStrategy) (kube.Waiter, error) {
	return c.GetWaiterWithOptions(strategy)
}

func (c *client) GetWaiterWithOptions(strategy kube.WaitStrategy, options ...kube.WaitOption) (kube.Waiter, error) {
	if why := c.halted(); why != nil {
		return nil, why
	}
	within := func(ctx context.Context) (kube.Waiter, error) {
		return c.Client.GetWaiterWithOptions(strategy, append(slices.Clone(options), kube.WithWaitContext(ctx))...)
	}
	inner, err := within(c.x.until)
	if err != nil {
		return nil, err
	}
	return waiter{inner, c, within}, nil
}

type waiter struct {
	kube.Waiter
	c *client
	// within makes the same one for another context.
	within func(context.Context) (kube.Waiter, error)
}

var errHookGone = errors.New("the object of a hook was deleted before its end was seen")

// untilGone answers a context that ends with errHookGone when a hook that this run made is not there any more.
func (x *execution) untilGone(hook *resource.Info, uid string) (context.Context, context.CancelCauseFunc) {
	ctx, cancel := context.WithCancelCause(x.until)
	if uid == "" {
		return ctx, cancel
	}
	go func() {
		for sleep(ctx, hookEvery) {
			if x.isGone(hook, uid) {
				cancel(errHookGone)
			}
		}
	}()
	return ctx, cancel
}

func (w waiter) await(what string, list kube.ResourceList, limit time.Duration) func() {
	x := w.c.x
	objects := make([]string, len(list))
	for i, info := range list {
		objects[i] = x.names[placeOf(info)]
	}
	x.await(&waiting{what, objects, x.from.clock.For(limit)})
	return func() { x.await(nil) }
}

// WatchUntilReady waits for the end of a hook.
func (w waiter) WatchUntilReady(list kube.ResourceList, limit time.Duration) (err error) {
	x, id := w.c.x, w.c.step(list)
	defer x.caught(&err)
	hook, uid := list[0], x.who[placeOf(list[0])].uid // Helm runs one after the other.
	ctx, cancel := x.untilGone(hook, uid)
	defer cancel(nil)
	inner, err := w.within(ctx)
	if err != nil {
		return err
	}
	done := w.await("hook", list, limit)
	err = inner.WatchUntilReady(list, limit)
	done()
	if err == nil {
		w.seen(id)
		x.end(id, passed, succeeded, "")
		return nil
	}
	if context.Cause(ctx) == errHookGone || errors.Is(err, context.DeadlineExceeded) && x.stoppedBy() == nil && uid != "" && x.isGone(hook, uid) {
		w.seen(id)
		x.orphans(hook.Namespace, uid)
		// It stays in what this run made: an uninstall after the failure begins with that.
		x.change(func() { x.left = slices.DeleteFunc(x.left, func(it made_) bool { return it.id == placeOf(hook) }) })
		w.c.hookFailed(id, unknown, "hookGone", " was deleted before its end was seen. Nobody knows whether it did its work.")
		return errHookGone
	}
	if errors.Is(err, context.DeadlineExceeded) {
		w.c.hookFailed(id, timedOut, "hookTimedOut", " did not end within "+minutes(limit)+".")
		return err
	}
	if x.stoppedBy() == nil && !errors.Is(err, context.Canceled) {
		w.seen(id)
	}
	w.c.hookFailed(id, failed, "hookFailed", " failed.")
	return err
}

// orphans names the Pods that still run although the Job that made them was deleted. Without the right to list them they are not told.
func (x *execution) orphans(namespace, uid string) {
	ctx, cancel := context.WithTimeout(x.until, readFor)
	defer cancel()
	found, err := x.store.core.Pods(namespace).List(ctx, metav1.ListOptions{LabelSelector: "controller-uid=" + uid, Limit: maxNamed})
	if err != nil {
		return
	}
	for _, pod := range found.Items {
		if pod.DeletionTimestamp == nil && pod.Status.Phase != v1.PodSucceeded && pod.Status.Phase != v1.PodFailed {
			x.change(func() {
				x.hooksOut = append(x.hooksOut, manifests.Object{APIVersion: "v1", Kind: "Pod", Namespace: pod.Namespace, Name: pod.Name}.ID())
			})
		}
	}
}

// seen says that the end of a hook was seen, so that it does not run any more.
func (w waiter) seen(id string) {
	x := w.c.x
	x.change(func() {
		object := x.at(id).object
		x.hooksOut = slices.DeleteFunc(x.hooksOut, func(out string) bool { return out == object })
	})
}

func (w waiter) Wait(list kube.ResourceList, limit time.Duration) error {
	return w.WaitWithJobs(list, limit)
}

func (w waiter) WaitWithJobs(targets kube.ResourceList, limit time.Duration) (err error) {
	x := w.c.x
	defer x.caught(&err)
	x.applied = true // Also when there was no object to apply.
	if x.plan.options.Wait != WaitWorkloads {
		return nil
	}
	x.begin(atWait, atWait)
	x.rolls.add(x.plan.rolling()...)
	done := w.await("workloads", targets, limit)
	err = w.Waiter.WaitWithJobs(targets, limit)
	done()
	if err == nil {
		x.end(atWait, passed, "", "")
		return nil
	}
	if x.stoppedBy() != nil {
		result, text := x.stoppedStep()
		x.end(atWait, failed, result, text)
		return err
	}
	var open, named []string
	for _, found := range unready.FindAllStringSubmatch(err.Error(), -1) {
		for _, info := range targets {
			if info.Mapping.GroupVersionKind.Kind == found[1] && info.Namespace == found[2] && info.Name == found[3] {
				open, named = append(open, x.names[placeOf(info)]), append(named, found[1]+"/"+found[3])
			}
		}
	}
	text := "Not every object became ready."
	if len(named) != 0 {
		text = "Not ready: " + list(named) + "."
	}
	if errors.Is(err, context.DeadlineExceeded) {
		text = strings.TrimSuffix(text, ".") + " within " + minutes(limit) + "."
	}
	x.end(atWait, failed, timedOut, text)
	x.failure = outcome{code: "notReady", text: text, notReady: open}
	return err
}

func (w waiter) WaitForDelete(list kube.ResourceList, limit time.Duration) error {
	x := w.c.x
	if x.plan.op == uninstalls && (len(list) == 0 || x.isObject(list[0])) {
		err := w.c.areGone(limit)
		x.stuck = err != nil
		return err
	}
	defer w.await("deletion", list, limit)()
	err := w.Waiter.WaitForDelete(list, limit)
	if err == nil {
		for _, info := range list {
			x.loses(info)
		}
		return nil
	}
	if x.failure.text == "" && x.stoppedBy() == nil && len(list) == 1 {
		x.failure = outcome{code: "hookFailed", text: "The object of the hook " + objectName(list[0]) + " is still being deleted."}
	}
	return safely(err, "it")
}

// alone says that no other store has a release of this name.
func (x *execution) alone() bool {
	ctx, cancel := context.WithTimeout(context.Background(), readFor)
	defer cancel()
	stores, err := newStores(x.reads.plain)
	if err != nil {
		return false
	}
	for _, s := range stores {
		if s.kind == x.store.kind {
			continue
		}
		stored, err := s.marks(ctx, x.Key.Name)
		if apierrors.IsForbidden(err) && x.plan.other.unread { // That was accepted.
			continue
		}
		if err != nil || len(stored) != 0 {
			return false
		}
	}
	return true
}
