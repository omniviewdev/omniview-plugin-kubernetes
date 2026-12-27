package operate

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"time"

	"helm.sh/helm/v4/pkg/action"
	"helm.sh/helm/v4/pkg/kube"
	releaser "helm.sh/helm/v4/pkg/release"
	"helm.sh/helm/v4/pkg/release/common"
	"helm.sh/helm/v4/pkg/storage/driver"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/cli-runtime/pkg/resource"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

const (
	atNamespace   = "namespace"
	atDefinitions = "crds"
	// uninstalling is after the last phase of an install that failed.
	uninstalling = "uninstall"

	// establishFor is how long a definition has until its kind is served, as with Helm.
	establishFor = time.Minute
)

// made_ is something that an install made and that is still there.
type made_ struct{ id, name string }

func definitionStep(name string) string { return "crd:" + name }

// home answers the phase of the namespace.
func (s store) home(ctx context.Context) (string, error) {
	found, err := s.core.Namespaces().Get(ctx, s.namespace, metav1.GetOptions{})
	if err != nil {
		return "", err
	}
	return string(found.Status.Phase), nil
}

// drop deletes a record, if it still is the one that was written.
func (l ledger) drop(ctx context.Context, m mark) error {
	uid := types.UID(m.uid)
	options := metav1.DeleteOptions{Preconditions: &metav1.Preconditions{UID: &uid, ResourceVersion: &m.version}}
	if l.kind == inSecrets {
		return l.writes.Secrets(l.namespace).Delete(ctx, m.name, options)
	}
	return l.writes.ConfigMaps(l.namespace).Delete(ctx, m.name, options)
}

// fenceNew looks again at everything that an install rests on.
func (x *execution) fenceNew(ctx context.Context) (differs string, err error) {
	p := x.plan
	if same, err := p.sameLogin(ctx, x.access.Session(), x.reads.plain); err != nil || !same {
		return anotherLogin, err
	}
	stores, err := newStores(x.reads.plain)
	if err != nil {
		return "", err
	}
	for _, s := range stores {
		stored, err := s.marks(ctx, x.Key.Name)
		if apierrors.IsForbidden(err) && s.kind != p.storage && p.other.unread {
			continue // That was accepted.
		}
		if apierrors.IsForbidden(err) {
			return "This login may not read the records of the namespace any more.", nil
		}
		if err != nil {
			return "", err
		}
		if len(stored) != 0 {
			return "Another client made a release of this name.", nil
		}
		if s.kind == p.storage {
			if x.store, err = newLedger(x.reads.ends, x.access, s); err != nil {
				return "", err
			}
		}
	}
	phase, err := x.store.home(ctx)
	switch {
	case apierrors.IsForbidden(err):
	case err != nil && !apierrors.IsNotFound(err):
		return "", err
	case (err != nil) != p.newNamespace || phase == "Terminating":
		return "The namespace changed since the plan was made.", nil
	}
	var other []string
	var waiting []string
	for _, c := range p.definitions {
		if c.action == skip {
			continue
		}
		_, err := x.reads.getter.definition(ctx, c.name)
		if err != nil && !apierrors.IsNotFound(err) && !apierrors.IsForbidden(err) {
			return "", err
		}
		if (c.state == missing) != apierrors.IsNotFound(err) && c.state != unknown {
			other = append(other, definition+"/"+c.name)
		}
	}
	for _, o := range p.objects {
		if o.reason == withDefinition {
			waiting = append(waiting, o.id)
		}
	}
	infos, err := build(x.reads.client, without(p.next.release.Manifest, waiting), false)
	if err != nil {
		return "The cluster does not take the objects of the chart any more.", nil
	}
	for _, h := range slices.Concat(hooksFor(p.next.release, p.op.pre), hooksFor(p.next.release, p.op.post)) {
		if at := slices.IndexFunc(p.hooks, func(it *hook) bool { return h.Kind == it.Kind && h.Name == it.Name }); at >= 0 && p.definition(p.hooks[at].object) != nil {
			continue
		}
		hooks, err := build(x.reads.client, h.Manifest, false)
		if err != nil || len(hooks) != 1 || x.who[placeOf(hooks[0])] == nil {
			return "The cluster does not take a hook of the chart any more.", nil
		}
		infos = append(infos, hooks...)
	}
	if hidden := p.unplanned(infos...); hidden != "" {
		return hidden + notInPlan, nil
	}
	there := make([]string, len(infos))
	failures := make([]error, len(infos))
	if err := each(ctx, len(infos), func(i int) {
		_, err := read(infos[i])
		switch {
		case err == nil || apierrors.IsForbidden(err) || x.who[placeOf(infos[i])] == nil:
			there[i] = objectName(infos[i])
		case !apierrors.IsNotFound(err):
			failures[i] = err
		}
	}); err != nil {
		return "", err
	}
	if err := errors.Join(failures...); err != nil {
		return "", err
	}
	other = append(other, slices.DeleteFunc(there, func(name string) bool { return name == "" })...)
	if len(other) != 0 {
		return list(other) + " changed since the plan was made.", nil
	}
	return "", nil
}

func (p *plan) newDefinitions() []*crd {
	if p.op != installs {
		return nil
	}
	return p.definitions
}

// definition answers the definition of this install that brings the kind of an object, or nil.
func (p *plan) definition(o *object) *crd {
	for _, c := range p.definitions {
		if c.action != create {
			continue
		}
		if kind, _ := kindOf(c.stated); kind == gvkOf(o.APIVersion, o.Kind).GroupKind() {
			return c
		}
	}
	return nil
}

// install stores the record, makes the definitions, and has Helm do the rest. Helm itself would make the namespace and
// the definitions before its record, so a client that dies there would leave no trace of them.
func (x *execution) install(config *action.Configuration) error {
	p := x.plan
	if p.newNamespace {
		if err := x.makeNamespace(); err != nil {
			return err
		}
	}
	x.begin(atRecord, atRecord)
	first := *p.next.release
	info := *first.Info
	info.FirstDeployed = time.Now()
	info.LastDeployed, info.Status, info.Description = info.FirstDeployed, common.StatusPendingInstall, "Initial install underway"
	first.Info = &info
	if err := (recorder{x.records, x}).Create(keyOf(x.Key.Name, first.Version), &first); err != nil {
		return err
	}
	if err := x.makeDefinitions(); err != nil {
		return err
	}
	change := action.NewInstall(config)
	change.ReleaseName, change.Namespace = p.key.Name, p.key.Namespace
	change.SkipCRDs = true
	change.ServerSideApply = false
	// An object that appeared since the last look comes to this client then, which refuses it by its name.
	change.TakeOwnership = true
	change.Timeout = p.options.Timeout
	change.WaitStrategy = kube.StatusWatcherStrategy
	change.WaitForJobs = true
	_, err := change.Run(p.next.stand(config), map[string]any{})
	return err
}

// Query hides the record of this run from Helm, which would take its name for used.
func (d recorder) Query(labels map[string]string) ([]releaser.Releaser, error) {
	switch d.x.plan.op {
	case installs:
		return nil, driver.ErrReleaseNotFound
	case uninstalls:
		return d.standIn(labels)
	}
	return d.Driver.Query(labels)
}

// makes sends one object that belongs to no step of Helm.
func (x *execution) makes(document map[string]any, id, what string) (made, there bool, err error) {
	body, err := json.Marshal(document)
	if err != nil {
		return false, false, err
	}
	infos, err := build(x.acts.client, string(body), false)
	if err != nil {
		return false, false, err
	}
	x.who[placeOf(infos[0])] = &identity{}
	attempt := x.acts.begin(x.who[placeOf(infos[0])], sentAs(infos[0], x.Key, digestOfFields(document, x.Key)))
	_, err = x.acts.client.Create(infos, kube.ClientCreateOptionServerSideApply(false, false))
	name := objectName(infos[0])
	switch {
	case err == nil:
		x.keeps(infos[0])
		x.end(id, passed, "created", "")
		return true, true, nil
	case apierrors.IsAlreadyExists(err):
		return false, true, nil
	case attempt.lost:
		if x.appeared(infos[0]) {
			x.keeps(infos[0])
			x.end(id, passed, "created", "The answer of the API server was lost.")
			return true, true, nil
		}
		x.end(id, unknown, unknown, "The answer of the API server was lost.")
		x.failure = outcome{code: "clusterLost", text: "The answer of the API server was lost, so " + name + " can still be made."}
	case !attempt.sent && x.stoppedBy() != nil:
		x.end(id, skipped, notApplied, "")
	default:
		told := explain(err, what)
		x.end(id, failed, failed, told.text)
		x.failure = outcome{code: "applyFailed", text: because(told, name+" was not made")}
		if told.denied {
			x.failure.code = "denied"
		} else if told.away {
			x.failure.code = "clusterLost"
		}
	}
	return false, false, err
}

// appeared looks for an object after the answer to its creation was lost. It was not there before, and nothing that is
// made this way is ever deleted again.
func (x *execution) appeared(of *resource.Info) bool {
	for until := time.Now().Add(lookFor); ; {
		if again, err := x.reads.info(of); err == nil {
			if _, err := read(again); err == nil {
				return true
			}
		}
		if time.Now().After(until) || !sleep(x.acting, min(lookFor/4, 500*time.Millisecond)) {
			return false
		}
	}
}

// built is an object that a run made. Its uid is known until it is gone, also after its deletion was asked for.
type built struct {
	*resource.Info
	uid string
}

// keeps notes what this run made and is still there.
func (x *execution) keeps(info *resource.Info) {
	made := built{Info: info}
	if who := x.who[placeOf(info)]; who != nil {
		made.uid = who.uid
	}
	x.built = append(x.built, made)
	it := made_{placeOf(info), objectName(info)}
	x.change(func() { x.left = append(x.left, it) })
}

// loses notes that something it made is gone.
func (x *execution) loses(info *resource.Info) {
	id := placeOf(info)
	x.built = slices.DeleteFunc(x.built, func(other built) bool { return placeOf(other.Info) == id })
	x.change(func() { x.left = slices.DeleteFunc(x.left, func(other made_) bool { return other.id == id }) })
}

func (x *execution) makeNamespace() error {
	x.begin(atNamespace, atNamespace)
	mayWrite := x.acts.mayWrite
	x.acts.mayWrite = nil // There is no record yet, and none can be in a namespace that does not exist.
	defer func() { x.acts.mayWrite = mayWrite }()
	name := x.Key.Namespace
	made, _, err := x.makes(map[string]any{"apiVersion": "v1", "kind": "Namespace", "metadata": map[string]any{"name": name, "labels": map[string]any{"name": name}}}, atNamespace, "namespaces")
	if err == nil && !made {
		x.end(atNamespace, passed, "unchanged", "Another client made it.")
	}
	return err
}

func (x *execution) makeDefinitions() error {
	var made []*crd
	for _, c := range x.plan.definitions {
		id := definitionStep(c.name)
		if c.action != create {
			x.end(id, passed, "unchanged", "")
			continue
		}
		if why := x.stoppedBy(); why != nil {
			return why
		}
		x.begin(id, atDefinitions)
		did, _, err := x.makes(c.stated, id, "customresourcedefinitions")
		if err != nil {
			return err
		}
		if !did {
			x.end(id, passed, "unchanged", "Another client made it.")
		}
		made = append(made, c)
	}
	if len(made) == 0 {
		return nil
	}
	return x.established(made)
}

// established waits until the kinds of new definitions are served, and has the clients learn them.
func (x *execution) established(made []*crd) error {
	limit := x.from.clock.For(establishFor)
	ids := make([]string, len(made))
	for i, c := range made {
		ids[i] = definitionID(c.name)
	}
	x.await(&waiting{"definitions", ids, limit})
	defer x.await(nil)
	for _, c := range made {
		group, kind := kindOf(c.stated)
		for {
			if x.serves(c.name) {
				mapper, err := x.acts.getter.ToRESTMapper()
				if err != nil {
					return err
				}
				x.acts.getter.cached.Invalidate()
				if fresh, ok := mapper.(meta.ResettableRESTMapper); ok {
					fresh.Reset()
				}
				if len(kind.served) == 0 {
					break
				}
				if _, err := mapper.RESTMapping(group, kind.served...); err == nil {
					break
				}
			}
			if why := x.wakes(); why != nil {
				return why
			}
			if limit.Over() {
				text := "The cluster does not serve " + c.name + " after " + minutes(establishFor) + "."
				x.end(definitionStep(c.name), failed, "created", text)
				x.failure = outcome{code: "applyFailed", text: text}
				return context.DeadlineExceeded
			}
			sleep(x.until, 250*time.Millisecond)
		}
	}
	return nil
}

func (x *execution) serves(name string) bool {
	body, err := x.reads.getter.definition(x.until, name)
	if err != nil {
		return false
	}
	var found struct {
		Status struct {
			Conditions []struct{ Type, Status string }
		}
	}
	if json.Unmarshal(body, &found) != nil {
		return false
	}
	return slices.ContainsFunc(found.Status.Conditions, func(c struct{ Type, Status string }) bool {
		return c.Type == "Established" && c.Status == "True"
	})
}

// makeAll creates the objects one after the other, each as a plain creation: the API server refuses one that exists.
func (c *client) makeAll(target kube.ResourceList) (*kube.Result, error) {
	x := c.x
	all := &kube.Result{}
	for _, info := range target {
		if why := c.halted(); why != nil {
			return all, why
		}
		id := "apply:" + x.names[placeOf(info)]
		x.begin(id, apply)
		attempt := c.touch(info)
		if attempt.who == nil {
			return all, errNoPlan
		}
		made, err := c.Client.Create(kube.ResourceList{info}, kube.ClientCreateOptionServerSideApply(false, false))
		if err == nil {
			all.Created = append(all.Created, made.Created...)
			x.keeps(info)
			x.end(id, passed, "created", "")
			continue
		}
		if apierrors.IsAlreadyExists(err) {
			attempt.other = "was made by another client after the plan"
		}
		c.notApplied(id, nil, info, attempt, nil, err)
		if func() bool { x.mu.Lock(); defer x.mu.Unlock(); return x.at(id).result == "created" }() {
			x.keeps(info) // Its answer was lost, and it is there.
		}
		return all, err
	}
	x.applied = true
	return all, nil
}

// isObject says that an info is one of the objects of the release, and not of a hook.
func (x *execution) isObject(info *resource.Info) bool {
	return x.at("apply:"+x.names[placeOf(info)]).kind == "object"
}

// takeAway uninstalls what this run made after it failed: each object by its uid, the last one first, and then the
// record. It answers how that went, and why it did not go on.
func (x *execution) takeAway(settled bool) (how, why string) {
	x.mu.Lock()
	lost := 0
	for _, s := range x.steps {
		// A hook whose object was deleted was answered: only what it did is unknown.
		if s.result == unknown && (s.kind != "hook" || x.failure.code != "hookGone") {
			lost++
		}
	}
	x.mu.Unlock()
	switch {
	case !settled:
		return refused, "The result of the install could not be stored."
	case lost != 0:
		return refused, "A request without an answer can still make " + count(lost, "object") + "."
	}
	x.change(func() { x.phase = uninstalling })
	var going []built
	var risks []risk
	for _, made := range slices.Backward(x.built) {
		info, who := made.Info, x.who[placeOf(made.Info)]
		kind := info.Mapping.GroupVersionKind.Kind
		if who == nil || made.uid == "" || staysAfter(kind, who.policy) {
			continue
		}
		again, err := x.reads.info(info)
		if err != nil {
			return failed, objectName(info) + " cannot be read."
		}
		live, err := read(again)
		if apierrors.IsNotFound(err) || err == nil && identityOf(live).uid != made.uid {
			x.loses(info)
			continue
		}
		if err != nil {
			return failed, because(explain(err, info.Mapping.Resource.GroupResource().String()), objectName(info)+" was not deleted")
		}
		o := &object{Object: objectOf(info), id: x.names[placeOf(info)], who: identityOf(live), is: live}
		if r, ok := riskOf(o, true); ok {
			risks = append(risks, r)
		}
		going = append(going, made)
	}
	ctx, cancel := context.WithTimeout(x.until, 3*time.Minute)
	defer cancel()
	goes, err := losses(ctx, x.reads.plain, x.Key, risks)
	if x.stoppedBy() != nil {
		return x.notUndone()
	}
	if err != nil {
		return refused, "Nobody could read what data goes with it."
	}
	if !goes.in(x.undoes()) {
		return refused, "That would delete other data than the plan named. " + goes.said()
	}
	if how, why := x.deletes(going); how != "" {
		return how, why
	}
	if err := x.still(); err != nil {
		return failed, "The release was changed by another client."
	}
	if x.wakes() != nil { // Also during that question.
		return x.notUndone()
	}
	name := keyOf(x.Key.Name, x.plan.result())
	end, stop := context.WithTimeout(x.reads.ends, readFor)
	defer stop()
	if err := x.store.drop(end, mark{name: name, uid: string(x.seen.uids[name]), version: x.seen.seen[name]}); err != nil && !apierrors.IsNotFound(err) {
		// The answer can be lost while the record is gone.
		if _, _, looked := x.store.raw(end, name); !apierrors.IsNotFound(looked) {
			return failed, because(explain(err, x.store.resource()+" in "+x.Key.Namespace), "the record was not deleted")
		}
	}
	x.change(func() { x.status, x.gone = "", true })
	return succeeded, ""
}

// deletes deletes objects and waits until they are gone. Whichever way it ends, what is gone is not told as left.
func (x *execution) deletes(going []built) (how, why string) {
	asked := 0
	defer func() {
		for _, made := range going[:asked] {
			if !x.isGone(made.Info, made.uid) {
				continue
			}
			x.loses(made.Info)
			id := "apply:" + x.names[placeOf(made.Info)]
			x.change(func() {
				if s := x.at(id); s.result == "created" {
					s.result = "removed"
				}
			})
		}
	}()
	for _, made := range going {
		if x.stoppedBy() != nil {
			return x.notUndone()
		}
		info := made.Info
		asked++
		if x.who[placeOf(info)].uid == "" { // Its deletion was asked for already, as that of a hook.
			continue
		}
		attempt := x.touch(info)
		_, errs := x.acts.client.Delete(kube.ResourceList{info}, metav1.DeletePropagationBackground)
		if err := errors.Join(errs...); err != nil && !attempt.missing && !attempt.lost { // Whether a lost one was done is seen below.
			if x.stoppedBy() != nil {
				return x.notUndone()
			}
			if attempt.other != "" {
				return failed, objectName(info) + " " + attempt.other + ", so it was not deleted."
			}
			return failed, because(explain(err, info.Mapping.Resource.GroupResource().String()+" in "+info.Namespace), objectName(info)+" was not deleted")
		}
	}
	until := time.Now().Add(x.plan.options.Timeout)
	for _, made := range going {
		info := made.Info
		for !x.isGone(info, made.uid) {
			if x.wakes() != nil {
				return x.notUndone()
			}
			if time.Now().After(until) {
				return failed, objectName(info) + " is still being deleted."
			}
			sleep(x.until, 250*time.Millisecond)
		}
	}
	return "", ""
}

// recounts looks at what was deleted before the run ended, and can be gone by now.
func (x *execution) recounts() {
	if x.plan.op == uninstalls {
		x.countsLeft()
		return
	}
	for _, made := range slices.Clone(x.built) {
		asked := x.who[placeOf(made.Info)].uid == ""
		if asked && made.uid != "" && x.isGone(made.Info, made.uid) {
			x.loses(made.Info)
		}
	}
}

// countsLeft reads each object that an uninstall was about once more: it ends early when another client takes the release,
// and that one can have deleted them.
func (x *execution) countsLeft() {
	var of []built
	for _, info := range x.toDelete {
		if slices.ContainsFunc(x.left, func(it made_) bool { return it.id == placeOf(info) }) {
			made := built{Info: info, uid: x.who[placeOf(info)].uid}
			// Once its deletion was asked for, the plan expects nothing at its place.
			if at := slices.IndexFunc(x.built, func(it built) bool { return placeOf(it.Info) == placeOf(info) }); at >= 0 {
				made = x.built[at]
			}
			of = append(of, made)
		}
	}
	x.looksFor(of)
}

// countsHooks names what the hooks left when another client took the release: that one knows nothing of them.
func (x *execution) countsHooks() {
	last := make(map[string]built, len(x.hooksMade)) // A later hook can take the place of one.
	for _, made := range x.hooksMade {
		last[placeOf(made.Info)] = made
	}
	var of []built
	for _, place := range slices.Sorted(maps.Keys(last)) {
		of = append(of, last[place])
		x.change(func() { x.left = append(x.left, made_{place, objectName(last[place].Info)}) })
	}
	x.looksFor(of)
}

// looksFor leaves only what is there among what is told as left. What cannot be read is told apart.
func (x *execution) looksFor(of []built) {
	const there, away, unsure = 1, 2, 0
	found := make([]int, len(of))
	ctx, cancel := context.WithTimeout(x.reads.ends, readFor)
	defer cancel()
	_ = each(ctx, len(of), func(i int) { // What was not asked stays unsure.
		again, err := x.reads.info(of[i].Info)
		if err != nil {
			return
		}
		live, err := read(again)
		if apierrors.IsNotFound(err) || err == nil && identityOf(live).uid != of[i].uid {
			found[i] = away
		} else if err == nil {
			found[i] = there
		}
	})
	for i, made := range of {
		if found[i] == there {
			continue
		}
		x.loses(made.Info)
		if found[i] == unsure {
			x.change(func() { x.unread = append(x.unread, objectName(made.Info)) })
		}
	}
}

func (x *execution) isGone(info *resource.Info, uid string) bool {
	again, err := x.reads.info(info)
	if err != nil {
		return false
	}
	live, err := read(again)
	return apierrors.IsNotFound(err) || err == nil && identityOf(live).uid != uid
}

// leaves names what an install that did not succeed made, or what an uninstall was about, and what is still there.
func (r *Run) leaves() []string {
	if r.condition == succeeded && r.plan.op == installs {
		return nil
	}
	var out []string
	for _, it := range r.left {
		if !slices.Contains(out, it.name) {
			out = append(out, it.name)
		}
	}
	return out
}

func (r *Run) installAnswer(out map[string]any) {
	p := r.plan
	out["chart"] = map[string]any{"name": p.chart.Name, "from": "", "to": p.chart.Version, "origin": p.chart.origin}
	delete(out, "from")
	told, ok := out["outcome"].(map[string]any)
	if !ok {
		return
	}
	how := r.outcome.uninstalled
	if how == "" {
		how = "no"
	}
	told["left"], told["uninstalled"], told["uninstallReason"] = manifests.List(r.leaves()), how, r.outcome.reason
}
