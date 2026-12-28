package operate

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"time"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"helm.sh/helm/v4/pkg/release/common"
	release "helm.sh/helm/v4/pkg/release/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/types"
	reviews "k8s.io/client-go/kubernetes/typed/authorization/v1"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/way"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/writeoutcome"
)

// quietAfter is how long a pending record has to rest before nothing speaks against that its client is dead.
const quietAfter = 10 * time.Minute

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
		hooks, alive := []any{}, false
		if r != nil {
			hooks, alive = look.hooksOf(r, key.Namespace)
		}
		// The record is written again and no object is touched, so the other store is only told.
		checks = append(checks, quietOf(head, alive), other.check(key))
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

// hooksOf answers the hooks that a record says are running, and whether one of them still does.
func (l *lane) hooksOf(r *release.Release, namespace string) (out []any, alive bool) {
	out = []any{}
	for _, h := range r.Hooks {
		if h.LastRun.Phase != release.HookPhaseRunning {
			continue
		}
		found, _ := idsOf(h.Manifest, namespace)
		infos, err := build(l.client, h.Manifest, false)
		if err != nil || len(infos) != 1 {
			continue
		}
		state := unknown
		live, err := read(infos[0])
		switch {
		case apierrors.IsNotFound(err):
			state = gone
		case err == nil:
			state = hookState(live)
		}
		alive = alive || state == active
		event := ""
		if len(h.Events) != 0 {
			event = manifests.Clip(h.Events[0].String(), 40)
		}
		out = append(out, map[string]any{"id": found.of(infos[0]).id, "event": event, "state": state})
	}
	return out, alive
}

func hookState(live map[string]any) string {
	status, _ := live["status"].(map[string]any)
	switch phase, _ := status["phase"].(string); phase {
	case "Succeeded":
		return succeeded
	case "Failed":
		return failed
	case "Pending", "Running":
		return active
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
	if n, _ := status["active"].(json.Number); n != "" && n != "0" {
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
		reads := newLane(ctx, access.Looking(), key.Namespace).plain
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
		r.SetStatus(common.StatusFailed, what+" \""+key.Name+"\" failed: marked as failed in Omniview")
		seen := &revisions{seen: map[string]string{p.head.name: p.head.version}, patient: true, ends: ctx}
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
