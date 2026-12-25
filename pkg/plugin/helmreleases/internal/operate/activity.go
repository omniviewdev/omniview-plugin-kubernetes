package operate

import (
	"cmp"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// What the host shows of a run: the stages of the page of the run, what it rolls out, and what went wrong. All of it is
// read from the run, so the two say the same. The text of a program is in Log alone, which the host stores nowhere. No
// text of an event or of a Pod's status is in a run.

// stages are the parts of a run as the page names them. That of a hook ends with the name of the change.
var stages = []struct {
	id, title, deleting string
	phases              []string
}{
	{"prepare", "Prepare", "", []string{atCheck, atNamespace, atRecord}},
	{"crds", "CRDs", "", []string{atDefinitions}},
	{before, "Pre-", "Pre-delete", []string{before}},
	{apply, "Apply", "Delete", []string{apply}},
	{atWait, "Readiness", "Removal", []string{atWait}},
	{after, "Post-", "Post-delete", []string{after}},
	{atResult, "Record result", "", []string{atResult}},
}

const (
	reasonStopped = "Stopped"
	reasonTimeout = "Timeout"
	// of what belongs to no other group of its stage.
	objectsOf = "/objects"
)

// activity answers the run, or nothing: a mistake in here costs the caller no event. The caller holds its lock.
func (r *Run) activity(at sdk.ResourceAddress) (out *sdk.ActivityRun) {
	defer func() {
		if recover() != nil {
			out = nil
		}
	}()
	out = &sdk.ActivityRun{}
	r.tellsStages(out, at, "")
	out.Log = r.tail()
	switch {
	case r.undo != nil:
		r.undo.mu.Lock()
		defer r.undo.mu.Unlock()
		r.undo.tellsStages(out, at, "rollback/")
		if out.Log == nil {
			out.Log = r.undo.tail()
		}
	case r.phase == rollingBack || r.outcome != nil && r.outcome.rolledBack == refused:
		out.Phases = append(out.Phases, r.undoing("rollback", "Rollback", func(o *outcome) string { return o.rolledBack }))
	case r.phase == uninstalling || r.outcome != nil && r.outcome.uninstalled != "" && r.outcome.uninstalled != "no":
		out.Phases = append(out.Phases, r.undoing("uninstall", "Uninstall", func(o *outcome) string { return o.uninstalled }))
	}
	return out
}

// undoing is what follows a failure and has no steps of its own.
func (r *Run) undoing(id, title string, how func(*outcome) string) sdk.ActivityPhase {
	p := sdk.ActivityPhase{ID: id, Title: title, State: sdk.ActivityRunning}
	if r.outcome == nil {
		return p
	}
	switch how(r.outcome) {
	case succeeded:
		p.State = sdk.ActivityDone
	case stopped:
		p.State, p.Reason = sdk.ActivitySkipped, reasonStopped
	case unknown:
		p.State = sdk.ActivityUnknown
	case refused:
		p.State, p.Reason = sdk.ActivityFailed, "Refused"
	default:
		p.State = sdk.ActivityFailed
	}
	return p
}

func (r *Run) tellsStages(out *sdk.ActivityRun, at sdk.ResourceAddress, prefix string) {
	from := len(out.Phases)
	for _, stage := range stages {
		var own []*step
		for i := range r.steps {
			if slices.Contains(stage.phases, r.steps[i].phase) {
				own = append(own, &r.steps[i])
			}
		}
		if len(own) == 0 {
			continue
		}
		p := sdk.ActivityPhase{ID: prefix + stage.id, Title: stage.title}
		if strings.HasSuffix(p.Title, "-") {
			p.Title += r.plan.op.name
		}
		if r.plan.op == uninstalls && stage.deleting != "" {
			p.Title = stage.deleting
		}
		if prefix != "" {
			p.Title = "Rollback: " + p.Title
		}
		r.tellsStage(&p, own)
		out.Phases = append(out.Phases, p)
		if stage.id == apply || stage.id == atWait {
			r.tellsObjects(out, p.ID, own)
		}
	}
	r.tellsRollout(out, at, prefix)
	for i := range out.Phases[from:] {
		// Why nothing got ready is what its Pods say.
		if p := &out.Phases[from+i]; p.State == sdk.ActivityFailed && p.ID == prefix+atWait {
			for _, g := range out.Groups {
				if g.Phase == p.ID && g.State == sdk.ActivityFailed && g.Kind != "" {
					p.Reason = cmp.Or(g.Reason, p.Reason)
					break
				}
			}
		}
	}
}

func (r *Run) tellsStage(p *sdk.ActivityPhase, steps []*step) {
	var started, ended time.Time
	states := make(map[sdk.ActivityState]int)
	due := 0
	for _, s := range steps {
		if !s.started.IsZero() && (started.IsZero() || s.started.Before(started)) {
			started = s.started
		}
		if s.ended.After(ended) {
			ended = s.ended
		}
		if s.planned == skip {
			continue // It passes without doing anything.
		}
		due++
		state, reason := r.stood(s)
		if states[state]++; p.Reason == "" && state == sdk.ActivityFailed {
			p.Reason = reason
		}
	}
	switch {
	case states[sdk.ActivityFailed] != 0:
		p.State = sdk.ActivityFailed
	case states[sdk.ActivityUnknown] != 0:
		p.State = sdk.ActivityUnknown
	case states[sdk.ActivityRunning] != 0:
		p.State = sdk.ActivityRunning
	case states[sdk.ActivityDone] == due && due != 0:
		p.State = sdk.ActivityDone
	case r.over() || states[sdk.ActivitySkipped] == due:
		p.State = sdk.ActivitySkipped
	case states[sdk.ActivityDone] != 0:
		p.State = sdk.ActivityRunning
	default:
		p.State = sdk.ActivityWaiting
	}
	switch {
	case p.State == sdk.ActivitySkipped && r.why == errBySleep:
		p.Reason = reasonTimeout
	case p.State == sdk.ActivitySkipped && r.why != nil:
		p.Reason = reasonStopped
	case p.State == sdk.ActivityRunning && r.condition == stopping:
		p.Reason = "Stopping"
	}
	p.Started = moment(started)
	if p.State != sdk.ActivityRunning {
		p.Ended = moment(ended)
	} else if r.waits != nil {
		p.Until = moment(r.waits.limit.Until())
	}
}

// stood is how a step stands. What was under way when a person stopped the run did not fail by itself.
func (r *Run) stood(s *step) (sdk.ActivityState, string) {
	switch s.state {
	case queued:
		return sdk.ActivityWaiting, ""
	case active:
		return sdk.ActivityRunning, ""
	case passed:
		return sdk.ActivityDone, ""
	case skipped:
		return sdk.ActivitySkipped, ""
	case unknown:
		return sdk.ActivityUnknown, ""
	}
	switch {
	case s.result == stopped || s.result == "" && r.condition == stopped:
		return sdk.ActivitySkipped, reasonStopped
	case s.result == timedOut:
		return sdk.ActivityFailed, reasonTimeout
	case r.condition == refused:
		return sdk.ActivityFailed, "Refused"
	}
	return sdk.ActivityFailed, ""
}

// tellsObjects counts what is applied or deleted, and names what failed. A wait names what it gave up on and what has no
// Pods to tell of.
func (r *Run) tellsObjects(out *sdk.ActivityRun, phase string, steps []*step) {
	g := sdk.ActivityGroup{ID: phase + objectsOf, Title: "Objects", Phase: phase, State: sdk.ActivityWaiting}
	if steps[0].kind == "wait" {
		if r.outcome == nil {
			return
		}
		for _, id := range r.outcome.notReady {
			if r.rollsOut(id) {
				continue
			}
			g.State = sdk.ActivityFailed
			g.Failed, g.Total = g.Failed+1, g.Total+1
			out.Items = append(out.Items, sdk.ActivityItem{ID: phase + "/" + id, Group: g.ID, Title: nameIn(id), State: sdk.ActivityFailed, Reason: reasonTimeout})
		}
		if g.Total != 0 {
			out.Groups = append(out.Groups, g)
		}
		return
	}
	stands := sdk.ActivityPhase{}
	r.tellsStage(&stands, steps)
	g.State, g.Reason = stands.State, stands.Reason
	for _, s := range steps {
		if s.planned == skip || r.plan.op == uninstalls && s.planned != remove {
			continue // What an uninstall leaves is no work of it.
		}
		g.Total++
		switch state, _ := r.stood(s); state {
		case sdk.ActivityDone:
			g.Done++
		case sdk.ActivityFailed, sdk.ActivityUnknown:
			if state == sdk.ActivityFailed {
				g.Failed++
			}
			out.Items = append(out.Items, sdk.ActivityItem{ID: phase + "/" + s.object, Group: g.ID, Title: s.name, State: state, Message: s.text})
		}
	}
	if g.Total != 0 {
		out.Groups = append(out.Groups, g)
	}
}

func (r *Run) rollsOut(id string) bool {
	items, _ := r.rollout["items"].([]any)
	return slices.ContainsFunc(items, func(it any) bool { o, _ := it.(map[string]any); return o["id"] == id && o["hook"] == nil })
}

// tellsRollout gives each workload its Pods, in the words and with the counts of the page.
func (r *Run) tellsRollout(out *sdk.ActivityRun, at sdk.ResourceAddress, prefix string) {
	items, _ := r.rollout["items"].([]any)
	for _, it := range items {
		o := it.(map[string]any)
		id, hook, namespace := fieldOf(o, "id"), fieldOf(o, "hook"), fieldOf(o, "namespace")
		fresh, _ := o["new"].(map[string]any)
		former, _ := o["old"].(map[string]any)
		if fresh == nil {
			continue
		}
		g := sdk.ActivityGroup{
			ID: prefix + strings.TrimSpace(hook+" "+id), Title: fieldOf(o, "name"), Kind: fieldOf(o, "kind"), Phase: prefix + atWait,
			Done: counted(fresh["done"]), Failed: counted(fresh["failing"]), Old: counted(former["total"]),
			Resource: referenceTo(at, id, namespace, fieldOf(o, "name"), ""),
		}
		g.Total = max(counted(fresh["desired"]), g.Done+g.Failed)
		var own *step
		if hook != "" {
			own = r.at(before + ":" + id)
			if !strings.HasPrefix(hook, "pre-") {
				own = r.at(after + ":" + id)
			}
			g.Phase = prefix + own.phase
		}
		g.State, g.Reason = r.rolledOut(g, own)
		causes, _ := fresh["causes"].([]any)
		var all []string
		for i, cause := range causes {
			c := cause.(map[string]any)
			if i == 0 && g.State != sdk.ActivitySkipped {
				g.Reason = worded(fieldOf(c, "reason"))
			}
			all = append(all, worded(fieldOf(c, "reason"))+" "+strconv.FormatUint(uint64(counted(c["count"])), 10))
		}
		if len(all) > 1 {
			g.Message = strings.Join(all, ", ")
		}
		if attempts, _ := o["attempts"].(map[string]any); counted(attempts["failed"]) != 0 {
			g.Message = strconv.FormatUint(uint64(counted(attempts["failed"])), 10) + " of " + strconv.FormatUint(uint64(counted(attempts["limit"])), 10) + " attempts failed"
		}
		out.Groups = append(out.Groups, g)
		var going []sdk.ActivityItem
		for i, side := range []map[string]any{fresh, former} {
			out.MoreItems += counted(side["more"])
			pods, _ := side["items"].([]any)
			for _, pod := range pods {
				if it := itemOf(pod.(map[string]any), g.ID, prefix, at, namespace, i == 1); it.State == sdk.ActivitySkipped {
					going = append(going, it)
				} else {
					out.Items = append(out.Items, it)
				}
			}
		}
		out.Items = append(out.Items, going...)
	}
	out.MoreGroups += counted(r.rollout["more"])
}

// rolledOut is how a workload stands. While the run waits, a Pod that fails can still recover.
func (r *Run) rolledOut(g sdk.ActivityGroup, hook *step) (sdk.ActivityState, string) {
	own := hook
	if own == nil {
		own = r.at(atWait)
	}
	state, reason := r.stood(own)
	switch {
	case state != sdk.ActivityRunning && hook != nil:
		return state, reason
	case state == sdk.ActivityRunning && g.Failed != 0:
		return sdk.ActivityBlocked, ""
	case g.Failed != 0:
		return sdk.ActivityFailed, ""
	case state == sdk.ActivityDone, g.Done >= g.Total && g.Old == 0:
		return sdk.ActivityDone, ""
	}
	return state, reason
}

// worded says a reason of Kubernetes in the words of the page.
func worded(reason string) string {
	if reason == "ContainersNotReady" {
		return "Not ready"
	}
	return reason
}

func itemOf(pod map[string]any, group, prefix string, at sdk.ResourceAddress, namespace string, old bool) sdk.ActivityItem {
	out := sdk.ActivityItem{
		ID: prefix + fieldOf(pod, "uid"), Group: group, Title: fieldOf(pod, "name"), State: sdk.ActivityRunning, Old: old, Reason: worded(fieldOf(pod, "reason")),
		Resource: referenceTo(at, "/Pod//", namespace, fieldOf(pod, "name"), fieldOf(pod, "uid")),
	}
	switch word := fieldOf(pod, "word"); {
	case word == "failing" || pod["unstable"] == true:
		out.State = sdk.ActivityFailed
	case word == "ready" || word == "ended":
		out.State = sdk.ActivityDone
	case word == "stopping":
		// It was told to go, and the run does not wait for it. As running it would be unknown once the run is over.
		out.State, out.Reason = sdk.ActivitySkipped, "Going away"
	}
	if out.State != sdk.ActivityFailed {
		return out
	}
	var says []string
	if code, ok := pod["exitCode"].(int64); ok {
		says = append(says, "Exit "+strconv.FormatInt(code, 10)+".")
	}
	if n := counted(pod["restarts"]); n != 0 {
		says = append(says, count(int(n), "restart")+".")
	}
	if why := fieldOf(pod, "why"); why != "" {
		says = append(says, why)
	}
	out.Message = strings.Join(says, " ")
	return out
}

// typesOf are the types of what has Pods, by the start of an object's id.
var typesOf = map[string]string{
	"/Pod": "k8s:/pods", "apps/Deployment": "k8s:apps/deployments", "apps/StatefulSet": "k8s:apps/statefulsets", "apps/DaemonSet": "k8s:apps/daemonsets",
	"apps/ReplicaSet": "k8s:apps/replicasets", "batch/Job": "k8s:batch/jobs",
}

func referenceTo(at sdk.ResourceAddress, id, namespace, name, uid string) *sdk.ResourceReference {
	parts := strings.SplitN(id, "/", 3)
	if len(parts) != 3 || typesOf[parts[0]+"/"+parts[1]] == "" || at.Provider == "" || name == "" {
		return nil
	}
	out := &sdk.ResourceReference{Address: sdk.ResourceAddress{
		Provider: at.Provider, Authority: at.Authority, Type: typesOf[parts[0]+"/"+parts[1]], ID: name,
		Scope: []sdk.ScopeEntry{{Dimension: "namespace", Value: namespace}},
	}}
	if uid != "" {
		out.Incarnation = &uid
	}
	return out
}

// nameIn reads the kind and the name from the id of an object: group/kind/namespace/name.
func nameIn(id string) string {
	parts := strings.Split(id, "/")
	if len(parts) != 4 {
		return id
	}
	return parts[1] + "/" + parts[3]
}

func moment(at time.Time) string {
	if at.IsZero() {
		return ""
	}
	return at.UTC().Format(time.RFC3339)
}

func fieldOf(fields map[string]any, name string) string {
	text, _ := fields[name].(string)
	return text
}

func counted(value any) uint32 {
	n, _ := value.(int64)
	return uint32(min(max(n, 0), math.MaxUint32)) //nolint:gosec // It is bounded here.
}
