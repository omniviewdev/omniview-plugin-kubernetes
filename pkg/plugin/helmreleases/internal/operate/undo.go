package operate

import (
	"context"
	"maps"
	"slices"
	"strconv"
	"strings"
	"time"

	"helm.sh/helm/v4/pkg/release/common"
	release "helm.sh/helm/v4/pkg/release/v1"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// goBack rolls an upgrade that failed back to the revision that is deployed. It plans that rollback now, with every
// check of one, and runs it as any other. A plan that deletes more than was accepted is not run.
//
// It answers why nothing was rolled back. Else the rollback tells how it went itself.
func (x *execution) goBack(settled bool) (how, why string) {
	x.mu.Lock()
	dirty := x.dirty()
	_, _, lost := x.tally()
	x.mu.Unlock()
	switch {
	case !dirty:
		return "no", ""
	case !settled:
		return refused, "The result of the upgrade could not be stored."
	case lost != 0:
		return refused, "A request without an answer can still change " + count(lost, "object") + "."
	}
	x.change(func() { x.phase = rollingBack })
	p, text := x.planBack()
	if x.wakes() != nil {
		return x.notUndone()
	}
	if text != "" {
		return refused, text
	}
	back := newRun(x.from, p)
	back.sees, back.charts = x.sees, x.charts
	back.home = back.origin("")
	x.change(func() { x.undo = back })
	x.onStop(func(why error) { back.stop(why) })
	func() {
		defer back.recovers()
		back.work(x.leased, x.access)
	}()
	return "", ""
}

// elsewhere is why nothing is rolled back that another client changed.
const elsewhere = "The release was changed by another client."

func (x *execution) planBack() (*plan, string) {
	ctx, cancel := context.WithTimeout(x.until, 3*time.Minute)
	defer cancel()
	options := x.plan.options
	options.To, options.OnFailure, options.Strategy, options.Storage, options.Note = x.plan.base.revision, Leave, "", x.plan.storage, "" // The note was about the upgrade.
	w := &work{ctx: ctx, from: x.access.Looking(), key: x.Key, op: rollbacks, Options: options, hooked: hookedBy(x.Run), agreed: x.agreed()}
	if err := w.do(false); err != nil {
		return nil, explain(err, "the objects of the release").text
	}
	if w.headMark.revision != x.plan.result() || w.headMark.uid != string(x.record) || w.headMark.status != common.StatusFailed.String() || w.targetMark.uid != x.plan.base.uid || w.who != x.plan.who {
		return nil, elsewhere
	}
	if !w.lost.in(x.undoes()) {
		return nil, "That would delete other data than the plan named. " + w.lost.said()
	}
	p, _ := x.from.keep(w)
	if p.input == nil {
		var texts []string
		for _, c := range w.checks {
			if c.stops() {
				texts = append(texts, c.text)
			}
		}
		return nil, strings.Join(texts, " ")
	}
	return p, ""
}

// undoes is what the plan said that a rollback deletes, with the objects that this run made since.
func (x *execution) undoes() loss {
	out := x.plan.undone
	out.uids = maps.Clone(out.uids)
	for _, o := range x.plan.objects {
		if x.at("apply:"+o.id).result == "created" {
			out.is(o.id, o.who.uid)
		}
	}
	return out
}

// in says that somebody who accepted another loss accepted all of this one. What was not there then has no uid yet: the
// change makes it.
func (l loss) in(accepted loss) bool {
	missing := func(from []string) func(string) bool {
		return func(it string) bool { return !slices.Contains(from, it) }
	}
	for id, uid := range l.uids {
		if was := accepted.uids[id]; was != "" && was != uid {
			return false
		}
	}
	return !slices.ContainsFunc(l.ids, missing(accepted.ids)) && !slices.ContainsFunc(l.open, missing(accepted.open))
}

// goesBack says what a rollback after a failure deletes: what the upgrade makes, and what sets let go of when they
// shrink again. It is said before, so that one yes covers it. The rollback itself looks at what is there then.
func (w *work) goesBack() error {
	if w.op != upgrades || w.OnFailure != RollBack || w.deployed == nil {
		return nil
	}
	for _, o := range w.objects {
		spec, _ := o.after["spec"].(map[string]any)
		policy, _ := spec["persistentVolumeClaimRetentionPolicy"].(map[string]any)
		switch {
		case o.action == create && custom(o) && o.Kind != definition:
			w.undone.doubt(o.id, o.name())
		case o.action == create && o.Kind == "StatefulSet":
			if policy["whenDeleted"] == "Delete" && len(templatesOf(spec)) != 0 {
				w.undone.add(o.id, o.name())
				w.undone.claims(o, spec, 0, whole(spec["replicas"], 1))
			}
		case o.action == create:
			switch o.Kind {
			case "PersistentVolumeClaim", "PersistentVolume", "Namespace", definition:
				w.undone.add(o.id, o.name())
			}
		case o.action == change && o.Kind == "StatefulSet" && o.former != nil:
			// What the rollback sets is the policy and the number of the former revision, where it states them.
			former, err := plain(o.former.Object)
			if err != nil {
				continue
			}
			was, _ := former["spec"].(map[string]any)
			if own, ok := was["persistentVolumeClaimRetentionPolicy"].(map[string]any); ok {
				policy = own
			}
			if back := whole(was["replicas"], -1); back >= 0 && policy["whenScaled"] == "Delete" {
				w.undone.claims(o, spec, back, whole(spec["replicas"], 1))
			}
		}
	}
	var hooks []any
	var risks []risk
	for _, event := range []release.HookEvent{rollbacks.pre, rollbacks.post} {
		for _, h := range hooksFor(w.deployed, event) {
			infos, err := build(w.dry.client, h.Manifest, false)
			if err != nil || len(infos) != 1 {
				continue // The plan of the rollback refuses it.
			}
			found, _ := idsOf(h.Manifest, w.key.Namespace)
			it := &hook{object: &object{Object: objectOf(infos[0]), id: found.of(infos[0]).id, gvr: infos[0].Mapping.Resource}, event: event, weight: h.Weight, policies: h.DeletePolicies, versus: "same"}
			if live, err := read(infos[0]); err == nil {
				it.exists, it.is, it.who = true, live, identityOf(live)
				if other, _ := owner(live, w.key.Name, w.key.Namespace); other == "" && manager(live) == "" && !w.provesHook(it) {
					w.strangeHook(it)
				}
				if r, _ := riskOf(it.object, true); r.direct || r.custom {
					risks = append(risks, r)
				}
			}
			w.backHooks = append(w.backHooks, it)
			hooks = append(hooks, it.answer())
		}
	}
	if err := w.ctx.Err(); err != nil {
		return err
	}
	if len(risks) != 0 {
		more, err := losses(w.ctx, w.reads, w.key, risks)
		if err != nil {
			return err
		}
		for i, id := range more.ids {
			w.undone.add(id, more.names[i])
			w.undone.is(id, more.uids[id])
		}
		for _, words := range more.open {
			w.undone.doubt("", words)
		}
	}
	if err := w.claimsNow(&w.undone); err != nil {
		return err
	}
	text := "When the upgrade fails after it changed something, it is stored as failed and rolled back to revision " + strconv.Itoa(w.baseMark.revision) + ", with every check of a rollback. A stop does not roll back." +
		" This choice is the yes to that. It covers the objects that this plan names, as they are now, and what the upgrade makes. It also covers objects and hooks that the API server does not try then. Another object of the same name, or more data, is not covered, and then nothing is rolled back."
	if w.undone.some() {
		text += " That deletes what the upgrade made. " + w.undone.said()
	}
	w.upgrade.undo = map[string]any{
		"to": int64(w.baseMark.revision), "result": int64(w.headMark.revision + 2), "hooks": append([]any{}, hooks...), "deletesData": manifests.List(w.undone.ids), "deletesDataOpen": manifests.List(w.undone.open), "text": text,
	}
	return nil
}

// claims adds the claims of some replicas of a set.
func (l *loss) claims(o *object, spec map[string]any, from, to int64) {
	start := int64(0)
	if ordinals, ok := spec["ordinals"].(map[string]any); ok {
		start = whole(ordinals["start"], 0)
	}
	to = min(to, from+maxNotUndone)
	for _, template := range templatesOf(spec) {
		for n := from; n < to; n++ {
			name := template + "-" + o.Name + "-" + strconv.FormatInt(start+n, 10)
			l.add("/PersistentVolumeClaim/"+o.Namespace+"/"+name, "PersistentVolumeClaim/"+name)
		}
	}
}

func templatesOf(spec map[string]any) []string {
	all, _ := spec["volumeClaimTemplates"].([]any)
	var out []string
	for _, t := range all {
		template, _ := t.(map[string]any)
		metadata, _ := template["metadata"].(map[string]any)
		if name, _ := metadata["name"].(string); name != "" {
			out = append(out, name)
		}
	}
	return out
}

// rightsBack are what the rollback after a failure needs beside the upgrade.
func (w *work) rightsBack(need func(o *object, verbs ...string)) {
	if w.op != upgrades || w.OnFailure != RollBack {
		return
	}
	for _, o := range w.objects {
		switch o.action {
		case create:
			need(o, "delete")
		case remove, gone:
			need(o, "create")
		case notOurs:
			need(o, "patch")
		}
	}
	for _, o := range w.becomes {
		need(o, "get", "create", "patch")
	}
	for _, h := range w.backHooks {
		need(h.object, "get", "list", "watch", "create", "delete")
	}
}
