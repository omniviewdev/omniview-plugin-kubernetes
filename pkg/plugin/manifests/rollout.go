package manifests

import (
	"cmp"
	"context"
	"reflect"
	"slices"
	"strconv"
	"time"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/health"
)

const (
	maxRolling       = 20  // workloads
	maxRollingPods   = 200 // over all of them
	maxRollingCauses = 10  // of one side
	revisionHash     = "controller-revision-hash"
)

// Rolling is a workload that a change rolls out, or the object of a hook that it ran.
type Rolling struct {
	Object
	// ID names it as its step does.
	ID string
	// Hook is the event of a hook, and UID the one of the object that it made. Another object of the name is not it.
	Hook, UID string
}

// Fallen is a new Pod of a change that fails, or that runs and is not ready, and the log that says why.
type Fallen struct {
	// Of is the ID of the Rolling, and Reason the word that its cause is counted under.
	Of, Reason, Namespace, Pod, UID, Container string
	// Failed is false for a Pod that is only not ready.
	Failed bool
	// Previous says that the log is the one before the last start. Ended is when that container ended, or zero.
	Previous bool
	Ended    time.Time
}

// RunsPods says that a kind has Pods which somebody here can find.
func (o Object) RunsPods() bool { return health.Judged(o.group(), o.Kind) }

// Rollout follows the Pods of what a change rolls out, through shared watches. It ends with Close.
type Rollout struct {
	session *Session
	of      []Rolling
	fallen  []Fallen
	// left is the last state of each hook: Helm can delete its object as soon as it ended.
	left  map[string]*rolled
	since time.Time // when the change began
	// timer pokes when a container that crashed has stayed up for long enough.
	timer *time.Timer
	poke  func()
}

// staysUp is how long a container that crashed has to run before nobody calls it failing any more, where its workload
// says nothing of that.
const staysUp = 30 * time.Second

// look is one reading of the Pods.
type look struct {
	since, now time.Time
	due        time.Time
	staysUp    time.Duration // of the workload that is looked at
}

// OpenRollout calls poke when Read can answer something new.
func OpenRollout(ctx context.Context, from cluster.Connection, since time.Time, pause func(int) time.Duration, poke func()) *Rollout {
	s := OpenSession(ctx, from, pause, poke)
	s.rollout = true
	return &Rollout{session: s, left: make(map[string]*rolled), since: since, poke: poke}
}

func (r *Rollout) Close() {
	r.sleep(time.Time{})
	r.session.Close()
}

// sleep sets the timer for the time when the same Pods say something else.
func (r *Rollout) sleep(due time.Time) {
	if r.timer != nil {
		r.timer.Stop()
		r.timer = nil
	}
	if !due.IsZero() {
		r.timer = time.AfterFunc(time.Until(due), r.poke)
	}
}

// Read answers the state of the Pods now. Nothing in it is a text that a program, an event or a manifest wrote.
func (r *Rollout) Read(ctx context.Context, of []Rolling) (map[string]any, error) {
	fresh := !slices.Equal(of, r.of)
	r.of = slices.Clone(of)
	set := Set{Of: "change", Owner: func(*unstructured.Unstructured) (string, string) { return "", "" }, Objects: make([]Planned, len(of))}
	for i := range of {
		set.Objects[i].Object = of[i].Object
	}
	state, err := r.session.Read(ctx, set, fresh)
	if err != nil {
		return nil, err
	}
	at := &look{since: r.since, now: time.Now()}
	defer func() { r.sleep(at.due) }()
	var why gap
	var items []*rolled
	for i := range state.Objects {
		o := &state.Objects[i]
		id := of[i].Hook + " " + o.ID
		item, g := r.item(o, of[i], at)
		switch {
		case item != nil:
			if of[i].Hook != "" {
				r.left[id] = item
			}
		case !g.none():
			why = cmp.Or(why, g)
		case r.left[id] != nil && r.left[id].fields["new"] != nil:
			item = &rolled{fields: r.left[id].fields, rank: r.left[id].rank}
		}
		if item != nil {
			items = append(items, item)
		}
	}
	slices.SortStableFunc(items, func(a, b *rolled) int { return a.rank - b.rank })
	out := map[string]any{"state": "known", "more": int64(max(0, len(items)-maxRolling))}
	if !why.none() {
		out = why.object()
		out["more"] = int64(max(0, len(items)-maxRolling))
	}
	r.fallen = nil
	room := maxRollingPods
	listed := make([]any, min(len(items), maxRolling))
	for i := range listed {
		if items[i].sides != nil { // Else it is a last state, which has its Pods already.
			items[i].fields["new"], items[i].fields["old"] = items[i].sides[0].object(&room), nil
			if old := items[i].sides[1]; old.total != 0 || old.desired != 0 {
				items[i].fields["old"] = old.object(&room)
			}
			for _, pod := range items[i].sides[0].pods {
				if pod.fallen != nil {
					pod.fallen.Of, _ = items[i].fields["id"].(string)
					r.fallen = append(r.fallen, *pod.fallen)
				}
			}
		}
		listed[i] = items[i].fields
	}
	out["items"] = listed
	return out, nil
}

// Fallen answers what fails in the last state that Read gave, in its order.
func (r *Rollout) Fallen() []Fallen { return r.fallen }

// SameRollout says that nothing of two states differs.
func SameRollout(a, b map[string]any) bool { return reflect.DeepEqual(a, b) }

type rolled struct {
	fields map[string]any
	sides  []*side // the new one and the old one
	rank   int
}

// item answers nothing for what is not there, and why when nobody can know.
func (r *Rollout) item(o *LiveObject, of Rolling, at *look) (*rolled, gap) {
	switch {
	case o.State == Absent, o.State == NotServed, o.State == Observed && of.UID != "" && o.UID != of.UID:
		return nil, gap{}
	case o.State == Denied:
		return nil, gap{needs: o.Needs}
	case o.State != Observed:
		return nil, gap{reason: cmp.Or(o.Reason, reasonOpening)}
	case o.Unfollowed:
		return nil, o.gap
	}
	b := r.session.board
	found, there, g := b.find(o.served.Kind, Key{o.Namespace, o.Name})
	if !there {
		return nil, g
	}
	object := found.object.Object
	if at.staysUp = time.Duration(numberAt(object, "spec", "minReadySeconds")) * time.Second; at.staysUp <= 0 {
		at.staysUp = staysUp
	}
	sides, sided, g := b.sidesOf(o, object, at)
	if !g.none() {
		return nil, g
	}
	out := &rolled{sides: sides, rank: 2, fields: map[string]any{"id": of.ID, "kind": o.Kind, "name": o.Name, "namespace": o.Namespace, "sided": sided}}
	if of.Hook != "" {
		out.fields["hook"] = of.Hook
	}
	if o.served.Kind == jobKind {
		limit, ok, _ := unstructured.NestedInt64(object, "spec", "backoffLimit")
		if !ok {
			limit = 6 // What Kubernetes takes when nothing is said.
		}
		out.fields["attempts"] = map[string]any{"failed": numberAt(object, "status", "failed"), "limit": limit + 1}
	}
	switch {
	case sides[0].failing+sides[1].failing != 0:
		out.rank = 0
	case sides[0].ready < sides[0].desired || sides[1].total != 0:
		out.rank = 1
	}
	return out, gap{}
}

// side is the new Pods of a workload, or the old ones.
type side struct {
	ready, desired, total, failing int64
	done                           int64 // of ready and ended ones, those that do not fail
	causes                         map[string]int64
	pods                           []rollingPod
}

type rollingPod struct {
	name   string
	rank   int
	fields map[string]any
	fallen *Fallen
}

// sidesOf finds the Pods of a workload by the UID of their owner, and says which are new when somebody can tell: by the
// ReplicaSet that a Deployment rolls out, by the revision that a StatefulSet names, and by the newest one of a DaemonSet.
func (b *board) sidesOf(o *LiveObject, object map[string]any, at *look) (sides []*side, sided bool, _ gap) {
	fresh, old := &side{desired: 1}, &side{}
	sides = []*side{fresh, old}
	// Until the controller saw the change, what it says is new is not.
	seen := numberAt(object, "status", "observedGeneration") >= numberAt(object, "metadata", "generation")
	add := func(owner, hash string) gap {
		found, g := b.ownedBy(podKind, o.Namespace, owner)
		for _, pod := range found {
			of := fresh
			if hash != "" && textAt(pod.object.Object, "metadata", "labels", revisionHash) != hash {
				of = old
			}
			of.add(pod, o.served.Kind, at)
		}
		return g
	}
	switch o.served.Kind {
	case podKind:
		pod, _, g := b.find(podKind, Key{o.Namespace, o.Name})
		if g.none() {
			fresh.add(pod, podKind, at)
		}
		return sides, false, g
	case jobKind:
		fresh.desired = max(1, numberAt(object, "spec", "completions"))
		return sides, false, add(o.UID, "")
	case deploymentKind:
		fresh.desired = desiredOf(object)
		sets, g := b.ownedBy(replicaSetKind, o.Namespace, o.UID)
		if !g.none() {
			return nil, false, g
		}
		newest := newestOf(sets, func(s *unstructured.Unstructured) int64 {
			n, _ := strconv.ParseInt(textAt(s.Object, "metadata", "annotations", "deployment.kubernetes.io/revision"), 10, 64)
			return n
		})
		if len(sets) == 0 { // None was made yet, and there can still be no right to read the Pods.
			return sides, false, add(o.UID, "")
		}
		for _, set := range sets {
			into := fresh
			if seen && string(set.object.GetUID()) != newest {
				into = old
				old.desired += numberAt(set.object.Object, "spec", "replicas")
			}
			found, g := b.ownedBy(podKind, o.Namespace, string(set.object.GetUID()))
			if !g.none() {
				return nil, false, g
			}
			for _, pod := range found {
				into.add(pod, deploymentKind, at)
			}
		}
		return sides, seen, gap{}
	case statefulKind:
		fresh.desired = desiredOf(object)
		hash := ""
		if seen {
			hash = textAt(object, "status", "updateRevision")
		}
		g := add(o.UID, hash)
		old.desired = old.total
		return sides, hash != "", g
	case daemonSetKind:
		fresh.desired = numberAt(object, "status", "desiredNumberScheduled")
		hash := ""
		if revisions, g := b.ownedBy(revisionKind, o.Namespace, o.UID); seen && g.none() {
			newest := newestOf(revisions, func(r *unstructured.Unstructured) int64 { return numberAt(r.Object, "revision") })
			for _, r := range revisions {
				if string(r.object.GetUID()) == newest {
					hash = textAt(r.object.Object, "metadata", "labels", revisionHash)
				}
			}
		}
		g := add(o.UID, hash)
		old.desired = old.total
		return sides, hash != "", g
	}
	fresh.desired = desiredOf(object)
	return sides, false, add(o.UID, "")
}

func desiredOf(object map[string]any) int64 {
	n, ok, _ := unstructured.NestedInt64(object, "spec", "replicas")
	if !ok {
		return 1
	}
	return n
}

// newestOf answers the UID of the one with the highest number, and of two the one that was made last.
func newestOf(all []seen, number func(*unstructured.Unstructured) int64) string {
	if len(all) == 0 {
		return ""
	}
	last := slices.MaxFunc(all, func(a, b seen) int {
		return cmp.Or(cmp.Compare(number(a.object), number(b.object)), cmp.Compare(created(a), created(b)))
	})
	return string(last.object.GetUID())
}

func (s *side) add(found seen, of cluster.Kind, at *look) {
	object := found.object.Object
	phase := textAt(object, "status", "phase")
	if of != jobKind && of != podKind && (phase == "Failed" || phase == "Succeeded") {
		return // Its controller replaced it, and Kubernetes leaves it behind.
	}
	uid := string(found.object.GetUID())
	pod := rollingPod{name: found.object.GetName(), rank: 2, fields: map[string]any{
		"name": found.object.GetName(), "uid": uid, "created": created(found), "restarts": health.Restarts(found.object), "word": "ready",
	}}
	if node := textAt(object, "spec", "nodeName"); node != "" {
		pod.fields["node"] = node
	}
	s.total++
	cause, down := health.CauseOf(found.object)
	switch {
	case !down && phase == "Succeeded":
		pod.fields["word"] = "ended"
	case !down:
		s.ready++
	default:
		pod.rank = 1
		pod.fields["word"] = wordOf(cause)
	}
	// A container that runs again hides how it ended. It is as bad as before until it stayed up for a while.
	if !down || cause.Reason == "ContainersNotReady" {
		if last, up, ok := health.Crashed(found.object, at.since); ok && at.now.Before(up.Add(at.staysUp)) {
			if due := up.Add(at.staysUp); at.due.IsZero() || due.Before(at.due) {
				at.due = due
			}
			word := "ready"
			if down {
				word = "notReady"
			}
			last.Reason, last.Problem = "Error", true
			cause, down = last, true
			pod.fields["word"], pod.fields["unstable"] = word, true
		}
	}
	if !down {
		s.done++
	} else {
		if cause.Problem {
			cause.Reason = failure(cause)
			pod.rank = 0
			s.failing++
			if s.causes == nil {
				s.causes = make(map[string]int64)
			}
			s.causes[cause.Reason]++
		}
		for name, text := range map[string]string{"reason": cause.Reason, "ended": cause.LastEnd, "container": cause.Container, "why": cause.Why} {
			if text != "" {
				pod.fields[name] = text
			}
		}
		if cause.Init {
			pod.fields["init"] = true
		}
		if previous, ended, ok := health.LogOf(found.object, cause.Container); ok {
			pod.fallen = &Fallen{Reason: cause.Reason, Namespace: found.object.GetNamespace(), Pod: pod.name, UID: uid, Container: cause.Container, Failed: cause.Problem, Previous: previous, Ended: ended}
		}
		if cause.Exited {
			pod.fields["exitCode"] = cause.ExitCode
		}
	}
	s.pods = append(s.pods, pod)
}

// failure names what went wrong. The end of a container, the pause after it and its next run are one failure, so they
// have one word: how it ended where Kubernetes knows that, or that it crashed.
func failure(cause health.Cause) string {
	switch {
	case cause.LastEnd == "OOMKilled":
		return cause.LastEnd
	case cause.Reason != "Error" && cause.Reason != "CrashLoopBackOff":
		return cause.Reason
	case cause.LastEnd != "" && cause.LastEnd != "Error":
		return cause.LastEnd
	}
	return "Crashed"
}

func wordOf(cause health.Cause) string {
	switch {
	case cause.Problem:
		return "failing"
	case cause.Reason == "Terminating":
		return "stopping"
	case cause.Reason == "ContainersNotReady" || !cause.Starting:
		return "notReady"
	}
	return "starting"
}

// object lists the Pods that say most, as far as there is room.
func (s *side) object(room *int) map[string]any {
	slices.SortStableFunc(s.pods, func(a, b rollingPod) int { return cmp.Or(a.rank-b.rank, cmp.Compare(a.name, b.name)) })
	listed := make([]any, min(len(s.pods), maxPods, *room))
	*room -= len(listed)
	for i := range listed {
		listed[i] = s.pods[i].fields
	}
	reasons := make([]string, 0, len(s.causes))
	for reason := range s.causes {
		reasons = append(reasons, reason)
	}
	slices.SortFunc(reasons, func(a, b string) int { return cmp.Or(cmp.Compare(s.causes[b], s.causes[a]), cmp.Compare(a, b)) })
	causes := make([]any, min(len(reasons), maxRollingCauses))
	for i := range causes {
		causes[i] = map[string]any{"reason": reasons[i], "count": s.causes[reasons[i]]}
	}
	return map[string]any{
		"ready": s.ready, "done": s.done, "desired": s.desired, "total": s.total, "failing": s.failing, "causes": causes, "items": listed, "more": s.total - int64(len(listed)),
	}
}
