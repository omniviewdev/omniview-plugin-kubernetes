package operate

import (
	"cmp"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"helm.sh/helm/v4/pkg/kube"
	"helm.sh/helm/v4/pkg/release/common"
	release "helm.sh/helm/v4/pkg/release/v1"
	authentication "k8s.io/api/authentication/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/cli-runtime/pkg/resource"
	logins "k8s.io/client-go/kubernetes/typed/authentication/v1"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/way"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/limit"
)

const (
	planLives = 15 * time.Minute
	// Plans that nobody used yet, for one connection.
	maxPlans        = 16
	maxHeld         = 128 << 20 // bytes of the charts in them
	maxObjectFields = 100
	maxPlanFields   = 2000
	// Revisions after the target whose hooks are read.
	maxHookRevisions = 20
	maxHooks         = 100
	maxNotUndone     = 100

	WaitHooks     = "hooks"
	WaitWorkloads = "workloads"
	Leave         = "leave"
	RemoveCreated = "removeCreated"
	// RollBack goes back to the deployed revision when an upgrade fails.
	RollBack = "rollback"
)

// Key names one release of a connection.
type Key = manifests.Key

// Options is what a person decides about a change.
type Options struct {
	// To is the revision of a rollback.
	To int
	// Repair says that the rollback puts back what is deployed, so any other revision is refused.
	Repair          bool
	Wait, OnFailure string
	Timeout         time.Duration
	// Storage chooses a store when both hold a release of the name.
	Storage string
	// Accept are the yeses of the person, as the checks of a plan ask for them. Each names what it was for: the objects by
	// their uids, and the data that goes. It holds for nothing else.
	Accept []string
	// Note is what the new revision says of itself once it is deployed, in place of Helm's own sentence. Everybody who
	// can read the record can read it. It comes with the start, so no plan has one.
	Note string
	// Strategy is what an upgrade does with the values of the release.
	Strategy string
	// New is set for an install.
	New *NewRelease
	// Away is set for an uninstall.
	Away *Away
}

func (o Options) answer() map[string]any {
	if o.Away != nil {
		return map[string]any{"keepHistory": o.Away.KeepHistory, "skipHooks": o.Away.SkipHooks, "timeoutSeconds": int64(o.Timeout / time.Second), "accept": manifests.List(o.Accept)}
	}
	out := map[string]any{"wait": o.Wait, "timeoutSeconds": int64(o.Timeout / time.Second), "onFailure": o.OnFailure, "accept": manifests.List(o.Accept)}
	if o.Strategy != "" {
		out["strategy"] = o.Strategy
	}
	if o.Note != "" {
		out["note"] = o.Note
	}
	if o.New != nil {
		out["createNamespace"], out["skipCrds"] = o.New.CreateNamespace, o.New.SkipDefinitions
		if of := o.New.CopyOf; of != nil {
			out["copyOf"] = map[string]any{"connection": of.Connection, "namespace": of.Namespace, "name": of.Name}
		}
	}
	return out
}

// plan is what a person reviewed. It holds no value but in the revision of an upgrade, which is let go of with the plan
// and at the end of its run: else only digests, names, and the masked answer.
type plan struct {
	id, digest string
	op         *operation
	key        Key
	storage    string
	expires    limit.Limit
	options    Options
	// limit is that of each wait, where the start names none.
	limit time.Duration
	// input is what a run has to bring, to the letter.
	input map[string]any

	// base is the revision that Helm compares with: the newest for a rollback, the deployed one for an upgrade.
	head, target, deployed, base mark
	// newNamespace says that an install makes its namespace, and definitions are those of its crds folder.
	newNamespace bool
	definitions  []*crd
	// next is what an upgrade or an install stores.
	next  *rendered
	size  int // of next, in bytes
	chart chartFacts
	// about is the chart that the release has after this, and of an uninstall the one that goes.
	about    described
	content  [sha256.Size]byte
	onServer bool
	objects  []*object
	hooks    []*hook
	// sends is what may be sent: what was shown.
	sends contents
	// session and who are the opening of the connection and the login that this was made with.
	session, who string
	// other is what the other store holds of the name.
	other besides
	// hooked are the objects that hooks of former runs of this process made: their places and uids.
	hooked map[string]string
	agreed agreement
	// opens leads from an install to its release: the host has it of every other change.
	opens []sdk.ActivityAction
	risks []risk
	lost  loss
	// moved is where an object is applied that the former manifest has at another place, by those places.
	moved map[string]string
	// becomes are objects that a hook replaces before anything is applied.
	becomes []*object
	// adopts says that Helm may write into objects without its marks. The plan looked at each.
	adopts bool
	// undone is what a rollback after a failure deletes.
	undone loss

	// records are all revisions that an uninstall deletes or keeps, the newest first, and history says which.
	records     []mark
	historyOnly bool
	history     string
	// sets are those whose claims stay, and stay the ids of these claims when the plan was made.
	sets []set
	stay []string
}

// result is the revision that the change writes: an uninstall writes the newest one again.
func (p *plan) result() int {
	if p.op == uninstalls {
		return p.head.revision
	}
	return p.head.revision + 1
}

// done says what is true when every step passed.
func (p *plan) done() string {
	revision := " (r" + strconv.Itoa(p.result()) + ")."
	switch {
	case p.historyOnly:
		return "Deleted the history of " + p.key.Name + "."
	case p.op == uninstalls && p.options.Away.KeepHistory:
		return "Uninstalled " + p.key.Name + ". Its history is kept."
	case p.op == uninstalls:
		return "Uninstalled " + p.key.Name + "."
	case p.op == installs:
		return "Installed " + p.chart.title() + " as " + p.key.Name + revision
	case p.op != upgrades:
		return "Rolled back to r" + strconv.Itoa(p.options.To) + revision
	case p.chart.source == FromRelease:
		return "Changed the values of " + p.chart.title() + revision
	}
	return "Upgraded to " + p.chart.title() + revision
}

type hook struct {
	*object
	event    release.HookEvent
	weight   int
	policies []release.HookDeletePolicy
	versus   string
	// was is its name in the revision before, where its template gave it another one.
	was      string
	manifest string
	// held is the uid of what had its name when the plan was made.
	held string
}

// replaces says that a hook takes the place of an object, which another group can serve as well.
func (h *hook) replaces(o *object) bool {
	return o.place() == h.place() || h.held != "" && o.who.uid == h.held
}

func (h *hook) before() bool {
	return h.event == release.HookPreRollback || h.event == release.HookPreUpgrade || h.event == release.HookPreInstall || h.event == release.HookPreDelete
}

// step names the hook in a run: one object can run before and after.
func (h *hook) step() string {
	if h.before() {
		return "before:" + h.id
	}
	return "after:" + h.id
}

type check struct {
	id, state, text string
	blocks          bool
	// insists says that this blocks although it is only not known.
	insists bool
	// anew are the objects that get another name in each plan, so that no yes can hold for them.
	anew []string
	// accept is what a person sends to accept it.
	accept string
	// about is what that yes is for, whatever connection it was given on.
	about          string
	needs, objects []string
	// places are the values that a schema refuses, and line is where the text of them is no YAML.
	places []any
	line   int
	// until is when it passes by itself.
	until time.Time
	// live says that this is about what the cluster has at the moment, which moves all the time. It makes no other plan.
	live bool
	// missing are the ids of what is not in the cluster. grave says that Pods wait for it.
	missing []string
	grave   bool
}

// stops says that nothing can start. What the cluster has at the moment never stops a change, whatever the check says: only
// the cluster knows all that can still come.
func (c check) stops() bool { return c.blocks && !c.live && (c.state == fail || c.insists) }

const (
	pass = "pass"
	fail = "fail"
)

func (c check) answer() map[string]any {
	out := map[string]any{"id": c.id, "title": titles[c.id], "state": c.state, "blocks": c.stops(), "text": c.text, "objects": manifests.List(c.objects)}
	if len(c.needs) != 0 {
		out["needs"] = manifests.List(c.needs)
	}
	if c.accept != "" {
		out["accept"] = c.accept
	}
	if len(c.anew) != 0 {
		out["anew"] = manifests.List(c.anew)
	}
	if c.live {
		out["missing"], out["grave"] = manifests.List(c.missing), c.grave && c.state == fail
	}
	if len(c.places) != 0 {
		out["places"] = c.places
	}
	if c.line != 0 {
		out["line"] = int64(c.line)
	}
	if !c.until.IsZero() {
		out["until"] = stamp(c.until)
	}
	return out
}

type warning struct {
	id, text, detail string
	objects          []string
}

func (w warning) answer() map[string]any {
	return map[string]any{"id": w.id, "title": warningTitles[w.id], "text": w.text, "detail": w.detail, "objects": manifests.List(w.objects)}
}

// work is one planning.
type work struct {
	ctx  context.Context
	from way.Looking
	key  Key
	op   *operation
	Options
	// upgrade is what an upgrade and an install have, and fresh what only an install has.
	upgrade *upgrade
	fresh   *fresh
	reads   *getter
	dry     *lane
	store   store
	stored  []mark
	other   besides
	// accepted is what the question names of the checks that the person accepted.
	accepted []string
	// agreed is set for a rollback after a failure: its yes covers what the upgrade named, and nothing else.
	agreed agreement
	// moved is where an object is applied that the former manifest has at another place, by those places.
	moved map[string]string
	// becomes are objects that a hook replaces before anything is applied.
	becomes []*object
	// adopts says that Helm may write into objects without its marks: each was looked at.
	adopts bool
	// strange are the objects with the name of a hook that nothing proves to be its own.
	strange []*object
	hooked  map[string]string

	head, target, deployed *release.Release
	headMark, targetMark   mark
	deployedMark           mark
	// base is the revision whose objects Helm compares with.
	base             *release.Release
	baseMark         mark
	onServer         bool
	objects          []*object
	hooks            []*hook
	backHooks        []*hook // of the rollback after a failure
	checks           []check
	warnings         []warning
	refused, untried []*object
	// blind are those of untried for which the cluster gave no dry run. The others wait for what this change makes first.
	blind []*object
	// blindHooks are the hooks of which the same is true.
	blindHooks   []*object
	immutable    []*object
	risks        []risk
	lost, undone loss
	// who is a digest of the login that made this.
	who   string
	shape coverage
	sends contents
	// made is the last run of the release, and going the manifest of what an uninstall deletes.
	made  *Run
	going string
	reach *reach
	// seen is what the nodes hold, which plans share for a short time.
	seen *occupied
	// roomFound is how much the nodes have, and how much this asks for.
	roomFound map[string]any
	sets      []set
	stay      []string
}

// within runs f with what a plan may use of the connection, until f returns or ctx ends.
func within(ctx context.Context, from host.Connection, f func(context.Context, way.Looking) error) error {
	return way.Look(ctx, from, func(leased context.Context, access way.Looking) error {
		ctx, cancel := context.WithCancel(ctx)
		defer cancel()
		defer context.AfterFunc(leased, cancel)()
		return f(ctx, access)
	})
}

// unlisted says that a login may not list the records of a store.
type unlisted struct {
	error
	text string
}

func (u unlisted) Unwrap() error { return u.error }

// namesRight answers a review with the right that is missing. For the class of a refusal the host has words of its own, which name none.
func namesRight(err error) error {
	var u unlisted
	if errors.As(err, &u) {
		return refusal("INVALID_REQUEST", "storage", u.text)
	}
	return err
}

// find answers the store that holds a release, what it holds, and what the other store has of the same name.
func find(ctx context.Context, g *getter, key Key, storage string) (in store, stored []mark, other besides, err error) {
	stores, err := newStores(g)
	if err != nil {
		return store{}, nil, besides{}, err
	}
	held, failures := make([][]mark, len(stores)), make([]error, len(stores))
	use := -1
	var refused error
	for i, s := range stores {
		held[i], failures[i] = s.marks(ctx, key.Name)
		if apierrors.IsForbidden(failures[i]) {
			failures[i] = unlisted{failures[i], "This login may not list " + s.resource() + " in " + key.Namespace + "."}
		}
		if storage != "" && storage != s.kind {
			continue
		}
		refused = cmp.Or(refused, failures[i])
		if len(held[i]) == 0 {
			continue
		}
		if use >= 0 {
			return store{}, nil, besides{}, invalid("storage", "Secrets and ConfigMaps both hold a release of this name. Choose one.")
		}
		use = i
	}
	if use < 0 {
		return store{}, nil, besides{}, cmp.Or(refused, sdk.NewError("NOT_FOUND", "The requested Helm release was not found."))
	}
	other, err = besidesOf(stores[1-use], held[1-use], failures[1-use])
	return stores[use], held[use], other, err
}

// refusal is an error whose sentence a page can print: the host replaces every other text by one for its code.
func refusal(code, field, text string) error {
	return &sdk.ResourceOperationError{Code: code, Message: text, Fields: map[string]string{"/" + field: manifests.Clip(text, 200)}}
}

func invalid(field, text string) error { return refusal("INVALID_INPUT", field, text) }

// Plan answers what a rollback would do, and changes nothing.
func (o *Operations) Plan(ctx context.Context, from host.Connection, key Key, options Options) (answer map[string]any, err error) {
	return o.plan(ctx, from, &work{key: key, op: rollbacks, Options: options, made: o.Run(key)})
}

func (o *Operations) plan(ctx context.Context, from host.Connection, w *work) (answer map[string]any, err error) {
	err = within(ctx, from, func(ctx context.Context, access way.Looking) error {
		w.ctx, w.from, w.seen = ctx, access, &o.occupied
		if err := w.do(o.running(w.key)); err != nil {
			return namesRight(err)
		}
		var p *plan
		p, answer = o.keep(w)
		p.about = w.about()
		p.about.Icon, p.about.Sources = from.Look(p.about.Icon, p.about.Sources)
		if p.input != nil {
			o.remember(p)
		}
		return nil
	})
	return answer, err
}

// do makes a plan of the work, but for its answer. running says that another change of the release is at work.
func (w *work) do(running bool) error {
	if err := w.open(); err != nil {
		return err
	}
	defer context.AfterFunc(w.ctx, func() { w.dry.close(w.ctx.Err()) })()
	if err := w.look(running); err != nil {
		return err
	}
	return w.ctx.Err()
}

func (w *work) open() (err error) {
	w.dry = newLane(w.ctx, w.from, w.key.Namespace)
	w.reads = w.dry.plain
	if w.hooked == nil {
		w.hooked = hookedHere(w.made)
	}
	if w.op == installs {
		return w.openNew()
	}
	w.store, w.stored, w.other, err = find(w.ctx, w.reads, w.key, w.Storage)
	if err != nil {
		return err
	}
	w.headMark = w.stored[0]
	if w.op == rollbacks {
		at := slices.IndexFunc(w.stored, func(m mark) bool { return m.revision == w.To })
		if at < 0 {
			return sdk.NewError("NOT_FOUND", "Helm no longer stores this revision.")
		}
		w.targetMark = w.stored[at]
	}
	if at := slices.IndexFunc(w.stored, func(m mark) bool { return m.status == common.StatusDeployed.String() }); at >= 0 {
		w.deployedMark = w.stored[at]
	}
	for _, r := range []struct {
		mark mark
		to   **release.Release
	}{{w.headMark, &w.head}, {w.targetMark, &w.target}, {w.deployedMark, &w.deployed}} {
		if r.mark.name == "" {
			continue
		}
		if r.mark.name == w.headMark.name && r.to != &w.head { // It is the same record.
			*r.to = w.head
			continue
		}
		if *r.to, err = w.store.read(w.ctx, r.mark); err != nil && !errors.Is(err, errUnreadable) {
			return err
		}
	}
	w.base, w.baseMark = w.head, w.headMark
	if w.op == upgrades && w.deployedMark.name != "" {
		w.base, w.baseMark = w.deployed, w.deployedMark
	}
	if w.who, err = whoami(w.ctx, w.reads); err != nil {
		return err
	}
	for _, r := range []*release.Release{w.head, w.base, w.target} {
		if r == nil {
			continue
		}
		if err := w.fits(r); err != nil {
			return err
		}
		if r.Namespace != w.key.Namespace && r.Namespace != "" {
			return sdk.NewError("UNSUPPORTED", "The records of this release are not in the namespace that it is installed in, as Flux keeps them. Change it where it is declared.")
		}
	}
	return nil
}

// fits refuses a revision that would make an answer without an end.
func (w *work) fits(r *release.Release) error {
	if len(hooksFor(r, w.op.pre))+len(hooksFor(r, w.op.post)) > maxHooks {
		return sdk.NewError("RESOURCE_LIMIT", "Revision "+strconv.Itoa(r.Version)+" runs more than "+strconv.Itoa(maxHooks)+" hooks in "+w.op.a+". Use the Helm client.")
	}
	return nil
}

// fits refuses what has too many objects. An object that both revisions have is one.
func fits(what string, objects int) error {
	if objects <= manifests.MaxObjects {
		return nil
	}
	return sdk.NewError("RESOURCE_LIMIT", fmt.Sprintf("This %s has %d objects, and Omniview takes at most %d. Use the Helm client.", what, objects, manifests.MaxObjects))
}

func tooLong(info *resource.Info) bool { return len(info.Name) > 253 || len(info.Namespace) > 63 }

// whoami answers a digest of the login: the API server's name for the person, and the groups. Nobody can make the name
// out of it. An API server that does not say it answers nothing, and then the session alone tells two logins apart.
func whoami(ctx context.Context, g *getter) (string, error) {
	client, err := logins.NewForConfigAndClient(g.config, g.client)
	if err != nil {
		return "", err
	}
	answer, err := client.SelfSubjectReviews().Create(ctx, &authentication.SelfSubjectReview{}, metav1.CreateOptions{})
	if apierrors.IsNotFound(err) || apierrors.IsForbidden(err) || apierrors.IsMethodNotSupported(err) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	info := answer.Status.UserInfo
	slices.Sort(info.Groups)
	// The rest of it can name one token, which changes while the person stays the same.
	return loginOf.sum([]any{info.Username, info.UID, info.Groups}), nil
}

// loginOf has the secret of the digests of logins, which no plan shows.
var loginOf = New()

func (w *work) say(c check) { w.checks = append(w.checks, c) }

func (w *work) look(running bool) error {
	if w.op == installs {
		return w.lookNew(running)
	}
	if w.op == uninstalls {
		return w.lookAway(running)
	}
	w.records(running)
	if w.op == upgrades && w.head != nil && w.base != nil {
		if err := w.compose(); err != nil {
			return err
		}
	}
	if w.head == nil || w.base == nil || w.target == nil {
		return nil // Nothing more is known, and a check says why.
	}
	w.onServer = w.target.ApplyMethod == string(release.ApplyMethodServerSideApply)
	former, target, ok, err := w.built()
	if err != nil || !ok {
		return err
	}
	if err := fits("change", len(target)+len(former.Difference(target))); err != nil {
		return err
	}
	if slices.ContainsFunc(slices.Concat(former, target), tooLong) {
		return sdk.NewError("RESOURCE_LIMIT", "This release has an object with a longer name than Kubernetes takes.")
	}
	if err := w.compare(former, target); err != nil {
		return err
	}
	w.judge()
	var asked *starting
	if w.op == upgrades {
		if asked, err = w.asksWhatPodsNeed(); err != nil {
			return err
		}
		defer asked.leaves()
	}
	if err := w.plannedHooks(); err != nil {
		return err
	}
	if err := w.goesBack(); err != nil {
		return err
	}
	w.saysHookObjects()
	if err := w.access(); err != nil {
		return err
	}
	w.recordFits()
	if err := w.data(); err != nil {
		return err
	}
	w.reaches()
	w.warn()
	w.warnOfReach()
	if w.op == upgrades {
		if err := w.beside(); err != nil {
			return err
		}
		asked.tells(w)
	}
	return nil
}

func (w *work) records(running bool) {
	record := check{id: "record", state: pass, blocks: true, text: "Revision " + strconv.Itoa(w.headMark.revision) + " is the newest one."}
	if w.head == nil {
		record.state, record.text = fail, "The record of revision "+strconv.Itoa(w.headMark.revision)+" cannot be read. Helm would pass it over and use an older one."
	}
	w.say(record)
	busy := check{id: "pending", state: pass, blocks: true, text: "No Helm operation is without a result."}
	switch {
	case running:
		busy.state, busy.text = fail, "Omniview changes this release now. Stop that run first, or wait until it ends."
	case pending(w.headMark.status):
		busy.state, busy.text = fail, "Revision "+strconv.Itoa(w.headMark.revision)+" is "+w.headMark.status+": an operation runs, or it ended without a result."
	}
	w.say(busy)
	w.saysOther()
	if w.op == upgrades {
		w.start()
		return
	}
	target := check{id: "target", state: pass, blocks: true, text: "Revision " + strconv.Itoa(w.To) + " is stored, and it was deployed."}
	switch {
	case w.target == nil:
		target.state, target.text = fail, "The record of revision "+strconv.Itoa(w.To)+" cannot be read."
	case w.Repair && w.targetMark.revision != w.deployedMark.revision:
		target.state, target.text = fail, "Revision "+strconv.Itoa(w.To)+" is not deployed any more, so there is nothing to repair."
	case w.targetMark.status != common.StatusDeployed.String() && w.targetMark.status != common.StatusSuperseded.String():
		target.state, target.text = fail, "Revision "+strconv.Itoa(w.To)+" was never deployed. Its record says "+manifests.Clip(w.targetMark.status, 40)+"."
	}
	w.say(target)
}

// plainShapes says whether everything that these revisions send can be shown, before anybody builds it.
func (w *work) plainShapes(of ...*release.Release) bool {
	w.sends = make(contents)
	for i, r := range of {
		all := show(r.Manifest)
		w.shape.odd, w.shape.large = w.shape.odd || all.odd, cmp.Or(w.shape.large, all.large)
		if i != len(of)-1 { // Only the last one is sent, and runs its hooks.
			continue
		}
		if w.op != uninstalls {
			w.shape.large = cmp.Or(w.shape.large, all.unsendable())
		}
		for _, h := range slices.Concat(hooksFor(r, w.op.pre), hooksFor(r, w.op.post)) {
			it := show(h.Manifest)
			w.shape.odd, w.shape.large = w.shape.odd || it.odd || it.large == "" && len(it.entries) != 1, cmp.Or(w.shape.large, it.large, it.unsendable())
		}
	}
	if w.shape.odd || w.shape.large != "" {
		w.say(w.shape.check())
		return false
	}
	return true
}

// covered compares what the client read of a manifest with what is shown of it.
func (w *work) covered(manifest string, infos kube.ResourceList) bool {
	if hidden := show(manifest).covers(infos, w.key, w.sends); hidden != "" && w.shape.hidden == "" {
		w.shape.hidden = hidden
	}
	return w.shape.hidden == ""
}

// built has Helm read both manifests. Helm does so after it stored the new record, so whatever fails here would leave
// the release pending.
func (w *work) built() (former, target kube.ResourceList, ok bool, err error) {
	if !w.plainShapes(w.base, w.target) {
		return nil, nil, false, nil
	}
	mapper, err := w.dry.getter.ToRESTMapper()
	if err != nil {
		return nil, nil, false, err
	}
	served := check{id: "served", state: pass, blocks: true, text: "The cluster serves every API version of both revisions."}
	var missing []string
	for _, r := range []*release.Release{w.base, w.target} {
		_, entries := idsOf(r.Manifest, w.key.Namespace)
		for _, e := range entries {
			kind := gvkOf(e.APIVersion, e.Kind)
			if _, err := mapper.RESTMapping(kind.GroupKind(), kind.Version); err != nil {
				if !noMatch(err) {
					return nil, nil, false, err
				}
				if name := e.APIVersion + " " + e.Kind; !slices.Contains(missing, name) {
					missing = append(missing, name)
				}
				served.objects = append(served.objects, e.ID())
			}
		}
	}
	if len(missing) != 0 {
		served.state, served.text = fail, "The cluster does not serve "+list(missing)+". Helm has to read both manifests, so it cannot do "+w.op.a+"."
		if w.op == upgrades && len(w.upgrade.crds) != 0 {
			served.text += " Helm does not install the definitions in the crds folder of the chart in an upgrade."
		}
		w.say(served)
		return nil, nil, false, nil
	}
	for _, r := range []struct {
		of     *release.Release
		to     *kube.ResourceList
		strict bool // Helm has an upgrade refuse an object that the cluster would only take with a warning.
	}{{w.base, &former, false}, {w.target, &target, w.op == upgrades}} {
		if *r.to, err = build(w.dry.client, r.of.Manifest, r.strict); err != nil {
			if told := explain(err, "it"); told.away && !strings.Contains(err.Error(), "error parsing") && !strings.Contains(err.Error(), "unable to decode") {
				return nil, nil, false, err
			}
			served.state, served.text = fail, "Helm cannot read the manifest of revision "+strconv.Itoa(r.of.Version)+"."
			w.say(served)
			return nil, nil, false, nil
		}
		if !w.covered(r.of.Manifest, *r.to) {
			w.say(w.shape.check())
			return nil, nil, false, nil
		}
	}
	w.say(served)
	return former, target, true, nil
}

func (w *work) compare(former, target kube.ResourceList) error {
	was, _ := idsOf(w.base.Manifest, w.key.Namespace)
	will, _ := idsOf(w.target.Manifest, w.key.Namespace)
	stated := make(map[*object]map[string]any) // by the former manifest
	for _, info := range target {
		it := will.of(info)
		before := former.Get(info)
		o := &object{Object: objectOf(info), id: it.id, gvr: info.Mapping.Resource, target: info, former: before}
		if before != nil {
			stated[o] = was.of(before).fields
		}
		w.objects = append(w.objects, o)
	}
	early := w.earlyHooks()
	for _, info := range former.Difference(target) {
		it := was.of(info)
		o := &object{Object: objectOf(info), id: it.id, gvr: info.Mapping.Resource, former: info}
		if _, takes := early[o.place()]; takes { // The hook takes its place before anything is applied, and deleting it afterwards would delete the hook's.
			w.becomes = append(w.becomes, o)
			continue
		}
		stated[o] = it.fields
		w.objects = append(w.objects, o)
	}
	lives := make(map[*object]map[string]any, len(w.objects))
	missing := make(map[*object]told)
	var mu sync.Mutex
	if err := each(w.ctx, len(w.objects), func(i int) {
		o := w.objects[i]
		info := o.target
		if info == nil {
			info = o.former
		}
		if o.target != nil {
			w.dry.holds(pathOf(info))
		}
		live, err := read(info)
		mu.Lock()
		defer mu.Unlock()
		if lives[o] = live; err != nil && !apierrors.IsNotFound(err) {
			missing[o] = explain(err, w.where(o))
		}
	}); err != nil {
		return err
	}
	w.sameObjects(lives, stated)
	w.objects = slices.DeleteFunc(w.objects, func(o *object) bool { // The hook can name it by another group.
		o.who = identityOf(lives[o])
		takes := o.target == nil && slices.Contains(slices.Collect(maps.Values(early)), o.who.uid) && o.who.uid != ""
		if takes {
			w.becomes = append(w.becomes, o)
		}
		return takes
	})
	defer w.dry.letsAll() // Also of what is not tried.
	afters := make([]map[string]any, len(w.objects))
	repairs, scalers := w.op == rollbacks && w.To == w.deployedMark.revision, &scalers{w: w}
	refusals := make([]told, len(w.objects))
	if err := each(w.ctx, len(w.objects), func(i int) {
		o := w.objects[i]
		live := lives[o]
		o.declared = shapeOf(stated[o], will.fieldsOf(o.target))
		if _, unread := missing[o]; unread {
			o.action = unknown
			return
		}
		kind := o.former
		if o.target != nil {
			kind = o.target
		}
		o.declared.status = o.declared.fields["status"] != nil && w.keepsStatus(kind.Mapping.GroupVersionKind)
		o.is, o.exists, o.live, o.who = live, live != nil, o.declared.seen(live), identityOf(live)
		if o.target == nil {
			switch {
			case live == nil:
				o.action = gone
			case notOwn(live, w.key) != "":
				o.action, o.reason = notOurs, notOwn(live, w.key)
			case kept(live):
				o.action = keep
			default:
				o.action = remove
			}
			return
		}
		marked(o.target, w.key.Name, w.key.Namespace)
		var before map[string]any
		if o.former != nil {
			before = w.own(o.former, manifests.Normal(stated[o]))
		}
		wanted, err := plain(o.target.Object)
		if err != nil {
			wanted = will.of(o.target).fields
		}
		from := o.former
		if from == nil && live != nil && w.op == upgrades {
			// An upgrade compares an object that only the new manifest has with that manifest, and a rollback with what is live.
			from = as(o.target, o.target.Object.DeepCopyObject())
		}
		after, err := w.dry.tryFirst(from, o.target, updateOptions(w.onServer, w.takesFields()))
		if o.tried = err == nil; !o.tried {
			refusals[i] = explain(err, w.where(o))
			after, _ = guess(w.own(o.target, live), before, w.own(o.target, manifests.Normal(wanted))).(map[string]any)
		}
		afters[i] = w.own(o.target, after)
		o.after, o.before = afters[i], w.statable(o, before)
		switch {
		case live == nil:
			o.action = create
		// A server that refuses because another program holds a field says by that that the field would change.
		case equal(w.own(o.target, live), afters[i]) && !apierrors.HasStatusCause(err, metav1.CauseTypeFieldManagerConflict):
			o.action = same
		default:
			o.action = change
		}
		switch {
		case !repairs || live == nil:
		case o.tried:
			w.staysOf(o, will.of(o.target).fields, scalers)
		default:
			o.unseen = !equal(w.own(o.target, live), w.stated(o.target, will.of(o.target).fields))
		}
	}); err != nil {
		return err
	}
	left := maxPlanFields
	var missed []*object
	var needs []string
	away := false
	for i, o := range w.objects {
		if o.action == unknown {
			o.reason = missing[o].text
			away = away || missing[o].away
			missed = append(missed, o)
			if missing[o].denied {
				needs = append(needs, "get "+w.where(o))
			}
			continue
		}
		if o.target != nil && !o.tried {
			o.reason = refusals[i].text
			switch {
			case refusals[i].untried:
				w.notTried(o, refusals[i])
			case refusals[i].immutable:
				w.immutable = append(w.immutable, o)
			default:
				w.refused = append(w.refused, o)
			}
		}
		if o.is == nil || o.target == nil {
			continue
		}
		o.scaled = scalers.after(o, afters[i])
		o.fields = manifests.NewThreeList(maxObjectFields, &left)
		manifests.Masker{}.CompareThree(&o.fields, o.Object, o.before, w.own(o.target, o.is), afters[i])
		// What storing the deployed revision again changes was changed in the cluster, also where it only had more.
		o.fields.Drifted = o.fields.Drifted || repairs && o.action == change
		if c := o.beside; c != nil {
			o.stays = manifests.NewThreeList(maxObjectFields, &left)
			c.settle()
			manifests.Masker{}.CompareAdded(&o.stays, &o.fields, o.Object, c.stated, c.after, c.alone, manifests.WritersOf(o.is), c.byCluster)
		}
	}
	if away {
		return sdk.NewError("UNAVAILABLE", "The cluster did not answer for every object of the release.")
	}
	reads := check{id: "read", state: pass, blocks: true, text: "Every object can be read."}
	if len(missed) != 0 {
		reads.state, reads.text, reads.needs, reads.objects = fail, "Cannot read "+list(names(missed))+". Helm reads each object before it changes it.", needs, idsFrom(missed)
	}
	w.say(reads)
	return nil
}

// statable is what a manifest states without what the API server does not keep, such as a field that the definition of a kind does not
// know: nobody took that away. Only of a kind that is not built in a manifest can hold such a thing here, and the server says it.
func (w *work) statable(o *object, before map[string]any) map[string]any {
	if before == nil || o.is == nil || compiledIn(o.former.Mapping.GroupVersionKind) || manifests.Holds(w.own(o.former, o.is), before) {
		return before
	}
	c := &compared{Object: o.Object, info: o.former, stated: w.stated(o.former, before), is: o.is}
	alone, err := w.alone(c, o.is)
	if err != nil {
		return before
	}
	out, _ := manifests.Only(before, alone).(map[string]any)
	return out
}

// earlyHooks are the places of the hooks that run before anything is applied, with the uid of what is there.
func (w *work) earlyHooks() map[string]string {
	out := make(map[string]string)
	for _, h := range hooksFor(w.target, w.op.pre) {
		if infos, err := build(w.dry.client, h.Manifest, false); err == nil && len(infos) == 1 { // Else a check of the hooks refuses it.
			live, _ := read(infos[0]) // The check of the hooks says why there is no answer.
			out[placeOf(infos[0])] = identityOf(live).uid
		}
	}
	return out
}

// sameObjects joins what is one object in the cluster: it can be served by two API groups, and a revision can name it by
// another one than the revision before. Helm takes that for two, and deletes the one that it has just applied.
func (w *work) sameObjects(lives, stated map[*object]map[string]any) {
	kept := make(map[string]*object)
	for _, o := range w.objects {
		if uid := identityOf(lives[o]).uid; o.target != nil && uid != "" {
			kept[uid] = o
		}
	}
	w.moved = make(map[string]string)
	w.objects = slices.DeleteFunc(w.objects, func(o *object) bool {
		uid := identityOf(lives[o]).uid
		to := kept[uid]
		if o.target != nil || uid == "" || to == nil {
			return false
		}
		w.moved[o.place()] = to.place()
		if to.former == nil {
			fields := maps.Clone(stated[o])
			fields["apiVersion"], fields["kind"] = to.APIVersion, to.Kind
			to.former, stated[to] = as(to.target, o.former.Object), fields
		}
		return true
	})
}

// as is an object at the place of another one.
func as(at *resource.Info, object runtime.Object) *resource.Info {
	return &resource.Info{Client: at.Client, Mapping: at.Mapping, Namespace: at.Namespace, Name: at.Name, Object: object}
}

// where names the kind and the place of an object as a permission does.
func (w *work) where(o *object) string { return whereIs(o) }

func whereIs(o *object) string {
	out := o.gvr.GroupResource().String()
	if o.Namespace != "" {
		out += " in " + o.Namespace
	}
	return out
}

func (w *work) judge() {
	var others, foreign, unmarked []*object
	owners := make(map[string]bool)
	managers := make(map[string][]string)
	// A rollback after a failure writes into what the upgrade leaves, because the former revision has it.
	back := w.op == upgrades && w.OnFailure == RollBack && w.deployed != nil
	for _, o := range w.objects {
		if o.is == nil || o.action == keep || o.action == notOurs && !back {
			continue
		}
		if m := manager(o.is); m != "" {
			managers[m] = append(managers[m], o.id)
		}
		other, unowned := owner(o.is, w.key.Name, w.key.Namespace)
		switch {
		case other != "":
			others = append(others, o)
			owners[other] = true
		case notOwn(o.is, w.key) == "":
		case o.former == nil && unowned && w.provesHook(&hook{object: o}): // It was a hook, and Helm replaces that without a question.
			w.adopts = true
		// Helm asks for the marks of an object that only the new manifest has, and an upgrade of it for the label as well.
		case o.former == nil && (unowned || w.op == upgrades) && !w.agreed.has("unmarked", o):
			foreign = append(foreign, o)
		default:
			unmarked = append(unmarked, o)
		}
	}
	mine := check{id: "ownership", state: pass, blocks: true, text: "No object belongs to another release."}
	switch {
	case len(others) != 0:
		of := manifests.SortedNames(anyMap(owners))
		mine.state, mine.objects = fail, idsFrom(others)
		mine.text = list(names(others)) + " belongs to release " + list(of) + ". Helm would take it over or delete it without a question."
		if len(others) > 1 {
			mine.text = strings.Replace(mine.text, " belongs to release ", " belong to release ", 1)
		}
	case len(foreign) != 0:
		mine.state, mine.objects = fail, idsFrom(foreign)
		mine.text = list(names(foreign)) + number(len(foreign), " exists and has no mark of this release. Helm would take it over without a question.", " exist and have no mark of this release. Helm would take them over without a question.")
	}
	w.say(mine)
	w.saysUnmarked(unmarked)
	w.sayManagers(managers, "It can replace this change. Change the release where it is declared.")
	w.saysOfDry()
}

func (w *work) sayManagers(managers map[string][]string, detail string) {
	tool := check{id: "manager", state: pass, text: "No marks of Flux or Argo CD were found."}
	if len(managers) != 0 {
		for _, name := range manifests.SortedNames(anyMap(managers)) {
			tool.objects = append(tool.objects, managers[name]...)
		}
		by := strings.Join(manifests.SortedNames(anyMap(managers)), " and ")
		tool.state, tool.text = fail, "Marks of "+by+" were found."
		w.warnings = append(w.warnings, warning{"gitops", by + " manages this release", detail, tool.objects})
		var parts []string
		for _, name := range manifests.SortedNames(anyMap(managers)) {
			of := which(w.objects, func(o *object) bool { return slices.Contains(managers[name], o.id) })
			parts = append(parts, name+" manages "+strings.Join(names(of), ", ")) // A yes names them all.
		}
		w.needsYes(&tool, strings.Join(parts, ", "))
	}
	w.say(tool)
}

// saysUnmarked asks for a yes to what the stored manifest names and what has no mark of the release any more.
func (w *work) saysUnmarked(of []*object) {
	c := check{id: "unmarked", state: pass, blocks: true, text: "Every object that changes has the marks of this release."}
	if len(of) != 0 {
		w.adopts = true
		c.state, c.objects = fail, idsFrom(of)
		c.text = list(names(of)) + number(len(of),
			" has no marks of this release, though a revision names it. Somebody took them away or made it. This would write into it and mark it.",
			" have no marks of this release, though a revision names them. Somebody took these away or made the objects. This would write into them and mark them.")
		w.needsYes(&c, "Takes over "+strings.Join(names(of), ", "))
	}
	w.say(c)
}

func (w *work) saysOfDry() {
	dry := check{id: "dryRun", state: pass, blocks: true, text: "The API server accepted a dry run of every change."}
	fixed := check{id: "immutable", state: pass, blocks: true, text: "No field that cannot change would change."}
	if len(w.untried) != 0 {
		dry.state, dry.text, dry.objects = unknown, "The API server did not try "+list(names(w.untried))+".", idsFrom(w.untried)
		fixed.state, fixed.text, fixed.objects = unknown, "Nobody could check whether "+list(names(w.untried))+" can change in place.", dry.objects
	}
	w.refusedBy(&dry)
	w.asksOfDry(&dry)
	if len(w.immutable) != 0 {
		fixed.state, fixed.text, fixed.objects = fail, list(names(w.immutable))+" cannot be changed in place. "+number(len(w.immutable), "It has", "They have")+" to be deleted and made again.", idsFrom(w.immutable)
	}
	w.say(dry)
	w.say(fixed)
}

func (w *work) notTried(o *object, why told) {
	w.untried = append(w.untried, o)
	if !why.own {
		w.blind = append(w.blind, o)
	}
}

// asksOfDry asks for a yes to what nobody could try. The rollback after a failure needs none: it is what the person chose
// for the case that something goes wrong.
func (w *work) asksOfDry(dry *check) {
	if len(w.blind) != 0 && len(w.refused) == 0 && w.agreed == nil {
		w.needsYes(dry, "No dry run of "+strings.Join(names(w.blind), ", "))
	}
}

// asksOfHooks asks the same of the hooks.
func (w *work) asksOfHooks(state *check) {
	if len(w.blindHooks) != 0 && state.state != fail && w.agreed == nil {
		state.objects = idsFrom(w.blindHooks)
		w.needsYes(state, "Runs without a dry run "+strings.Join(names(w.blindHooks), ", "))
	}
}

func (w *work) blindHook(h *hook) {
	if !slices.ContainsFunc(w.blindHooks, func(o *object) bool { return o.id == h.id }) {
		w.blindHooks = append(w.blindHooks, h.object)
	}
}

// triesBeside asks for a dry run of a hook whose name is taken, under another name. Only that the cluster gives none counts:
// what it says of another name can be wrong for this one.
func (w *work) triesBeside(h *hook) {
	body, ok := h.target.Object.DeepCopyObject().(*unstructured.Unstructured)
	if !ok {
		return
	}
	it := *h.target
	it.Name = strings.TrimRight(h.Name[:min(len(h.Name), 50)], "-.") + "-dry-run"
	body.SetName(it.Name)
	it.Object = body
	if _, err := w.dry.client.Create(kube.ResourceList{&it}, kube.ClientCreateOptionServerSideApply(w.onServer, false)); err != nil && explain(err, whereIs(h.object)).untried {
		w.blindHook(h)
	}
}

// refusedBy has the check of the dry run name what was refused.
func (w *work) refusedBy(dry *check) {
	if len(w.refused) == 0 {
		return
	}
	dry.state, dry.text, dry.objects = fail, "The API server refuses "+list(names(w.refused))+".", idsFrom(w.refused)
	for _, o := range w.refused {
		if strings.HasPrefix(o.reason, "This login may not ") {
			dry.needs = append(dry.needs, strings.TrimSuffix(strings.TrimPrefix(o.reason, "This login may not "), "."))
		}
	}
	slices.Sort(dry.needs)
	dry.needs = slices.Compact(dry.needs)
}

func anyMap[T any](in map[string]T) map[string]any {
	out := make(map[string]any, len(in))
	for name := range in {
		out[name] = nil
	}
	return out
}

func hooksFor(r *release.Release, event release.HookEvent) []*release.Hook {
	var out []*release.Hook
	for _, h := range r.Hooks {
		if slices.Contains(h.Events, event) {
			out = append(out, h)
		}
	}
	slices.SortStableFunc(out, func(a, b *release.Hook) int {
		return cmp.Or(cmp.Compare(a.Weight, b.Weight), cmp.Compare(a.Name, b.Name))
	})
	return out
}

// hooksOf are the hooks of a revision as they are told apart, in their order.
func hooksOf(r *release.Release) []manifests.Hook {
	out := make([]manifests.Hook, len(r.Hooks))
	for i, h := range r.Hooks {
		events := make([]string, len(h.Events))
		for at, event := range h.Events {
			events[at] = event.String()
		}
		out[i] = manifests.NewHook(h.Kind, h.Name, h.Path, events, h.Manifest)
	}
	return out
}

func (w *work) plannedHooks() error {
	state := check{id: "hooks", state: pass, blocks: true, text: "No hooks run."}
	former, renamed := make(map[string]string), make(map[*release.Hook]*release.Hook)
	for _, h := range w.base.Hooks {
		former[h.Kind+"/"+h.Name] = strings.TrimSpace(h.Manifest)
	}
	then, now := hooksOf(w.base), hooksOf(w.target)
	for is, was := range manifests.Renamed(then, now) {
		renamed[w.target.Hooks[is]] = w.base.Hooks[was]
	}
	untried := 0
	for _, event := range []release.HookEvent{w.op.pre, w.op.post} {
		for _, h := range hooksFor(w.target, event) {
			times := 0
			for _, e := range h.Events {
				if e == event {
					times++
				}
			}
			if times > 1 {
				state.state = fail
				state.text = "The hook " + manifests.Clip(h.Kind+"/"+h.Name, 200) + " names one event more than once. Helm would run it that often."
				continue
			}
			infos, err := build(w.dry.client, h.Manifest, true)
			if err != nil || len(infos) != 1 || tooLong(infos[0]) {
				state.state = fail
				state.text = "The hook " + manifests.Clip(h.Kind+"/"+h.Name, 200) + " is no object that the cluster accepts."
				continue
			}
			info := infos[0]
			if !w.covered(h.Manifest, infos) {
				continue
			}
			found, _ := idsOf(h.Manifest, w.key.Namespace)
			it := &hook{object: &object{Object: objectOf(info), id: found.of(info).id, gvr: info.Mapping.Resource, target: info}, event: event, weight: h.Weight, policies: h.DeletePolicies, versus: "same", manifest: h.Manifest}
			if w.op == uninstalls && slices.ContainsFunc(w.objects, func(o *object) bool { return o.place() == it.place() }) {
				state.state, state.text = fail, it.name()+" is a hook and an object of the release as well."
				w.hooks = append(w.hooks, it)
				continue
			}
			if it.isNamespace() {
				state.state, state.text = fail, it.name()+namespaceHook
				w.hooks = append(w.hooks, it)
				continue
			}
			if was := renamed[h]; was != nil {
				if it.was = was.Name; manifests.NewHook(h.Kind, h.Name, "", nil, h.Manifest).Body != manifests.NewHook(was.Kind, was.Name, "", nil, was.Manifest).Body {
					it.versus = "changed"
				}
			} else if before, ok := former[h.Kind+"/"+h.Name]; !ok {
				it.versus = "new"
			} else if before != strings.TrimSpace(h.Manifest) {
				it.versus = "changed"
			}
			live, err := read(info)
			switch {
			case event == w.op.post && slices.ContainsFunc(w.objects, func(o *object) bool { return o.place() == it.place() && o.action == remove }):
				untried++ // The object is deleted first, and the hook makes its own then.
				it.held = identityOf(live).uid
				w.triesBeside(it)
			case err == nil:
				it.exists, it.is, it.who = true, live, identityOf(live)
				it.held = it.who.uid
				untried++
				other, _ := owner(live, w.key.Name, w.key.Namespace)
				switch tool := manager(live); {
				case other != "":
					state.state, state.text = fail, it.name()+" belongs to release "+other+". The hook would replace it."
				case tool != "":
					state.state, state.text = fail, it.name()+" exists and "+tool+" manages it. The hook would replace it."
				// Helm never deletes a definition, so it cannot make this one again.
				case it.Kind == definition || len(h.DeletePolicies) != 0 && !slices.Contains(h.DeletePolicies, release.HookBeforeHookCreation):
					state.state, state.text = fail, it.name()+" exists, and Helm does not remove it first. The hook would fail."
				case slices.ContainsFunc(w.becomes, it.replaces) && notOwn(live, w.key) == "": // Its own object.
				case !w.provesHook(it):
					w.strangeHook(it)
				}
				w.triesBeside(it)
			case apierrors.IsNotFound(err):
				if _, err := w.dry.client.Create(kube.ResourceList{info}, kube.ClientCreateOptionServerSideApply(w.onServer, false)); err != nil {
					if told := explain(err, whereIs(it.object)); told.untried {
						untried++
						w.blindHook(it)
					} else {
						state.state, state.text = fail, "The hook "+it.name()+" is refused. "+told.text
						state.objects = append(state.objects, it.id)
					}
				}
			default:
				untried++
				w.blindHook(it)
			}
			w.hooks = append(w.hooks, it)
		}
	}
	if n := len(w.hooks); n != 0 && state.state == pass {
		state.text = "The cluster accepts " + count(n, "hook") + ". None ran."
		if untried != 0 {
			state.state, state.text = unknown, count(untried, "hook")+" could not be tried. None ran."
		}
	}
	w.asksOfHooks(&state)
	w.say(state)
	w.say(w.shape.check())
	return w.ctx.Err()
}

const namespaceHook = " is a hook. Helm deletes the object of a hook, and all in the namespace with it."

func (h *hook) isNamespace() bool { return h.Kind == "Namespace" && h.APIVersion == "v1" }

// recordFits has the API server say whether it takes the new record: its size, quotas and permissions.
func (w *work) recordFits() {
	next := *w.target
	info := *w.target.Info
	info.Status = w.op.pending
	if w.op == rollbacks {
		info.Description = "Rollback to " + strconv.Itoa(w.To)
	}
	next.Info, next.Version, next.Labels = &info, w.headMark.revision+1, nil
	state := check{id: "storage", state: pass, blocks: true, text: "The new record can be stored in a " + map[string]string{inSecrets: "Secret", inConfigMaps: "ConfigMap"}[w.store.kind] + "."}
	if err := w.store.tries(&revisions{seen: make(map[string]string)}).Create(keyOf(w.key.Name, next.Version), &next); err != nil {
		told := explain(err, w.store.resource()+" in "+w.key.Namespace)
		if state.state, state.text = fail, "The new record cannot be stored. "+told.text; told.untried {
			state.state, state.text = unknown, "Nobody could try to store the new record. "+told.text
		}
		if told.denied {
			state.needs = []string{"create " + w.store.resource() + " in " + w.key.Namespace}
		}
	}
	w.say(state)
}

func (w *work) warn() {
	w.warnOfData()
	if left := which(w.objects, func(o *object) bool { return o.action == notOurs }); len(left) != 0 {
		w.warnings = append(w.warnings, warning{"notOurs", "Leaves " + list(names(left)), "It is there and does not belong to this release.", idsFrom(left)})
	}
	if drifted := which(w.objects, func(o *object) bool { return o.fields.Drifted }); len(drifted) != 0 {
		w.warnings = append(w.warnings, warning{"drift", list(names(drifted)) + " changed since revision " + strconv.Itoa(w.baseMark.revision), "The live object is not what Helm stored. Who changed it is not recorded.", idsFrom(drifted)})
	}
	if left := which(w.objects, (*object).leaves); len(left) != 0 {
		w.warnings = append(w.warnings, warning{"added", "Leaves what others put into " + list(names(left)), "Helm did not store it, or it does not see the change, so a rollback leaves it. Edit the object to remove it.", idsFrom(left)})
	}
	if unsure := which(w.objects, func(o *object) bool { return o.stays.Unexplained || o.unseen }); len(unsure) != 0 {
		w.warnings = append(w.warnings, warning{"additions", "Nobody knows what was added to " + list(names(unsure)), "The API server did not say what the stored object is alone. What was added stays.", idsFrom(unsure)})
	}
	if len(w.becomes) != 0 {
		w.warnings = append(w.warnings, warning{"becomesHook", list(names(w.becomes)) + number(len(w.becomes), " becomes a hook", " become hooks"), "A hook replaces what is there before anything else changes. Helm does not look after it any more.", idsFrom(w.becomes)})
	}
	if len(w.hooks) != 0 {
		it := warning{id: "hooks", text: "Runs " + count(len(w.hooks), "hook"), detail: "Omniview cannot tell what a hook changes. Nothing undoes it."}
		for _, h := range w.hooks {
			it.objects = append(it.objects, h.id)
		}
		w.warnings = append(w.warnings, it)
	}
	if w.Wait == WaitHooks {
		w.warnings = append(w.warnings, warning{id: "noWait", text: "Does not wait for Pods to become ready", detail: "The " + w.op.name + " can end as deployed while new Pods fail."})
	}
	if w.deployedMark.name == "" && w.op == rollbacks {
		w.warnings = append(w.warnings, warning{id: "noDeployed", text: "No revision is deployed now", detail: "The newest revision is " + manifests.Clip(w.headMark.status, 40) + "."})
	}
}

// notUndone answers what stays as it is after a rollback.
func (w *work) notUndone() (out []any, more int) {
	out = []any{}
	add := func(it func() map[string]any) {
		if len(out) == maxNotUndone {
			more++
			return
		}
		out = append(out, it())
	}
	read := 0
	for _, m := range w.stored {
		if m.revision <= w.To || read == maxHookRevisions {
			break
		}
		read++
		r := w.head
		if m.revision != w.headMark.revision {
			var err error
			if r, err = w.store.read(w.ctx, m); err != nil {
				continue
			}
		}
		if r == nil {
			continue
		}

		for _, h := range r.Hooks {
			// A rollback copies the hooks with their last run, which was for an older revision then.
			if h.LastRun.Phase == "" || h.LastRun.StartedAt.Before(r.Info.LastDeployed) {
				continue
			}
			_, entries := idsOf(h.Manifest, w.key.Namespace)
			id := ""
			if len(entries) == 1 {
				id = manifests.Clip(entries[0].ID(), manifests.MaxText)
			}
			// It becomes an object again, and is among the changes. What a Pod or an operator did for it is not undone.
			if slices.ContainsFunc(w.objects, func(o *object) bool {
				return o.id == id && o.target != nil && o.Kind != "Job" && o.Kind != "Pod" && !custom(o)
			}) {
				continue
			}
			add(func() map[string]any {
				events := make([]string, 0, len(h.Events))
				for _, e := range h.Events[:min(len(h.Events), 20)] {
					events = append(events, e.String())
				}
				return map[string]any{
					"kind": "hook", "revision": int64(m.revision), "id": id, "name": manifests.Clip(h.Kind+"/"+h.Name, manifests.MaxText), "event": manifests.Clip(strings.Join(events, ", "), manifests.MaxText),
					"phase": manifests.Clip(h.LastRun.Phase.String(), 40), "started": stamp(h.LastRun.StartedAt),
				}
			})
		}
	}
	var definitions []string
	for _, r := range []*release.Release{w.head, w.target} {
		if r == nil {
			continue
		}
		for _, crd := range r.Chart.CRDObjects() {
			_, entries := idsOf(string(crd.File.Data), "")
			for _, e := range entries {
				if !slices.Contains(definitions, e.Name) {
					definitions = append(definitions, e.Name)
				}
			}
		}
	}
	for _, name := range definitions {
		add(func() map[string]any {
			return map[string]any{"kind": "crd", "name": manifests.Clip(name, manifests.MaxText)}
		})
	}
	for _, o := range w.objects {
		spec, _ := o.is["spec"].(map[string]any)
		claims, _ := spec["volumeClaimTemplates"].([]any)
		switch {
		case o.action == keep || o.action == notOurs:
			add(func() map[string]any { return map[string]any{"kind": "kept", "id": o.id, "name": o.name()} })
		case o.Kind == "PersistentVolumeClaim" && o.exists || o.Kind == "StatefulSet" && len(claims) != 0:
			add(func() map[string]any { return map[string]any{"kind": "data", "id": o.id, "name": o.name()} })
		}
	}
	return out, more
}

// limits are what a change cannot hold, in the words of the page.
func (w *work) limits() []any {
	out := []any{}
	say := func(id, text string) { out = append(out, map[string]any{"id": id, "text": text}) }
	if w.op == uninstalls {
		w.limitsAway(say)
		return out
	}
	if w.op == installs {
		if len(w.hooks) != 0 {
			say("hooks", "Nothing undoes what a hook does, and a stop does not end a hook that runs.")
		}
		say("rendered", "What the templates read from the cluster or the clock is as old as the plan.")
		say("closing", "Closing the connection or Omniview stops the install. The release can stay pending then, and can be recovered.")
		return out
	}
	say("others", "What somebody changes in these objects after the last check is written over or deleted. The plan is checked again before the first change.")
	say("release", "Right before each write Omniview looks whether another Helm client changed the release, and stops if one did. One write can already be on its way then.")
	if len(w.hooks) != 0 {
		say("hooks", "Nothing undoes what a hook does, and a stop does not end a hook that runs.")
	}
	if slices.ContainsFunc(w.objects, func(o *object) bool { return custom(o) && (o.action == change || o.action == create) }) {
		say("operators", "An operator can answer to a changed custom resource with changes and deletions of its own. Omniview does not see them before.")
	}
	if w.lost.ofPods {
		say("podVolumes", "A volume that lives only as long as its Pod is not counted as data. It goes when the Pod is replaced.")
	}
	if w.op == upgrades {
		say("rendered", "The templates were rendered once, for this plan, and the result is what is applied. What they read from the cluster or the clock is as old as the plan.")
		say("history", "Omniview does not delete old revisions. Helm keeps the values of each one in its record.")
	}
	say("closing", "When the connection or Omniview is closed, the "+w.op.name+" stops. If there is no time to store that, the release stays pending, and a recovery is offered.")
	return out
}

func stamp(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	return t.UTC().Format(time.RFC3339)
}

func revisionAnswer(m mark, r *release.Release) any {
	if m.name == "" {
		return nil
	}
	out := map[string]any{"revision": int64(m.revision), "status": manifests.Clip(m.status, manifests.MaxText), "chart": "", "chartVersion": "", "appVersion": "", "updated": ""}
	if r != nil {
		c := r.Chart.Metadata
		out["chart"], out["chartVersion"], out["appVersion"] = manifests.Clip(c.Name, manifests.MaxText), manifests.Clip(c.Version, manifests.MaxText), manifests.Clip(c.AppVersion, manifests.MaxText)
		out["updated"] = stamp(r.Info.LastDeployed)
	}
	return out
}

func (w *work) summary(counts map[string]int) string {
	if w.op == uninstalls {
		return w.summaryAway(counts)
	}
	out := "Rolls back to r" + strconv.Itoa(w.To)
	if w.op == upgrades {
		out = w.upgrade.sentence()
	}
	if from := w.headMark.revision; w.op == installs {
		out = w.upgrade.installs(w.key)
	} else {
		out += " (r" + strconv.Itoa(from) + " -> r" + strconv.Itoa(from+1) + "). "
	}
	if w.target == nil || len(w.objects) == 0 && !slices.ContainsFunc(w.checks, func(c check) bool { return c.id == "read" }) {
		return out + "Not compared."
	}
	var does []string
	for _, part := range []struct{ word, action string }{{"changes", change}, {"creates", create}, {"deletes", remove}} {
		if n := counts[part.action]; n != 0 {
			does = append(does, part.word+" "+strconv.Itoa(n))
		}
	}
	if n := counts[notOurs]; n != 0 {
		does = append(does, "leaves "+strconv.Itoa(n))
	}
	if len(w.hooks) != 0 {
		does = append(does, "runs "+count(len(w.hooks), "hook"))
	}
	if len(does) == 0 {
		return out + "Changes no object."
	}
	text := strings.Join(does, ", ")
	return out + strings.ToUpper(text[:1]) + text[1:] + "."
}

func (w *work) about() described {
	of := w.head
	switch w.op {
	case installs, upgrades:
		return w.upgrade.chart.described
	case rollbacks:
		of = w.target
	}
	if of == nil || of.Chart == nil || of.Chart.Metadata == nil {
		return described{}
	}
	return describe(of.Chart)
}

// keep answers a plan and what a page is told of it. A plan that is not ready has no input.
func (o *Operations) keep(w *work) (*plan, map[string]any) {
	now := time.Now()
	p := &plan{
		id: rand.Text(), op: w.op, key: w.key, storage: w.store.kind, expires: o.clock.For(planLives), options: w.Options, limit: w.Timeout, head: w.headMark, target: w.targetMark, deployed: w.deployedMark, base: w.baseMark,
		onServer: w.onServer, objects: w.objects, hooks: w.hooks, sends: w.sends, session: w.from.Session(), other: w.other, hooked: w.hooked, agreed: w.agreesTo(), moved: w.moved, becomes: w.becomes, adopts: w.adopts, who: w.who, risks: w.risks, lost: w.lost, undone: w.undone,
	}
	counts := map[string]int{create: 0, change: 0, same: 0, remove: 0, keep: 0, notOurs: 0, gone: 0, unknown: 0}
	switch w.op {
	case installs:
		counts = map[string]int{create: 0, existing: 0, unknown: 0}
	case uninstalls:
		counts = map[string]int{remove: 0, keep: 0, notOurs: 0, gone: 0, unknown: 0}
	}
	objects := make([]any, len(w.objects))
	for i, it := range w.objects {
		counts[it.action]++
		after := "manifest"
		if it.tried {
			after = "dryRun"
		}
		objects[i] = map[string]any{
			"id": it.id, "apiVersion": it.APIVersion, "kind": it.Kind, "name": it.Name, "namespace": it.Namespace, "action": it.action, "after": after,
			"drift": it.fields.Drifted, "fields": it.fields.List(), "moreFields": int64(it.fields.More), "reason": it.reason,
		}
		if len(it.stays.Fields)+it.stays.More != 0 {
			objects[i].(map[string]any)["stays"], objects[i].(map[string]any)["moreStays"] = it.stays.Roots(), int64(it.stays.More)
		}
		if it.scaled != "" {
			objects[i].(map[string]any)["scaled"] = it.scaled
		}
		if it.Kind == definition { // Every object of the kind goes with it.
			from := it.is
			if from == nil {
				from = it.after
			}
			if of, _ := kindOf(from); of.Kind != "" {
				objects[i].(map[string]any)["defines"] = of.Kind
			}
		}
		if it.revision != 0 {
			objects[i].(map[string]any)["revision"] = int64(it.revision)
		}
		if w.upgrade != nil && w.upgrade.unsteady[it.id] {
			objects[i].(map[string]any)["renders"] = "once"
		}
	}
	o.affects(w, p)
	tally := make(map[string]any, len(counts))
	for name, n := range counts {
		tally[name] = int64(n)
	}
	hooks := make([]any, len(w.hooks))
	for i, h := range w.hooks {
		answer := h.answer()
		if w.upgrade != nil && w.upgrade.unsteady[h.id] {
			answer["renders"] = "once"
		}
		hooks[i] = answer
	}
	checks, ready := make([]any, len(w.checks)), true
	for i, c := range w.checks {
		checks[i] = c.answer()
		ready = ready && !c.stops()
	}
	warnings := make([]any, len(w.warnings))
	for i, it := range w.warnings {
		warnings[i] = it.answer()
	}
	apply := "client"
	if w.onServer {
		apply = "server"
	}
	chosen := w.answer()
	chosen["deletesData"] = slices.ContainsFunc(w.checks, func(c check) bool { return c.id == "deletesData" && c.accept != "" && !c.blocks })
	summary := w.summary(counts)
	if w.upgrade != nil {
		w.texts(objects, hooks)
	}
	parts := []any{w.key, w.store.kind, w.headMark.revision, w.headMark.status, w.To, w.deployedMark.revision, w.Options, summary, objects, hooks, checks}
	for _, r := range []*release.Release{w.head, w.target} {
		if r != nil {
			body, _ := content(r)
			parts = append(parts, string(body))
			p.content = sha256.Sum256(body)
		}
	}
	if w.upgrade != nil {
		parts = append(parts, w.upgrade.asked, w.upgrade.chart.digest)
	}
	basis := o.sum(w.basis(objects, hooks))
	var left []any
	var more int
	if w.op == rollbacks {
		left, more = w.notUndone()
	}
	for _, it := range w.objects {
		parts = append(parts, it.live)
		it.target, it.former, it.is, it.after = nil, nil, nil, nil
	}
	for _, h := range w.hooks {
		h.target, h.is, h.manifest = nil, nil, ""
	}
	p.digest = o.sum(parts)
	answer := map[string]any{
		"operation": w.op.name, "plan": p.id, "digest": p.digest, "basis": basis, "made": stamp(now), "expires": stamp(p.expires.Until()),
		"release": map[string]any{"namespace": w.key.Namespace, "name": w.key.Name}, "storage": w.store.kind, "apply": apply,
		"head": revisionAnswer(w.headMark, w.head), "deployed": revisionAnswer(w.deployedMark, w.deployed), "result": int64(p.result()),
		"options": chosen, "ready": ready, "summary": summary, "counts": tally, "objects": objects, "hooks": hooks, "limits": w.limits(), "warnings": warnings, "checks": checks,
	}
	if w.op != uninstalls {
		if w.reach == nil {
			w.reach = &reach{}
		}
		answer["reach"] = w.reach.answer()
	}
	if w.op == installs || w.op == upgrades {
		answer["room"] = nil
		if w.roomFound != nil {
			answer["room"] = w.roomFound
		}
	}
	switch w.op {
	case installs:
		w.installAnswer(p, answer)
	case upgrades:
		w.upgradeAnswer(p, answer)
	case uninstalls:
		w.awayAnswer(p, answer)
	default:
		answer["target"], answer["notUndone"], answer["notUndoneMore"] = revisionAnswer(w.targetMark, w.target), left, int64(more)
	}
	if ready {
		p.input = map[string]any{
			"plan": p.id, "digest": p.digest, "release": w.key.Namespace + "/" + w.key.Name, "from": int64(p.head.revision), "result": int64(p.result()), "summary": summary,
		}
		switch w.op {
		case installs:
			w.installInput(p)
		case upgrades:
			w.upgradeInput(p)
		case uninstalls:
			delete(p.input, "from")
			p.input["history"] = p.history
		default:
			p.input["to"] = int64(w.To)
		}
		if w.op == upgrades || w.op == rollbacks {
			w.rightsInput(p)
		}
		if len(w.accepted) != 0 {
			p.input["accepted"] = strings.Join(w.accepted, "; ")
		}
		if w.lost.some() { // The host shows the input in its question.
			p.input["deletesData"] = w.lost.asked()
		}
		if w.undone.some() && w.op == upgrades {
			p.input["onFailure"] = "Rolls back to revision " + strconv.Itoa(p.base.revision) + ", which deletes " + w.undone.asked()
		}
		answer["execute"] = map[string]any{"action": w.op.action, "input": p.input}
	}
	return p, answer
}

// rightsInput has the question say that the release gets more rights.
func (w *work) rightsInput(p *plan) {
	var parts []string
	if len(w.reach.names) != 0 {
		parts = append(parts, "More rights with "+list(w.reach.names))
	}
	if n := len(w.reach.others); n != 0 {
		parts = append(parts, count(n, "object")+" in other namespaces")
	}
	if n := len(w.reach.open); n != 0 {
		parts = append(parts, "nobody could judge the rights of "+count(n, "object"))
	}
	if len(parts) != 0 {
		p.input["rights"] = strings.Join(parts, ", ")
	}
}

func (h *hook) answer() map[string]any {
	policies := make([]string, len(h.policies))
	for i, policy := range h.policies {
		policies[i] = policy.String()
	}
	out := map[string]any{
		"id": h.id, "event": h.event.String(), "apiVersion": h.APIVersion, "kind": h.Kind, "name": h.Name, "namespace": h.Namespace, "weight": int64(h.weight),
		"deletePolicies": manifests.List(policies), "versus": h.versus, "exists": h.exists,
	}
	if h.was != "" {
		out["was"] = h.was
	}
	return out
}

// sum is a digest that only this process can make, so that nobody can test guesses of a value against it.
func (o *Operations) sum(parts any) string {
	body, _ := json.Marshal(parts)
	sum := hmac.New(sha256.New, o.secret)
	sum.Write(body)
	return hex.EncodeToString(sum.Sum(nil)[:16])
}
