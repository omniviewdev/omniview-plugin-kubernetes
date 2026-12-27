package operate

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	sdk "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/limit"
)

func (r *Run) activityNow() *sdk.ActivityRun {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.activity(releaseAt)
}

func phasesOf(run *sdk.ActivityRun) (out []string) {
	for _, p := range run.Phases {
		out = append(out, strings.TrimSpace(p.Title+": "+string(p.State)+" "+p.Reason))
	}
	return out
}

func groupsOf(run *sdk.ActivityRun) (out []string) {
	for _, g := range run.Groups {
		out = append(out, strings.TrimSpace(fmt.Sprintf("%s | %s %s %s %d+%d/%d old %d %s", g.Phase, strings.TrimSpace(g.Kind+" "+g.Title), g.State, g.Reason, g.Done, g.Failed, g.Total, g.Old, g.Message)))
	}
	return out
}

func valid(t *testing.T, run *sdk.ActivityRun) {
	t.Helper()
	if err := sdk.ValidateActivityPresentation(sdk.ActivityPresentation{Title: "x", Run: run}); err != nil {
		t.Error(err, printed(run))
	}
}

// workload is one as a rollout has it.
func workload(name string, desired int, fresh, old []map[string]any) map[string]any {
	side := func(pods []map[string]any) map[string]any {
		var done, failing int64
		causes, items := map[string]int64{}, []any{}
		for _, p := range pods {
			if p["word"] == "failing" || p["unstable"] == true {
				failing++
				causes[p["reason"].(string)]++
			} else if p["word"] == "ready" {
				done++
			}
			items = append(items, p)
		}
		var named []any
		for _, reason := range slices.Sorted(func(yield func(string) bool) {
			for reason := range causes {
				if !yield(reason) {
					return
				}
			}
		}) {
			named = append(named, map[string]any{"reason": reason, "count": causes[reason]})
		}
		return map[string]any{"done": done, "ready": done, "desired": int64(desired), "total": int64(len(pods)), "failing": failing, "causes": named, "items": items, "more": int64(0)}
	}
	out := map[string]any{"id": "apps/Deployment//" + name, "kind": "Deployment", "name": name, "namespace": "shop", "sided": true, "new": side(fresh), "old": nil}
	if old != nil {
		out["old"] = side(old)
	}
	return out
}

func podThat(name, word string, more ...any) map[string]any {
	out := map[string]any{"name": name, "uid": "uid-" + name, "restarts": int64(0), "word": word}
	for i := 0; i < len(more); i += 2 {
		out[more[i].(string)] = more[i+1]
	}
	return out
}

func rolls_(items ...any) map[string]any {
	return map[string]any{"state": "known", "more": int64(0), "items": items}
}

func TestTheActivityHasTheStagesOfEachChange(t *testing.T) {
	want := map[string][]string{
		RollbackAction:  {"Prepare: done", "Apply: done", "Record result: done"},
		UpgradeAction:   {"Prepare: done", "Apply: done", "Record result: done"},
		InstallAction:   {"Prepare: done", "Apply: done", "Record result: done"},
		UninstallAction: {"Prepare: done", "Delete: done", "Removal: done", "Record result: done"},
	}
	for action, make_ := range held() {
		t.Run(action, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				l, given, _ := make_(t)
				if _, err := l.through(t.Context(), l.api, shop, given, action); err != nil {
					t.Fatal(err)
				}
				run := l.Run(shop).activityNow()
				valid(t, run)
				expect(t, phasesOf(run), want[action])
				for _, p := range run.Phases {
					if p.Started == "" || p.Ended == "" || p.Until != "" {
						t.Errorf("%+v", p)
					}
				}
				g := run.Groups[0]
				if g.Title != "Objects" || g.Phase != apply || g.Done != g.Total || g.Total == 0 {
					t.Errorf("%+v", g)
				}
			})
		})
	}
}

// The upgrade and its rollback have the same workloads. Why the upgrade failed is still there when the rollback is done.
func TestTheActivityOfAnUpgradeThatWasRolledBackHasBothParts(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newUpgradeLab(t, nil)
		o := upgradeOptions()
		o.OnFailure = RollBack
		plan := l.plans(o, ofRepository("extra: true"))
		broken(l)
		l.does(plan)
		r := l.Run(shop)
		r.mu.Lock()
		r.steps = append(r.steps, step{id: atWait, phase: atWait, kind: "wait", state: failed, result: timedOut, started: r.started, ended: r.started})
		r.undo.steps = append(r.undo.steps, step{id: atWait, phase: atWait, kind: "wait", state: passed, started: r.started, ended: r.started})
		r.outcome.notReady = []string{"apps/Deployment//web", "/Service//web"}
		r.rollout = rolls_(workload("web", 3, []map[string]any{
			podThat("web-new-1", "failing", "reason", "ImagePullBackOff", "why", "The registry has no such image."),
			podThat("web-new-2", "ready", "unstable", true, "reason", "Crashed", "exitCode", int64(1), "restarts", int64(3)),
		}, []map[string]any{podThat("web-old", "ready")}))
		r.undo.rollout = rolls_(workload("web", 1, []map[string]any{podThat("web-old", "ready")}, nil))
		r.mu.Unlock()
		run := r.activityNow()
		valid(t, run)
		expect(t, phasesOf(run), []string{"Prepare: done", "Apply: failed", "Readiness: failed Crashed", "Record result: done", "Rollback: Prepare: done", "Rollback: Apply: done", "Rollback: Readiness: done", "Rollback: Record result: done"})
		all := groupsOf(run)
		for _, want := range []string{
			"wait | Deployment web failed Crashed 0+2/3 old 1 Crashed 1, ImagePullBackOff 1",
			"wait | Objects failed  0+1/1 old 0",
			"rollback/wait | Deployment web done  1+0/1 old 0",
		} {
			if !slices.Contains(all, want) {
				t.Errorf("%q without %q", all, want)
			}
		}
		pods := map[string]sdk.ActivityItem{}
		for _, it := range run.Items {
			pods[it.Group+" "+it.Title] = it
		}
		image, crashed, old, again := pods["apps/Deployment//web web-new-1"], pods["apps/Deployment//web web-new-2"], pods["apps/Deployment//web web-old"], pods["rollback/apps/Deployment//web web-old"]
		expect(t, []any{image.State, image.Message, crashed.State, crashed.Message}, []any{sdk.ActivityFailed, "The registry has no such image.", sdk.ActivityFailed, "Exit 1. 3 restarts."})
		expect(t, []any{old.State, old.Old, again.State, again.Old, *again.Resource.Incarnation}, []any{sdk.ActivityDone, true, sdk.ActivityDone, false, "uid-web-old"})
		if printed(run) != printed(r.activityNow()) {
			t.Error("two looks at the same run differ")
		}
	})
}

// While the run waits, a workload with failing Pods is held up and did not fail. The phase says when the run gives up.
func TestTheActivityOfARunThatWaits(t *testing.T) {
	r := &Run{plan: &plan{op: upgrades}, condition: running, phase: atWait, started: time.Now()}
	wait := limit.Clock{}.For(5 * time.Minute)
	r.steps = []step{{id: atCheck, phase: atCheck, kind: "check", state: passed}, {id: atWait, phase: atWait, kind: "wait", state: active, started: r.started}, {id: atResult, phase: atResult, kind: "result", state: queued}}
	r.waits = &waiting{what: "workloads", limit: wait}
	r.rollout = rolls_(
		workload("bad", 1, []map[string]any{podThat("bad-1", "failing", "reason", "Crashed")}, nil),
		workload("good", 1, []map[string]any{podThat("good-1", "ready")}, nil),
		workload("rolling", 2, []map[string]any{podThat("rolling-1", "ready"), podThat("rolling-2", "starting", "reason", "ContainerCreating")}, []map[string]any{podThat("rolling-0", "stopping", "reason", "Terminating")}),
	)
	run := r.activityNow()
	valid(t, run)
	expect(t, phasesOf(run), []string{"Prepare: done", "Readiness: running", "Record result: waiting"})
	expect(t, run.Phases[1].Until, wait.Until().UTC().Format(time.RFC3339))
	expect(t, groupsOf(run), []string{"wait | Deployment bad blocked Crashed 0+1/1 old 0", "wait | Deployment good done  1+0/1 old 0", "wait | Deployment rolling running  1+0/2 old 1"})
}

func TestAWaitCountsInTheRightNumber(t *testing.T) {
	r := &Run{plan: &plan{op: upgrades}, condition: running, phase: atWait}
	for what, want := range map[string][2]string{
		"workloads": {"Waiting until 1 object is ready.", "Waiting until 2 objects are ready."},
		"deletion":  {"Waiting until 1 object is gone.", "Waiting until 2 objects are gone."},
	} {
		for i, names := range [][]string{{"a"}, {"a", "b"}} {
			r.waits = &waiting{what: what, objects: names}
			expect(t, r.sentence(), want[i])
		}
	}
	expect(t, []string{loss{kept: 1}.volumes(), loss{kept: 2}.volumes()}, []string{
		"1 volume stays without a claim, by the reclaim policy. The others are deleted.", "2 volumes stay without a claim, by the reclaim policy. The others are deleted.",
	})
}

// The host calls what still runs at the end unknown, and lists that first.
func TestAPodThatGoesAwayIsNoTrouble(t *testing.T) {
	r := &Run{plan: &plan{op: upgrades}, condition: failed, over_: time.Now(), outcome: &outcome{}, undo: &Run{plan: &plan{op: rollbacks}, condition: succeeded, over_: time.Now()}}
	r.undo.steps = []step{{id: atWait, phase: atWait, kind: "wait", state: passed}}
	r.undo.rollout = rolls_(workload("web", 2, []map[string]any{podThat("web-gone", "stopping", "reason", "Terminating"), podThat("web-1", "ready")}, []map[string]any{podThat("web-bad", "stopping", "reason", "Terminating"), podThat("web-late", "ready")}))
	run := r.activityNow()
	valid(t, run)
	var got []string
	for _, it := range run.Items {
		got = append(got, strings.TrimSpace(it.Title+" "+string(it.State)+" "+it.Reason))
	}
	expect(t, got, []string{"web-1 done", "web-late done", "web-gone skipped Going away", "web-bad skipped Going away"})
}

func TestTheActivitySaysNotReadyInPlainWords(t *testing.T) {
	r := &Run{plan: &plan{op: upgrades}, condition: running, phase: atWait, started: time.Now()}
	r.steps = []step{{id: atWait, phase: atWait, kind: "wait", state: active, started: r.started}}
	r.rollout = rolls_(workload("web", 3, []map[string]any{podThat("web-1", "failing", "reason", "ContainersNotReady"), podThat("web-2", "failing", "reason", "Crashed"), podThat("web-3", "notReady", "reason", "ContainersNotReady")}, nil))
	run := r.activityNow()
	valid(t, run)
	if text := printed(run); strings.Contains(text, "ContainersNotReady") {
		t.Error(text)
	}
	expect(t, []any{run.Items[0].Reason, run.Items[2].Reason, run.Groups[0].Message}, []any{"Not ready", "Not ready", "Not ready 1, Crashed 1"})
}

func TestTheActivityOfAChangeThatWasStopped(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newUpgradeLab(t, nil)
		plan := l.plans(upgradeOptions(), ofRepository("extra: true"))
		l.on = func(_ http.ResponseWriter, _ *http.Request, it call) bool {
			if !it.dry && it.verb == "create" && it.name == "extra" {
				_, _ = l.Stop(shop, l.Run(shop).id)
			}
			return false
		}
		expect(t, l.does(plan)["state"], stopped)
		run := l.Run(shop).activityNow()
		valid(t, run)
		for _, p := range run.Phases {
			if p.State == sdk.ActivityFailed || p.State == sdk.ActivityRunning || p.State == sdk.ActivityWaiting || p.State == sdk.ActivitySkipped && p.Reason != reasonStopped {
				t.Errorf("%q", phasesOf(run))
			}
		}
	})
}

// The wait ends as failed when somebody stops it, and that is no failure of the change.
func TestTheActivityOfAWaitThatWasStopped(t *testing.T) {
	r := &Run{plan: &plan{op: upgrades}, condition: stopping, phase: atWait, why: errByPerson}
	r.steps = []step{{id: atWait, phase: atWait, kind: "wait", state: active, started: time.Now()}}
	expect(t, phasesOf(r.activityNow()), []string{"Readiness: running Stopping"})
	r.condition, r.over_, r.outcome = stopped, time.Now(), &outcome{code: "stoppedByPerson"}
	r.steps[0].state, r.steps[0].result = failed, stopped
	r.rollout = rolls_(workload("web", 2, []map[string]any{podThat("web-1", "ready"), podThat("web-2", "starting")}, nil))
	run := r.activityNow()
	valid(t, run)
	expect(t, phasesOf(run), []string{"Readiness: skipped Stopped"})
	expect(t, groupsOf(run), []string{"wait | Deployment web skipped Stopped 1+0/2 old 0"})
}

// A request without an answer can have done its work. That is no failure, and no success.
func TestTheActivitySaysWhatNobodyKnows(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		lookFor = 50 * time.Millisecond
		defer func() { lookFor = 5 * time.Second }()
		l := newUpgradeLab(t, nil)
		plan := l.plans(upgradeOptions(), ofRepository("extra: true"))
		l.on = func(_ http.ResponseWriter, _ *http.Request, it call) bool {
			if !it.dry && it.verb == "delete" && it.name == "new" {
				panic(http.ErrAbortHandler)
			}
			return false
		}
		l.does(plan)
		run := l.Run(shop).activityNow()
		valid(t, run)
		i := slices.IndexFunc(run.Items, func(it sdk.ActivityItem) bool { return it.Title == "ConfigMap/new" })
		if i < 0 || run.Items[i].State != sdk.ActivityUnknown || run.Phases[1].State != sdk.ActivityUnknown {
			t.Error(printed(run))
		}
	})
}

// A rollout that changes all the time is told twice a second, and one that stands still is not told again.
func TestTheActivityIsToldOnChangeAndTwiceASecond(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t)
		given := input(t, l.planned(options()))
		reached, hold := make(chan struct{}), make(chan struct{})
		l.at("patch configmaps a", func() { close(reached); <-hold })
		out, told := make(chan Event, 1), make(chan error, 1)
		var at []time.Time
		read := make(chan struct{})
		go func() {
			for e := range out {
				if e.Type == sdkaction.EventProgress && e.Activity.Run != nil {
					at = append(at, time.Now())
				}
			}
			close(read)
		}()
		go func() {
			told <- l.Stream(context.Background(), l.api, shop, given, RollbackAction, placeAt, out)
			close(out)
		}()
		<-reached
		run := l.Run(shop)
		time.Sleep(2 * time.Second)
		synctest.Wait()
		still := len(at)
		for range 10 {
			run.change(func() {}) // Somebody looked, and nothing is different.
			time.Sleep(500 * time.Millisecond)
		}
		synctest.Wait()
		expect(t, len(at), still)
		for i := range 1000 {
			run.change(func() {
				run.rollout = rolls_(workload("web", 1, []map[string]any{podThat("web-1", "failing", "reason", "Crashed", "restarts", int64(i))}, nil))
			})
			time.Sleep(10 * time.Millisecond)
		}
		synctest.Wait()
		if n := len(at) - still; n < 15 || n > 21 {
			t.Errorf("%d reports in 10 seconds", n)
		}
		close(hold)
		<-read
		if err := <-told; err != nil {
			t.Error(err)
		}
	})
}

func TestTheActivityOfALargeRolloutIsBounded(t *testing.T) {
	r := &Run{plan: &plan{op: upgrades}, condition: running, phase: atWait, started: time.Now()}
	r.steps = []step{{id: atWait, phase: atWait, kind: "wait", state: active, started: r.started}}
	var items []any
	for w := range 20 {
		var pods []map[string]any
		for p := range 10 {
			pods = append(pods, podThat(fmt.Sprintf("a-workload-with-a-long-name-%d-7d9c5bfb7-%05d", w, p), "failing", "reason", "ImagePullBackOff", "why", "The registry has no such image."))
		}
		items = append(items, workload(fmt.Sprintf("a-workload-with-a-long-name-%d", w), 400, pods, nil))
	}
	r.rollout = rolls_(items...)
	run := r.activityNow()
	bounded := sdk.BoundActivityRun(*run)
	valid(t, &bounded)
	data, _ := json.Marshal(bounded)
	one, _ := json.Marshal(run.Items[0])
	reference, _ := json.Marshal(run.Items[0].Resource)
	t.Logf("one Pod is %d bytes, its reference %d", len(one), len(reference))
	t.Logf("%d groups, %d Pods, %d left out, %d bytes", len(bounded.Groups), len(bounded.Items), bounded.MoreItems, len(data))
	if len(run.Items) != 200 || len(bounded.Groups) != 20 || len(data) > sdk.MaxActivityRunBytes {
		t.Error(len(run.Items), len(bounded.Groups), len(data))
	}
}

func BenchmarkActivity(b *testing.B) {
	r := &Run{plan: &plan{op: upgrades}, condition: running, phase: atWait}
	r.steps = []step{{id: atWait, phase: atWait, kind: "wait", state: active}}
	var items []any
	for w := range 20 {
		var pods []map[string]any
		for p := range 10 {
			pods = append(pods, podThat(fmt.Sprintf("w-%d-%d", w, p), "ready"))
		}
		items = append(items, workload(fmt.Sprintf("w-%d", w), 10, pods, nil))
	}
	r.rollout = rolls_(items...)
	for b.Loop() {
		r.activityNow()
	}
}

// The run goes on without its events, so a mistake here would leave a person without them.
func TestAMistakeInTheActivityCostsOnlyTheActivity(t *testing.T) {
	r := &Run{plan: &plan{op: upgrades}, condition: running, phase: atWait, undo: &Run{plan: &plan{op: rollbacks}, rollout: rolls_("no workload")}}
	r.steps = []step{{id: atWait, phase: atWait, kind: "wait", state: active}}
	shown := r.shown(sdk.ResourceAddress{})
	expect(t, []any{shown.Message, shown.Run == nil, r.undo.mu.TryLock()}, []any{r.sentence(), true, true})
}
