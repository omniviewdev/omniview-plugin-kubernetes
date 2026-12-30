package operate

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"strings"
	"time"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"helm.sh/helm/v4/pkg/release/common"
	release "helm.sh/helm/v4/pkg/release/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	reviews "k8s.io/client-go/kubernetes/typed/authorization/v1"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/way"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/writeoutcome"
)

// quietAfter is how long a pending record has to rest before nothing speaks against that its client is dead.
const quietAfter = 10 * time.Minute

// deletedAfter is how long past its deletion time an object still counts as at work. That time of a Job leaves its Pods none
// to end, and it is of the clock of the server.
const deletedAfter = 2 * time.Minute

// Recorded is what storage says of a release that no run is known of.
type Recorded struct {
	Key      Key
	Revision int
	Status   string
}

// Object answers it in the format of a run.
func (r Recorded) Object() map[string]any {
	state, revision := "recorded", strconv.Itoa(r.Revision)
	text := "Omniview knows of no run. The record of revision " + revision + " says " + manifests.Clip(r.Status, 40) + "."
	if pending(r.Status) {
		state = unknown
		text = "The record of revision " + revision + " says " + r.Status + ". Another client works on it, or it ended without a result. Omniview does not see which."
	}
	return map[string]any{
		"metadata": map[string]any{"name": r.Key.Name, "namespace": r.Key.Namespace}, "source": "storage", "state": state, "text": text,
		"record":   map[string]any{"revision": int64(r.Revision), "status": manifests.Clip(r.Status, manifests.MaxText)},
		"recovery": map[string]any{"possible": pending(r.Status)},
	}
}

// Look reads what storage says of a release.
func (o *Operations) Look(ctx context.Context, from host.Connection, key Key) (found Recorded, storage string, err error) {
	err = within(ctx, from, func(ctx context.Context, access way.Looking) error {
		in, stored, _, err := find(ctx, newLane(ctx, access, key.Namespace).plain, key, "")
		if err != nil {
			return err
		}
		found, storage = Recorded{key, stored[0].revision, stored[0].status}, in.kind
		return nil
	})
	return found, storage, err
}

// PlanRecovery answers what marking a pending record as failed means, and changes nothing.
func (o *Operations) PlanRecovery(ctx context.Context, from host.Connection, key Key, storage string) (answer map[string]any, err error) {
	err = within(ctx, from, func(ctx context.Context, access way.Looking) error {
		look := newLane(ctx, access, key.Namespace)
		reads := look.plain
		in, stored, other, err := find(ctx, reads, key, storage)
		if err != nil {
			return namesRight(err)
		}
		head := stored[0]
		if !pending(head.status) {
			return refusal("CONFLICT", "storage", "Revision "+strconv.Itoa(head.revision)+" is "+manifests.Clip(head.status, 40)+". Only a pending record can be recovered.")
		}
		p := &plan{id: rand.Text(), op: recoveries, key: key, storage: in.kind, expires: o.clock.For(planLives), head: head, session: access.Session()}
		if p.who, err = whoami(ctx, reads); err != nil {
			return err
		}
		if at := slices.IndexFunc(stored, func(m mark) bool { return m.status == common.StatusDeployed.String() }); at >= 0 {
			p.deployed = stored[at]
		}
		revision := strconv.Itoa(head.revision)
		checks := []check{{id: "record", state: pass, blocks: true, text: "Revision " + revision + " is the newest one, and it is " + head.status + "."}}
		r, err := in.read(ctx, head)
		switch {
		case errors.Is(err, errUnreadable):
			checks[0].state, checks[0].text = fail, "The record of revision "+revision+" cannot be read, so it cannot be written again."
		case err != nil:
			return err
		}
		mine := check{id: "run", state: pass, blocks: true, text: "No run of Omniview holds this release."}
		if _, busy := working.Load(types.UID(head.uid)); busy || o.running(key) {
			mine.state, mine.text = fail, "Omniview changes this release now. Stop that run instead."
		}
		checks = append(checks, mine)
		client, err := reviews.NewForConfigAndClient(reads.config, reads.client)
		if err != nil {
			return err
		}
		write := right{verb: "update", namespace: key.Namespace}
		write.kind.Resource = in.resource()
		writes := check{id: "storage", state: pass, blocks: true, text: "This login may write the record."}
		if refused, unsure := allowed(ctx, client, write, []string{head.name}); refused {
			writes.state, writes.text, writes.needs = fail, "This login may not "+write.String()+".", []string{write.String()}
		} else if unsure {
			writes.state, writes.text = unknown, "The cluster did not say whether this login may write the record."
		}
		checks = append(checks, writes)
		var ran []ranHook
		if r != nil {
			ran = look.hooksOf(r, key.Namespace)
		}
		hooks := make([]any, len(ran))
		for i, h := range ran {
			hooks[i] = map[string]any{"id": h.id, "event": h.event, "state": h.state}
		}
		// The record is written again and no object is touched, so the other store is only told.
		checks = append(checks, haveEnded(ran), quietOf(head, false), other.check(key))
		ready, told := true, make([]any, len(checks))
		for i, c := range checks {
			told[i] = c.answer()
			ready = ready && !c.stops()
		}
		warnings := []any{}
		if p.deployed.name == "" {
			warnings = append(warnings, warning{id: "noDeployed", text: "No revision is deployed", detail: "After this the newest revision is failed. An upgrade starts from its content."}.answer())
		}
		summary := "Marks r" + revision + " as failed."
		p.digest = o.sum([]any{key, in.kind, head.revision, head.uid, head.version, summary})
		p.input = map[string]any{"plan": p.id, "digest": p.digest, "release": key.Namespace + "/" + key.Name, "revision": int64(head.revision), "summary": summary}
		answer = map[string]any{
			"operation": "recover", "plan": p.id, "digest": p.digest, "made": stamp(time.Now()), "expires": stamp(p.expires.Until()),
			"release": map[string]any{"namespace": key.Namespace, "name": key.Name}, "storage": in.kind, "record": revisionAnswer(head, r), "deployed": revisionAnswer(p.deployed, nil),
			"writer": manifests.Clip(head.writer, 128), "lastWrite": stamp(head.written), "hooks": hooks,
			"safeWhen": []any{
				"No helm command, CI job or GitOps controller still works on this release. Omniview cannot see them.",
				"A client that still works goes on after this, and can write over the result.",
			},
			"summary": summary, "ready": ready, "checks": told, "warnings": warnings,
		}
		if ready {
			answer["execute"] = map[string]any{"action": RecoverAction, "input": p.input}
			o.remember(p)
		}
		return nil
	})
	return answer, err
}

// ranHook is an object of a hook that a record says is running, and what the cluster says of it.
type ranHook struct {
	// id is empty where the API server makes up the name.
	id, name, event, state string
	// awaited says that Helm waits until an object of this kind ends. Every other kind is done for it once it is made.
	awaited bool
	// leaving says that somebody deleted it, and it is still there.
	leaving bool
	// err is why the cluster did not say the state.
	err error
}

func (h ranHook) atWork() bool { return h.state == active }

// haveEnded says whether a hook speaks against that nothing works on the release any more. Only what a person can end
// blocks: a Job or a Pod that still runs can be deleted, and a cluster that does not answer can be asked again. What
// stays after its deletion, or has a name that only the cluster knows, blocks nobody.
func haveEnded(hooks []ranHook) check {
	for _, c := range []struct {
		is               func(ranHook) bool
		state, one, many string
	}{
		{func(h ranHook) bool { return h.atWork() && h.awaited && !h.leaving }, fail, "Hook $ has not ended: wait, or delete it if stuck.", "Hooks $ have not ended: wait, or delete them if stuck."},
		{func(h ranHook) bool { return h.atWork() && h.awaited }, fail, "Hook $ is being deleted and can still run: check again soon.", "Hooks $ are being deleted and can still run: check again soon."},
		{func(h ranHook) bool { return h.err != nil && h.awaited && !apierrors.IsForbidden(h.err) }, fail, "The cluster did not say whether hook $ has ended. Check again.", "The cluster did not say whether hooks $ have ended. Check again."},
		{func(h ranHook) bool { return h.err != nil && h.awaited }, unknown, "This login may not read hook $: look at it with one that may.", "This login may not read hooks $: look at them with one that may."},
		{func(h ranHook) bool { return h.state == unknown && h.awaited }, unknown, "Nobody knows whether hook $ has ended.", "Nobody knows whether hooks $ have ended."},
		{func(h ranHook) bool { return h.state == gone && h.awaited }, unknown, "Hook $ is not there: it ended and was deleted, or it is about to start.", "Hooks $ are not there: they ended and were deleted, or they are about to start."},
		{ranHook.atWork, unknown, "Helm does not wait for hook $, but it can still be at work.", "Helm does not wait for hooks $, but they can still be at work."},
	} {
		var ids, called []string
		for _, h := range hooks {
			if !c.is(h) {
				continue
			}
			if called = append(called, h.name); h.id != "" {
				ids = append(ids, h.id)
			}
		}
		if len(called) != 0 {
			return check{id: "hooks", state: c.state, blocks: true, objects: ids, text: strings.Replace(number(len(called), c.one, c.many), "$", list(called), 1)}
		}
	}
	return check{id: "hooks", state: pass, blocks: true, text: "No hook of this operation is at work."}
}

// hooksOf answers the hooks that a record says are running, as the cluster has them now. A rollback copies hooks with their
// last run, so one that began before the operation of the record is of an older one. An uninstall keeps the time of the
// deployment, which can be of another client's clock, and has its own beside it.
func (l *lane) hooksOf(r *release.Release, namespace string) (out []ranHook) {
	since := r.Info.LastDeployed
	if r.Info.Status == common.StatusUninstalling {
		since = r.Info.Deleted
	}
	for _, h := range r.Hooks {
		if h.LastRun.Phase != release.HookPhaseRunning {
			continue
		}
		if began := h.LastRun.StartedAt; !began.IsZero() && began.Before(since) {
			continue
		}
		event := ""
		if len(h.Events) != 0 {
			event = manifests.Clip(h.Events[0].String(), 40)
		}
		found, entries := idsOf(h.Manifest, namespace)
		infos, err := build(l.client, h.Manifest, false)
		if err != nil {
			if !explain(err, "it").away { // Nobody gets another answer for this manifest.
				err = nil
			}
			if len(entries) == 0 {
				out = append(out, ranHook{name: h.Kind, event: event, state: unknown, awaited: true})
			}
			for _, e := range entries {
				out = append(out, ranHook{id: e.ID(), name: e.Kind + "/" + e.Name, event: event, state: unknown, awaited: ends(gvkOf(e.APIVersion, e.Kind)), err: err})
			}
			continue
		}
		for _, info := range infos {
			it := ranHook{id: found.of(info).id, name: objectName(info), event: event, state: unknown, awaited: ends(info.Mapping.GroupVersionKind)}
			if info.Name == "" {
				it.id, it.name = "", info.Mapping.GroupVersionKind.Kind
				if made, err := meta.Accessor(info.Object); err == nil && made.GetGenerateName() != "" {
					it.name += "/" + made.GetGenerateName() + "*"
				}
				out = append(out, it)
				continue
			}
			live, err := read(info)
			switch {
			case apierrors.IsNotFound(err):
				it.state = gone
			case err != nil:
				it.err = err
			default:
				it.state, it.leaving = hookState(live), metadataIn(live)["deletionTimestamp"] != nil
			}
			out = append(out, it)
		}
	}
	return out
}

// ends says that an object of this kind comes to an end, which Helm waits for when it is a hook.
func ends(kind schema.GroupVersionKind) bool {
	return kind.Group == "batch" && kind.Kind == "Job" || kind.Group == "" && kind.Kind == "Pod"
}

func hookState(live map[string]any) string {
	status, _ := live["status"].(map[string]any)
	phase, _ := status["phase"].(string)
	switch phase {
	case "Succeeded":
		return succeeded
	case "Failed":
		return failed
	}
	conditions, _ := status["conditions"].([]any)
	for _, c := range conditions {
		condition, _ := c.(map[string]any)
		if condition["status"] == "True" && condition["type"] == "Complete" {
			return succeeded
		}
		if condition["status"] == "True" && condition["type"] == "Failed" {
			return failed
		}
	}
	// A finalizer or a lost node can hold it for good.
	deleted, _ := metadataIn(live)["deletionTimestamp"].(string)
	if at, err := time.Parse(time.RFC3339, deleted); err == nil && time.Since(at) > deletedAfter {
		return unknown
	}
	if n, _ := status["active"].(json.Number); phase == "Pending" || phase == "Running" || n != "" && n != "0" {
		return active
	}
	// A Job has no Pod before its first try and between two of them. A next one comes, but not while it is suspended.
	spec, _ := live["spec"].(map[string]any)
	if live["kind"] == "Job" && spec["suspend"] != true {
		return active
	}
	return unknown
}

// Recover marks the pending record of a plan as failed, if it is still the very same.
func (o *Operations) Recover(ctx context.Context, from host.Connection, key Key, input map[string]any) (map[string]any, error) {
	p, err := o.approve(key, input, recoveries)
	if err != nil {
		return nil, err
	}
	defer o.release(key)
	changed := refusal("CONFLICT", "plan", "The record changed since the plan was made. Another client works on this release. Nothing was changed.")
	err = way.Change(ctx, from, func(leased context.Context, access way.Changing) error {
		ctx, cancel := context.WithCancel(ctx)
		defer cancel()
		defer context.AfterFunc(leased, cancel)()
		look := newLane(ctx, access.Looking(), key.Namespace)
		reads := look.plain
		if same, err := p.sameLogin(ctx, access.Session(), reads); err != nil {
			return err
		} else if !same {
			return refusal("CONFLICT", "plan", anotherLogin+" Nothing was changed. Plan again.")
		}
		in, stored, _, err := find(ctx, reads, key, p.storage)
		if err != nil {
			return namesRight(err)
		}
		if !stored[0].is(p.head) {
			return changed
		}
		r, err := in.read(ctx, stored[0])
		if apierrors.IsConflict(err) {
			return changed
		}
		if err != nil {
			return err
		}
		what := map[common.Status]string{common.StatusPendingRollback: "Rollback", common.StatusPendingUpgrade: "Upgrade", common.StatusUninstalling: "Uninstall"}[r.Info.Status]
		if what == "" {
			what = "Release"
		}
		held, info := *r, *r.Info // As it was read: what the hooks are of depends on the status.
		held.Info = &info
		r.SetStatus(common.StatusFailed, what+" \""+key.Name+"\" failed: marked as failed in Omniview")
		seen := &revisions{seen: map[string]string{p.head.name: p.head.version}, patient: true, ends: ctx, may: func() error {
			// A hook can begin at any time. The record says so before its object is there, and does not change then.
			if hooks := haveEnded(look.hooksOf(&held, key.Namespace)); hooks.stops() {
				return refusal("CONFLICT", "hooks", hooks.text+" Nothing was changed.")
			}
			return nil
		}}
		to, err := newLedger(ctx, access, in)
		if err != nil {
			return err
		}
		if err := to.driver(seen).Update(p.head.name, r); err != nil {
			// Asked first: a later try can meet a conflict of the very write whose answer was lost.
			if errors.Is(err, errUnsure) {
				return writeoutcome.Unknown(sdk.NewError("UNAVAILABLE", "The answer to the write was lost. Nobody knows whether the record says failed now. Plan again to see it."))
			}
			if apierrors.IsConflict(err) || apierrors.IsNotFound(err) {
				return changed
			}
			if hook := (*sdk.ResourceOperationError)(nil); errors.As(err, &hook) {
				return hook
			}
			return writeoutcome.Mark(err, sdk.NewError("UNAVAILABLE", "The record could not be written. "+explain(err, in.resource()+" in "+key.Namespace).text))
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	o.tell(true)
	return map[string]any{"revision": int64(p.head.revision), "status": common.StatusFailed.String()}, nil
}
