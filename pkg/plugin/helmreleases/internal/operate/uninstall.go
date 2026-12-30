package operate

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"strings"
	"time"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"helm.sh/helm/v4/pkg/action"
	"helm.sh/helm/v4/pkg/kube"
	releaser "helm.sh/helm/v4/pkg/release"
	"helm.sh/helm/v4/pkg/release/common"
	release "helm.sh/helm/v4/pkg/release/v1"
	"helm.sh/helm/v4/pkg/storage/driver"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/cli-runtime/pkg/resource"
	"k8s.io/client-go/discovery"
	core "k8s.io/client-go/kubernetes/typed/core/v1"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// notOurs is what a change does with an object that it would delete, and that carries only the name of one of the release.
const notOurs = "notOurs"

// Away is what a person asked of an uninstall.
type Away struct{ KeepHistory, SkipHooks bool }

// PlanUninstall answers what an uninstall would do, and changes nothing.
func (o *Operations) PlanUninstall(ctx context.Context, from host.Connection, key Key, options Options) (map[string]any, error) {
	return o.plan(ctx, from, &work{key: key, op: uninstalls, Options: options, made: o.Run(key)})
}

// madeHere answers the uids of the objects that a run left, when the newest record is the one of that run. Else it is nil.
func madeHere(r *Run, head mark) map[string]string {
	if r == nil {
		return nil
	}
	select {
	case <-r.done:
	default:
		return nil
	}
	r = r.last()
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.record == "" || string(r.record) != head.uid {
		return nil
	}
	out := make(map[string]string)
	for _, o := range r.plan.objects {
		if o.who.uid != "" && slices.Contains([]string{create, change, same, remove}, o.action) {
			out[o.place()] = o.who.uid
		}
	}
	return out
}

func (w *work) lookAway(running bool) error {
	w.recordsAway(running)
	if w.historyOnly() && w.Away.KeepHistory {
		return invalid("keepHistory", "The release is uninstalled already, and only its history is left.")
	}
	if w.head == nil {
		return nil // Nothing more is known, and a check says why.
	}
	target := *w.head
	if w.Away.SkipHooks || w.historyOnly() {
		target.Hooks = nil
	}
	w.target, w.onServer = &target, true // Helm applies the hooks of an uninstall on the server.
	if !w.historyOnly() {
		if ok, err := w.compareAway(); err != nil || !ok {
			return err
		}
		if err := w.plannedHooks(); err != nil {
			return err
		}
		w.saysHookObjects()
	}
	if err := w.access(); err != nil {
		return err
	}
	w.claimFits()
	if err := w.data(); err != nil {
		return err
	}
	return w.warnAway()
}

func (w *work) historyOnly() bool {
	return w.headMark.status == common.StatusUninstalled.String()
}

func (w *work) recordsAway(running bool) {
	revision := strconv.Itoa(w.headMark.revision)
	record := check{id: "record", state: pass, blocks: true, text: "Revision " + revision + " is the newest one."}
	switch {
	case w.head == nil:
		record.state, record.text = fail, "The record of revision "+revision+" cannot be read, so nobody knows what belongs to the release."
	case w.deployed == nil && w.deployedMark.name != "":
		record.state, record.text = unknown, "The record of revision "+strconv.Itoa(w.deployedMark.revision)+" cannot be read. Objects that only it names are left."
	}
	w.say(record)
	busy := check{id: "pending", state: pass, blocks: true, text: "No Helm operation is without a result."}
	_, here := working.Load(types.UID(w.headMark.uid))
	switch {
	case running || here:
		busy.state, busy.text = fail, "Omniview changes this release now. Stop that run first, or wait until it ends."
	case pending(w.headMark.status):
		busy.state, busy.text = unknown, "Revision "+revision+" is "+w.headMark.status+": its operation left no result, or still runs."
	}
	w.say(busy)
	if !pending(w.headMark.status) || w.head == nil {
		return
	}
	quiet := quietOf(w.headMark, slices.ContainsFunc(w.dry.hooksOf(w.head, w.key.Namespace), ranHook.atWork))
	quiet.blocks = true
	w.say(quiet)
}

// quietOf says whether something speaks against that the client of a pending record is dead.
func quietOf(head mark, alive bool) check {
	quiet := check{id: "quiet", state: unknown, text: "Nothing wrote the record for " + strconv.Itoa(int(time.Since(head.written)/time.Minute)) + " minutes. That does not prove that its client is dead."}
	switch {
	case alive:
		quiet.state, quiet.text = fail, "A hook of this operation still runs in the cluster."
	case time.Since(head.written) < quietAfter:
		quiet.state, quiet.text, quiet.until = fail, "The record was written less than 10 minutes ago. Its client can still work.", head.written.Add(quietAfter)
	}
	return quiet
}

// compareAway finds the objects of the release: those of its newest revision, and those of the deployed one, which the
// newest does not name when it failed.
func (w *work) compareAway() (bool, error) {
	of := []*release.Release{w.head}
	if w.deployed != nil && w.deployedMark.revision != w.headMark.revision {
		of = []*release.Release{w.deployed, w.head}
	}
	if !w.plainShapes(append(slices.Clone(of[:len(of)-1]), w.target)...) {
		return false, nil
	}
	slices.Reverse(of)
	mapper, err := w.dry.getter.ToRESTMapper()
	if err != nil {
		return false, err
	}
	served := check{id: "served", state: pass, blocks: true, text: "The cluster serves every kind of the release."}
	var entries []manifests.Entry
	var revisions []int
	var missing []string
	seen := make(map[string]bool)
	for _, r := range of {
		for _, e := range show(r.Manifest).entries {
			kind := gvkOf(e.APIVersion, e.Kind)
			mapping, err := mapper.RESTMapping(kind.GroupKind(), kind.Version)
			namespace := e.Namespace
			if err == nil && mapping.Scope.Name() == "namespace" && namespace == "" {
				namespace = w.key.Namespace
			}
			if at := place(kind.GroupKind(), namespace, e.Name); seen[at] {
				continue
			} else {
				seen[at] = true
			}
			if err == nil {
				entries, revisions = append(entries, e), append(revisions, r.Version)
				continue
			}
			if !noMatch(err) {
				return false, err
			}
			it := &object{Object: e.Object, id: e.ID(), revision: r.Version, action: gone, reason: "The cluster does not serve its kind any more."}
			if is, err := w.serves(kind); err != nil || is {
				it.action, it.reason = unknown, "Nobody could find out whether the cluster serves its kind."
			}
			if name := e.APIVersion + " " + e.Kind; !slices.Contains(missing, name) {
				missing = append(missing, name)
			}
			w.objects = append(w.objects, it)
		}
	}
	unserved := w.objects
	if len(missing) != 0 {
		served.text = "The cluster does not serve " + list(missing) + " any more, so nothing of it is there."
		if lost := which(unserved, func(o *object) bool { return o.action == unknown }); len(lost) != 0 {
			served.state, served.objects, served.text = fail, idsFrom(lost), "Nobody could find out whether the cluster serves "+list(missing)+"."
		}
	}
	if err := fits("release", len(entries)+len(unserved)); err != nil {
		return false, err
	}
	infos, err := build(w.dry.client, documents(entries), false)
	if err != nil || len(infos) != len(entries) {
		if err != nil && explain(err, "it").away {
			return false, err
		}
		served.state, served.text = fail, "Helm cannot read the manifest of the release."
		w.say(served)
		return false, nil
	}
	w.say(served)
	if !w.covered(documents(entries), infos) {
		w.say(w.shape.check())
		return false, nil
	}
	w.objects = make([]*object, len(infos), len(infos)+len(unserved))
	known := madeHere(w.made, w.headMark)
	theirs, err := w.theirsAway()
	if err != nil {
		return false, err
	}
	states := make([]told, len(infos))
	if err := each(w.ctx, len(infos), func(i int) {
		info := infos[i]
		o := &object{Object: objectOf(info), id: entries[i].ID(), revision: revisions[i], gvr: info.Mapping.Resource, former: info}
		w.objects[i] = o
		live, err := read(info)
		if err != nil && !apierrors.IsNotFound(err) {
			states[i] = explain(err, w.where(o))
			o.action, o.reason = unknown, states[i].text
			return
		}
		if o.action, o.reason = w.fateOf(o, entries[i].Fields, live, known, theirs); o.action != remove {
			return
		}
		_, errs := w.tried(info)
		if o.tried = errs == nil; !o.tried {
			states[i] = explain(errs, w.where(o))
			o.reason = states[i].text
		}
	}); err != nil {
		return false, err
	}
	entries, states = w.onceEach(entries, states)
	reads := check{id: "read", state: pass, blocks: true, text: "Every object can be read."}
	var missed []*object
	for i, o := range w.objects {
		switch {
		case o.action == unknown:
			if states[i].away {
				return false, sdk.NewError("UNAVAILABLE", "The cluster did not answer for every object of the release.")
			}
			if missed = append(missed, o); states[i].denied {
				reads.needs = append(reads.needs, "get "+w.where(o))
			}
		case o.action != remove || o.tried:
		case states[i].untried:
			w.notTried(o, states[i])
		default:
			w.refused = append(w.refused, o)
		}
	}
	if len(missed) != 0 {
		reads.state, reads.text, reads.objects = fail, "Cannot read "+list(names(missed))+", so nobody knows whose they are.", idsFrom(missed)
	}
	w.say(reads)
	w.objects = append(w.objects, unserved...)
	w.managedAway()
	dry := check{id: "dryRun", state: pass, blocks: true, text: "The API server accepted a dry run of every deletion."}
	if len(w.untried) != 0 {
		dry.state, dry.text, dry.objects = unknown, "The API server did not try "+list(names(w.untried))+".", idsFrom(w.untried)
	}
	w.refusedBy(&dry)
	w.asksOfDry(&dry)
	w.say(dry)
	var going []manifests.Entry
	for i := range entries {
		if w.objects[i].action == remove {
			going = append(going, entries[i])
		}
	}
	w.going = documents(going)
	return true, nil
}

// onceEach leaves one row of an object that the revisions name by two API groups. It stays when either row says so.
func (w *work) onceEach(entries []manifests.Entry, states []told) ([]manifests.Entry, []told) {
	first := make(map[string]int)
	var objects []*object
	var of []manifests.Entry
	var said []told
	for i, o := range w.objects {
		at, twice := first[o.who.uid]
		if o.who.uid == "" || !twice {
			first[o.who.uid] = len(objects)
			objects, of, said = append(objects, o), append(of, entries[i]), append(said, states[i])
		} else if o.action == keep {
			objects[at], of[at], said[at] = o, entries[i], states[i]
		}
	}
	w.objects = objects
	return of, said
}

// tried asks the API server whether it would delete an object.
func (w *work) tried(info *resource.Info) (*kube.Result, error) {
	did, errs := w.dry.client.Delete(kube.ResourceList{info}, metav1.DeletePropagationBackground)
	return did, errors.Join(errs...)
}

// fateOf says what an uninstall does with an object, and why it leaves it.
func (w *work) fateOf(o *object, stated, live map[string]any, known map[string]string, theirs map[string]bool) (does, why string) {
	if live == nil {
		return gone, ""
	}
	o.is, o.exists, o.who = live, true, identityOf(live)
	uid := known[o.place()]
	switch why := notOwn(live, w.key); {
	case why != "":
		return notOurs, why
	case theirs[anyGroup(o.Kind, o.Namespace, o.Name)]:
		return notOurs, "The release of this name in the " + w.other.name() + " names it too."
	case uid != "" && uid != o.who.uid:
		return notOurs, "It is another object than the one that Omniview made."
	case kept(live) || kept(stated):
		return keep, "Its resource policy keeps it."
	case o.Kind == "Namespace" && o.APIVersion == "v1":
		return keep, "A namespace is never deleted here: everything in it would go."
	case o.Kind == definition:
		return keep, "A definition is never deleted here: every object of its kind would go."
	case known != nil && uid == "":
		return notOurs, "Omniview made the newest revision, and did not make this."
	}
	return remove, ""
}

// serves asks the API server itself, because a list of kinds can be old.
func (w *work) serves(kind schema.GroupVersionKind) (bool, error) {
	client, err := discovery.NewDiscoveryClientForConfigAndClient(w.reads.config, w.reads.client)
	if err != nil {
		return false, err
	}
	found, err := client.ServerResourcesForGroupVersion(kind.GroupVersion().String())
	if apierrors.IsNotFound(err) || found == nil && err == nil {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return slices.ContainsFunc(found.APIResources, func(r metav1.APIResource) bool { return r.Kind == kind.Kind }), nil
}

// documents writes objects as a manifest again, each as it was read.
func documents(entries []manifests.Entry) string {
	var out strings.Builder
	for _, e := range entries {
		body, err := json.Marshal(e.Fields)
		if err != nil {
			continue // It was read out of a document, so it can be written.
		}
		out.WriteString("---\n")
		out.Write(body)
		out.WriteByte('\n')
	}
	return out.String()
}

func (w *work) managedAway() {
	managers := make(map[string][]string)
	for _, o := range w.objects {
		if m := manager(o.is); m != "" && o.action == remove {
			managers[m] = append(managers[m], o.id)
		}
	}
	w.sayManagers(managers, "It can make these objects again. Remove the release where it is declared.")
}

// claimFits has the API server say whether it takes the record that says uninstalling.
func (w *work) claimFits() {
	state := check{id: "storage", state: pass, blocks: true, text: "The record can be written."}
	next := *w.head
	info := *w.head.Info
	info.Status = common.StatusUninstalling
	next.Info = &info
	seen := &revisions{seen: map[string]string{w.headMark.name: w.headMark.version}}
	if err := w.store.tries(seen).Update(w.headMark.name, &next); err != nil {
		told := explain(err, w.store.resource()+" in "+w.key.Namespace)
		if state.state, state.text = fail, "The record cannot be written. "+told.text; told.untried {
			state.state, state.text = unknown, "Nobody could try to write the record. "+told.text
		}
	}
	w.say(state)
}

func (w *work) rightsAway(need func(o *object, verbs ...string)) {
	for _, o := range w.objects {
		switch {
		case o.gvr.Resource == "":
		case o.action == remove:
			need(o, "get", "delete")
		default:
			need(o, "get")
		}
	}
	records := &object{gvr: schema.GroupVersionResource{Version: "v1", Resource: w.store.resource()}, Object: inside(w.key.Namespace)}
	if need(records, "get", "list", "update"); !w.Away.KeepHistory {
		need(records, "delete")
	}
}

func (w *work) warnAway() error {
	w.warnOfData()
	if left := which(w.objects, func(o *object) bool { return o.action == notOurs }); len(left) != 0 {
		w.warnings = append(w.warnings, warning{"notOurs", "Leaves " + list(names(left)), "It is there and does not belong to this release.", idsFrom(left)})
	}
	left := which(w.objects, func(o *object) bool { return o.action == keep })
	stay, ids := names(left), idsFrom(left)
	claims, unread, err := w.claimsLeft()
	if err != nil {
		return err
	}
	for _, name := range claims {
		stay, ids = append(stay, "PersistentVolumeClaim/"+name[strings.LastIndex(name, "/")+1:]), append(ids, name)
	}
	detail := "Delete it yourself when nobody needs it any more."
	if unread {
		detail += " This login may not list the volume claims of the StatefulSets, which stay as well."
	}
	if len(stay) != 0 {
		w.warnings = append(w.warnings, warning{"stays", "Leaves " + list(stay), detail, ids})
	} else if unread {
		w.warnings = append(w.warnings, warning{id: "stays", text: "Leaves the volume claims of StatefulSets", detail: "This login may not list them."})
	}
	if len(w.hooks) != 0 {
		it := warning{id: "hooks", text: "Runs " + count(len(w.hooks), "hook"), detail: "Omniview cannot tell what a hook changes. Nothing undoes it."}
		for _, h := range w.hooks {
			it.objects = append(it.objects, h.id)
		}
		w.warnings = append(w.warnings, it)
	}
	if n := len(hooksFor(w.head, w.op.pre)) + len(hooksFor(w.head, w.op.post)); w.Away.SkipHooks && n != 0 && !w.historyOnly() {
		w.warnings = append(w.warnings, warning{id: "hooksSkipped", text: "Skips " + count(n, "hook"), detail: "What they clean up stays."})
	}
	return nil
}

// set is a StatefulSet whose claims stay when it goes, with the beginnings of their names.
type set struct {
	id, namespace string
	claims        []string
}

// claimsLeft answers the ids of the claims that sets made and that stay when their set goes.
func (w *work) claimsLeft() (ids []string, unread bool, err error) {
	for _, o := range w.objects {
		if o.action != remove || o.Kind != "StatefulSet" || custom(o) {
			continue
		}
		if r, _ := riskOf(o, true); r.direct {
			continue // They go with it, and that needs a yes.
		}
		if of := claimsOf(o.is, o.Name); len(of) != 0 {
			w.sets = append(w.sets, set{o.id, o.Namespace, of})
		}
	}
	all, unread, err := claimsThere(w.ctx, w.reads, w.sets)
	w.stay = slices.DeleteFunc(all, func(id string) bool { return slices.Contains(w.lost.ids, id) })
	return w.stay, unread, err
}

// claimsThere answers the ids of the claims of some sets that are there now.
func claimsThere(ctx context.Context, reads *getter, sets []set) (ids []string, unread bool, err error) {
	starts := make(map[string][]string)
	for _, s := range sets {
		starts[s.namespace] = append(starts[s.namespace], s.claims...)
	}
	if len(starts) == 0 {
		return nil, false, nil
	}
	client, err := core.NewForConfigAndClient(reads.config, reads.client)
	if err != nil {
		return nil, false, err
	}
	for namespace, of := range starts {
		those := risk{claims: of}
		options := metav1.ListOptions{Limit: 500}
		for {
			page, err := client.PersistentVolumeClaims(namespace).List(ctx, options)
			if apierrors.IsForbidden(err) {
				unread = true
				break
			}
			if err != nil {
				return nil, false, err
			}
			for _, claim := range page.Items {
				if those.drops(claim.Name) {
					ids = append(ids, "/PersistentVolumeClaim/"+claim.Namespace+"/"+claim.Name)
				}
			}
			if options.Continue = page.Continue; options.Continue == "" {
				break
			}
		}
	}
	slices.Sort(ids)
	return ids, unread, nil
}

func (w *work) summaryAway(counts map[string]int) string {
	if w.historyOnly() {
		return "Deletes the history of " + w.key.Name + " (" + count(len(w.stored), "revision") + ")."
	}
	out := "Uninstalls " + w.key.Name + " (r" + strconv.Itoa(w.headMark.revision) + "). "
	if len(w.objects) == 0 && !slices.ContainsFunc(w.checks, func(c check) bool { return c.id == "read" }) {
		return out + "Not compared."
	}
	does := []string{"Deletes " + strconv.Itoa(counts[remove])}
	if n := counts[keep] + counts[notOurs]; n != 0 {
		does = append(does, "leaves "+strconv.Itoa(n))
	}
	if n := len(w.hooks); n != 0 {
		does = append(does, "runs "+count(n, "hook"))
	}
	return out + strings.Join(does, ", ") + "."
}

func (w *work) limitsAway(say func(id, text string)) {
	say("others", "The plan is checked again before the first deletion. An object that became another's is left, and ends the uninstall.")
	if len(w.hooks) != 0 {
		say("hooks", "Nothing undoes what a hook does, and a stop does not end a hook that runs. What a hook made can stay.")
	}
	if slices.ContainsFunc(w.objects, func(o *object) bool { return custom(o) && o.action == remove }) {
		say("operators", "An operator can answer to the deletion of a custom resource with deletions of its own. Omniview does not see them before.")
	}
	if w.lost.ofPods {
		say("podVolumes", "A volume that lives only as long as its Pod is not counted as data. It goes with the Pod.")
	}
	say("closing", "Closing the connection or Omniview stops the uninstall. What is deleted then stays deleted, and the uninstall can be planned again.")
}

func (w *work) awayAnswer(p *plan, answer map[string]any) {
	p.records, p.sets, p.stay = w.stored, w.sets, w.stay
	history := "Deletes " + count(len(w.stored), "revision")
	if w.Away.KeepHistory {
		history = "Keeps the history"
	}
	answer["historyOnly"], answer["revisions"] = w.historyOnly(), int64(len(w.stored))
	p.historyOnly = w.historyOnly()
	if w.head != nil {
		of := *w.head
		if of.Manifest = w.going; w.target != nil {
			of.Hooks = w.target.Hooks
		}
		p.next = &rendered{release: &of}
	}
	p.history = history
}

// fenceAway looks again at everything that an uninstall rests on.
func (x *execution) fenceAway(ctx context.Context) (differs string, err error) {
	p := x.plan
	stored, differs, err := x.finds(ctx)
	if err != nil || differs != "" {
		return differs, err
	}
	if !slices.EqualFunc(stored, p.records, mark.is) {
		return "The history of the release changed.", nil
	}
	if x.last, err = x.store.read(ctx, p.head); err != nil {
		return "", err
	}
	if p.historyOnly {
		return "", nil
	}
	infos, err := build(x.reads.client, p.next.release.Manifest, false)
	if err != nil {
		return "The cluster does not take the manifest of the release any more.", nil
	}
	objects := len(infos)
	for _, event := range []release.HookEvent{p.op.pre, p.op.post} {
		for _, h := range hooksFor(p.next.release, event) {
			of, err := build(x.reads.client, h.Manifest, false)
			if err != nil || len(of) != 1 || x.who[placeOf(of[0])] == nil {
				return "The cluster does not take a hook of the release any more.", nil
			}
			infos = append(infos, of...)
		}
	}
	if hidden := p.unplanned(infos...); hidden != "" {
		return hidden + notInPlan, nil
	}
	other := make([]string, len(infos))
	failures := make([]error, len(infos))
	if err := each(ctx, len(infos), func(i int) {
		live, err := read(infos[i])
		switch {
		case apierrors.IsNotFound(err): // It is gone already, or no hook is there.
		case apierrors.IsForbidden(err):
			other[i] = objectName(infos[i])
		case err != nil:
			failures[i] = err
		case x.who[placeOf(infos[i])].became(identityOf(live)) != "":
			other[i] = objectName(infos[i])
		}
	}); err != nil {
		return "", err
	}
	if err := errors.Join(failures...); err != nil {
		return "", err
	}
	if other = slices.DeleteFunc(other, func(name string) bool { return name == "" }); len(other) != 0 {
		return list(other) + " changed since the plan was made.", nil
	}
	lost, err := losses(ctx, x.reads.plain, x.Key, p.risks)
	if err != nil {
		return "", err
	}
	if !lost.same(p.lost) {
		return dataChanged, nil
	}
	x.toDelete = infos[:objects]
	return "", nil
}

// uninstall marks the record, and has Helm do the rest with a release that has only what is to be deleted. Helm itself
// marks it only after the first hooks, and goes on when that fails.
func (x *execution) uninstall(config *action.Configuration) error {
	p := x.plan
	x.seen.uids = make(map[string]types.UID)
	for _, m := range p.records {
		x.seen.seen[m.name], x.seen.uids[m.name] = m.version, types.UID(m.uid)
	}
	x.begin(atRecord, atRecord)
	x.was = x.last.Info
	x.change(func() { x.marker = x.was.LastDeployed })
	if why := x.wakes(); why != nil {
		return why
	}
	info := *x.was
	x.last.Info = &info
	if !p.historyOnly {
		info.Status, info.Deleted, info.Description = common.StatusUninstalling, time.Now(), "Deletion in progress (or silently failed)"
		if err := x.put(x.last); err != nil {
			clear(x.open)
			return err
		}
	}
	x.made = true
	x.change(func() { x.status, x.record = info.Status.String(), x.seen.uids[p.head.name] })
	working.Store(x.record, true)
	x.end(atRecord, passed, "", "")
	if p.historyOnly {
		return nil
	}
	for _, o := range p.objects {
		if result, ok := map[string]string{keep: wasKept, notOurs: notOurs, gone: gone}[o.action]; ok {
			x.end("apply:"+o.id, passed, result, o.reason)
		}
	}
	change := action.NewUninstall(config)
	change.Timeout = p.options.Timeout
	change.WaitStrategy = kube.StatusWatcherStrategy
	change.DisableHooks = p.options.Away.SkipHooks
	change.DeletionPropagation = "background"
	change.KeepHistory = true // The records are deleted here, each by its uid.
	_, err := change.Run(x.Key.Name)
	x.last.Hooks = x.ranHooks()
	if err == nil && x.failure.text != "" {
		return errNotGone
	}
	return err
}

// ranHooks are the hooks of the record with what Helm wrote about their last run.
func (x *execution) ranHooks() []*release.Hook {
	out := slices.Clone(x.last.Hooks)
	for _, ran := range x.plan.next.release.Hooks {
		for i, h := range out {
			if h.Kind == ran.Kind && h.Name == ran.Name && h.Path == ran.Path && !ran.LastRun.StartedAt.IsZero() {
				with := *h
				with.LastRun = ran.LastRun
				out[i] = &with
			}
		}
	}
	return out
}

var errNotGone = errors.New("an object that has to be deleted is still there")

// standIn answers Helm's questions about the release with the one that has only what is to be deleted.
func (d recorder) standIn(labels map[string]string) ([]releaser.Releaser, error) {
	if labels["status"] != "" { // The former revisions are looked after here.
		return nil, driver.ErrReleaseNotFound
	}
	return []releaser.Releaser{d.x.plan.next.release}, nil
}

// passedOver looks at the objects that Helm left out because their marks changed. It would call that a success.
func (c *client) passedOver(list kube.ResourceList) error {
	x := c.x
	for _, info := range x.toDelete {
		id := "apply:" + x.names[placeOf(info)]
		if list.Contains(info) || func() bool { x.mu.Lock(); defer x.mu.Unlock(); return x.at(id).state != queued }() {
			continue
		}
		x.begin(id, apply)
		again, err := x.reads.info(info)
		var live map[string]any
		if err == nil {
			live, err = read(again)
		}
		if apierrors.IsNotFound(err) {
			x.end(id, passed, gone, "")
			x.loses(info)
			continue
		}
		why := "cannot be read"
		x.failure = outcome{code: "applyFailed"}
		if err == nil {
			why = "changed its marks"
			if other := x.who[placeOf(info)].became(identityOf(live)); other != "" {
				why = other
			}
			x.failure.code = "objectTaken"
		}
		x.end(id, failed, failed, "It "+why+", so it was not deleted.")
		x.failure.text = objectName(info) + " " + why + ", so it was not deleted."
		return errNotGone
	}
	return nil
}

// takeAll deletes the objects one after the other, each by its uid.
func (c *client) takeAll(list kube.ResourceList, policy metav1.DeletionPropagation) (*kube.Result, []error) {
	x := c.x
	all := &kube.Result{}
	if err := x.losesTheSame(); err != nil {
		return all, []error{err}
	}
	if err := c.passedOver(list); err != nil {
		return all, []error{err}
	}
	for _, info := range list {
		if why := c.halted(); why != nil {
			return all, []error{why}
		}
		id := "apply:" + x.names[placeOf(info)]
		x.begin(id, apply)
		made := built{Info: info, uid: x.who[placeOf(info)].uid}
		attempt := c.touch(info)
		_, errs := c.Client.Delete(kube.ResourceList{info}, policy)
		err := errors.Join(errs...)
		switch {
		case attempt.missing:
			x.end(id, passed, gone, "")
			x.loses(info)
			continue
		case err == nil:
			x.end(id, passed, "deleted", "")
		default:
			c.notApplied(id, info, nil, attempt, nil, err)
			if !func() bool { x.mu.Lock(); defer x.mu.Unlock(); return x.at(id).result == "deleted" }() {
				return all, []error{err}
			}
			x.failure = outcome{} // The answer was lost, and the object is going.
		}
		x.built = append(x.built, made)
		all.Deleted = append(all.Deleted, info)
	}
	return all, nil
}

// areGone waits until every deleted object is gone, by its uid.
func (c *client) areGone(limit time.Duration) error {
	x := c.x
	if err := c.passedOver(nil); err != nil {
		return err
	}
	x.applied = true
	x.begin(atWait, atWait)
	ids := make([]string, len(x.built))
	for i, made := range x.built {
		ids[i] = x.names[placeOf(made.Info)]
	}
	now := time.Now()
	x.await(&waiting{"deletion", ids, x.from.clock.For(limit)})
	defer x.await(nil)
	for {
		for _, made := range slices.Clone(x.built) {
			if x.isGone(made.Info, made.uid) {
				x.loses(made.Info)
			}
		}
		if len(x.built) == 0 {
			x.end(atWait, passed, "", "")
			return nil
		}
		if why := x.wakes(); why != nil {
			result, text := x.stoppedStep()
			x.end(atWait, failed, result, text)
			return why
		}
		if time.Since(now) > limit {
			break
		}
		sleep(x.until, 250*time.Millisecond)
	}
	var open, named []string
	for _, made := range x.built {
		open, named = append(open, x.names[placeOf(made.Info)]), append(named, objectName(made.Info))
	}
	text := list(named) + " is still being deleted."
	if len(named) > 1 {
		text = list(named) + " are still being deleted."
	}
	x.end(atWait, failed, timedOut, text)
	x.failure = outcome{code: "notReady", text: text, notReady: open}
	return errNotGone
}

// settleAway says in the record how an uninstall ended, or deletes the records.
func (x *execution) settleAway(err error) {
	defer working.Delete(x.record)
	if !x.made {
		x.nothing(err, x.stoppedBy())
		return
	}
	why := x.wakes()
	x.change(func() { x.phase = atResult }) // From here on nobody can stop it.
	x.begin(atResult, atResult)
	if why == nil {
		why = x.stoppedBy()
	}
	x.recounts()
	x.leavesClaims()
	if x.taken {
		x.wasTaken()
		return
	}
	if err == nil && why == nil {
		x.goneAll()
		return
	}
	code, text := x.failure.code, x.failure.text
	switch {
	case why == errBySleep && text != "": // It had failed before.
	case why != nil:
		_, code, text = toldStop(why)
	case text == "":
		told := explain(err, "the objects of the release")
		if code, text = "applyFailed", because(told, "the uninstall failed"); told.away {
			code = "clusterLost"
		}
	}
	if x.touched() || x.hooked {
		x.last.Info.Deleted = time.Time{}
		x.last.SetStatus(common.StatusFailed, x.plan.op.title+" \""+x.Key.Name+"\" failed: "+reason(why, x.failure))
	} else {
		x.last.Info = x.was
	}
	x.failure.code, x.failure.text = code, text
	if !x.stores() {
		return
	}
	x.end(atResult, passed, "", "")
	state := failed
	if why != nil {
		state, _, _ = toldStop(why)
	}
	if !x.touched() && code != "objectTaken" { // That one says it.
		text += " Nothing of the release was deleted."
	}
	x.conclude(state, x.grounds(&outcome{code: code, text: text, notReady: x.failure.notReady}))
}

// leavesClaims names the claims of the sets that are gone. They are read now, because a hook can have deleted some. When
// that is not possible, those of the plan are named.
func (x *execution) leavesClaims() {
	var sets []set
	x.mu.Lock()
	for _, s := range x.plan.sets {
		if result := x.at("apply:" + s.id).result; result == "deleted" || result == gone {
			sets = append(sets, s)
		}
	}
	x.mu.Unlock()
	ctx, cancel := context.WithTimeout(x.reads.ends, readFor)
	defer cancel()
	ids, unread, err := claimsThere(ctx, x.reads.plain, sets)
	if (unread || err != nil) && len(sets) != 0 {
		ids = x.plan.stay
	}
	x.change(func() {
		for _, id := range ids {
			x.left = append(x.left, made_{id, "PersistentVolumeClaim/" + id[strings.LastIndex(id, "/")+1:]})
		}
	})
}

// stores writes the last word into the record, and ends the run when that is not possible.
func (x *execution) stores() bool {
	status := x.last.Info.Status.String()
	x.open[x.last.Version] = x.last
	x.write()
	if x.taken {
		x.wasTaken()
		return false
	}
	if len(x.open) != 0 {
		x.learn()
	}
	if x.mu.Lock(); x.status == status {
		x.settled = true
		x.mu.Unlock()
		return true
	}
	x.mu.Unlock()
	if x.denied != nil {
		text := x.notStored()
		x.end(atResult, failed, "", text)
		if x.last.Info.Status == common.StatusUninstalled {
			text += " Every object is gone."
		}
		x.finish(failed, "recordDenied", text)
		return false
	}
	x.end(atResult, failed, "", "The result could not be stored.")
	if x.last.Info.Status == common.StatusUninstalled {
		x.finish(unknown, "recordUnknown", "Every object is gone, but the cluster did not confirm the record.")
		return false
	}
	x.finish(failed, "clusterLost", x.failure.text+" The result could not be stored.")
	return false
}

func (x *execution) wasTaken() {
	x.countsHooks()
	if x.last.Info.Status == common.StatusUninstalling {
		x.give()
	}
	x.learn()
	x.end(atResult, failed, "", "The release is another client's now.")
	x.conclude(stopped, x.grounds(&outcome{code: "takenOver", text: "Another client changed the release, so Omniview stopped."}))
}

// goneAll ends an uninstall whose objects are all gone. The record says so before the history goes: when that is
// interrupted, another uninstall can delete the rest.
func (x *execution) goneAll() {
	p := x.plan
	if !p.historyOnly {
		x.last.SetStatus(common.StatusUninstalled, "Uninstallation complete")
		if !x.stores() {
			return
		}
	}
	if p.options.Away.KeepHistory {
		x.supersede()
		x.end(atResult, passed, "", "")
		x.finish(succeeded, "uninstalled", p.done())
		return
	}
	for _, m := range slices.Backward(p.records) {
		if text := x.purge(m); x.taken {
			x.wasTaken()
			return
		} else if text != "" {
			x.learn()
			x.end(atResult, failed, "", text)
			x.finish(failed, "historyLeft", text+" Every object is gone.")
			return
		}
	}
	x.change(func() { x.status, x.settled, x.gone = "", true, true })
	x.end(atResult, passed, "", "")
	x.finish(succeeded, "uninstalled", p.done())
}

// purge deletes one record, if it is the one that was seen and the release is still the same.
func (x *execution) purge(m mark) string {
	until := time.Now().Add(settleFor)
	for pause := 250 * time.Millisecond; ; pause *= 2 {
		err := x.still()
		if x.taken {
			return ""
		}
		if x.overslept() { // Also during that question.
			return "The computer slept past the time of this run, so the history was not deleted."
		}
		if err == nil {
			ctx, cancel := context.WithTimeout(x.reads.ends, readFor)
			err = x.store.drop(ctx, mark{name: m.name, uid: m.uid, version: x.seen.seen[m.name]})
			if err != nil && !apierrors.IsNotFound(err) { // The answer can be lost while the record is gone.
				if _, _, looked := x.store.raw(ctx, m.name); apierrors.IsNotFound(looked) {
					err = nil
				}
			}
			cancel()
			if err == nil || apierrors.IsNotFound(err) {
				return ""
			}
		}
		if decided(err) || apierrors.IsConflict(err) || time.Now().Add(pause).After(until) || !sleep(x.reads.ends, pause) {
			return because(explain(err, x.store.resource()+" in "+x.Key.Namespace), "the history was not deleted")
		}
	}
}

// supersede marks an older revision that still says deployed, as Helm does.
func (x *execution) supersede() {
	for _, m := range x.plan.records[1:] {
		if m.status != common.StatusDeployed.String() {
			continue
		}
		ctx, cancel := context.WithTimeout(x.reads.ends, readFor)
		r, err := x.store.read(ctx, m)
		cancel()
		if err == nil {
			r.Info.Status = common.StatusSuperseded
			_ = x.records.Update(m.name, r) // It stays as it is then, under a newer one that says uninstalled.
		}
	}
}

func (r *Run) awayAnswer(out map[string]any) {
	delete(out, "from")
	if told, ok := out["outcome"].(map[string]any); ok {
		told["left"], told["unread"] = manifests.List(r.leaves()), manifests.List(r.unread)
	}
}
