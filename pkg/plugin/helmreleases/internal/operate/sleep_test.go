package operate

import (
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"helm.sh/helm/v4/pkg/release/common"
	release "helm.sh/helm/v4/pkg/release/v1"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/limit"
)

// sleeper moves the clocks as a computer does that sleeps: the one on the wall, and that of Go under Windows alone.
type sleeper struct {
	slept   atomic.Int64
	windows bool
}

func (l lab) sleeper() *sleeper {
	s := &sleeper{}
	l.clock = limit.Clock{
		Wall: func() time.Time { return time.Now().Add(time.Duration(s.slept.Load())) },
		Run: func() time.Time {
			if s.windows {
				return time.Now().Add(time.Duration(s.slept.Load()))
			}
			return time.Now()
		},
	}
	return s
}

func (s *sleeper) sleep(d time.Duration) { s.slept.Add(int64(d)) }

const postHook = "apiVersion: batch/v1\nkind: Job\nmetadata: {name: hook, annotations: {helm.sh/hook: post-upgrade}}\nspec: {template: {spec: {containers: [{name: x, image: x}]}}}\n"

// once does something at the first request of its kind that is no dry run.
func (l lab) once(what string, f func()) {
	var done atomic.Bool
	next := l.on
	l.on = func(w http.ResponseWriter, r *http.Request, c call) bool {
		if c.String() == what && !c.dry && done.CompareAndSwap(false, true) {
			f()
		}
		return next != nil && next(w, r, c)
	}
}

const asleep = "Timed out while the computer slept."

func TestAnUpgradeThatOversleptChangesNothingMore(t *testing.T) {
	o := upgradeOptions()
	o.OnFailure, o.Timeout = RollBack, 5*time.Minute
	for name, c := range map[string]struct {
		at    string
		slept time.Duration
		green bool // "a" was applied
		later time.Duration
	}{
		"in the middle of a wait":               {"create jobs hook", 8 * time.Hour, true, 2 * time.Second},
		"while a hook is waited for":            {"watch jobs", 8 * time.Hour, true, 0},
		"a little past the end of the wait":     {"watch jobs", 5 * time.Minute, true, 0},
		"between two objects":                   {"patch configmaps a", 8 * time.Hour, true, 0},
		"while the record is stored":            {"create secrets " + keyOf("web", 3), 8 * time.Hour, false, 0},
		"while the first object is looked at":   {"get configmaps a", 8 * time.Hour, false, 0},
		"while the plan is checked once more":   {"list secrets", 8 * time.Hour, false, 0},
		"while the object of a hook is created": {"create jobs hook", 8 * time.Hour, true, 0},
	} {
		for _, windows := range []bool{false, true} {
			t.Run(fmt.Sprint(name, ", Windows: ", windows), func(t *testing.T) {
				synctest.Test(t, func(t *testing.T) {
					l := newUpgradeLab(t, map[string]string{"web/templates/hook.yaml": postHook})
					s := l.sleeper()
					s.windows = windows
					given := input(t, l.plans(o, ofRepository("extra: true")))
					l.reset()
					var before []string
					l.once(c.at, func() {
						if before = l.wrote(); c.later == 0 {
							s.sleep(c.slept)
							return
						}
						time.AfterFunc(c.later, func() { s.sleep(c.slept) })
					})
					start := time.Now()
					_, _ = l.Upgrade(t.Context(), l.api, shop, given)
					<-l.Run(shop).done
					run, out := l.seen(), outcomeOf(l.seen())
					if before == nil && l.status(3) == "none" {
						expect(t, []any{run["state"], out["code"], out["text"]}, []any{refused, "timedOut", asleep + " Nothing was changed."})
					} else {
						expect(t, []any{run["state"], out["code"], l.status(3), l.status(2)}, []any{failed, "timedOut", "failed", "deployed"})
						if text, _ := out["text"].(string); !strings.HasPrefix(text, asleep) {
							t.Error(text)
						}
						how := map[bool][]any{true: {refused, notAlone}, false: {"no", ""}}[c.green]
						expect(t, []any{out["rolledBack"], out["rollbackReason"]}, how)
					}
					// The request that was on its way when the computer fell asleep may still be done.
					if late := objectWrites(l.wrote()[len(before):]); len(late) > 1 || len(late) == 1 && late[0] != c.at {
						t.Error("written after the sleep:", late)
					}
					expect(t, []any{l.color("a") == "green", l.status(4), l.running(shop), run["recovery"]}, []any{c.green, "none", false, map[string]any{"possible": false}})
					expect(t, run["stop"].(map[string]any)["requested"], "")
					told := strings.Join(phasesOf(l.Run(shop).activityNow()), ", ")
					if strings.Contains(told, "topped") || strings.Contains(told, "running") {
						t.Error("nobody stopped it:", told)
					}
					if took := time.Since(start); took > 5*time.Second {
						t.Error("it ended after", took)
					}
				})
			})
		}
	}
}

// The last question before a write is whether the release is still ours. The computer can fall asleep during that one.
func TestNoWriteFollowsAQuestionThatTheComputerSleptOver(t *testing.T) {
	asked := 0
	for n, more := int64(1), true; more; n++ {
		synctest.Test(t, func(t *testing.T) {
			l := newUpgradeLab(t, nil)
			s := l.sleeper()
			given := input(t, l.plans(upgradeOptions(), ofRepository("extra: true")))
			l.reset()
			var i atomic.Int64
			var before []string
			l.on = func(_ http.ResponseWriter, _ *http.Request, c call) bool {
				if c.String() == "get secrets "+keyOf("web", 3) && i.Add(1) == n {
					s.sleep(8 * time.Hour)
					before = l.wrote()
				}
				return false
			}
			_, _ = l.Upgrade(t.Context(), l.api, shop, given)
			<-l.Run(shop).done
			if more = i.Load() >= n; !more {
				return
			}
			asked++
			if late := objectWrites(l.wrote()[len(before):]); len(late) != 0 {
				t.Errorf("%d: written after the sleep: %v", n, late)
			}
		})
	}
	if asked < 5 {
		t.Error("only", asked, "questions")
	}
}

// The timer of the wait can be first after the computer woke up. It knows nothing of the sleep.
func TestATimerThatIsFirstAfterASleepStartsNoRollback(t *testing.T) {
	for _, windows := range []bool{false, true} {
		synctest.Test(t, func(t *testing.T) {
			l := newUpgradeLab(t, map[string]string{"web/templates/hook.yaml": postHook})
			s := l.sleeper()
			s.windows = windows
			o := upgradeOptions()
			o.OnFailure, o.Timeout = RollBack, 5*time.Minute
			given := input(t, l.plans(o, ofRepository("")))
			l.once("create jobs hook", func() {
				time.AfterFunc(5*time.Minute-time.Microsecond, func() { s.sleep(3 * time.Minute) })
			})
			_, _ = l.Upgrade(t.Context(), l.api, shop, given)
			<-l.Run(shop).done
			out := outcomeOf(l.seen())
			expect(t, []any{out["code"], out["rolledBack"], l.status(3), l.status(4)}, []any{"timedOut", refused, "failed", "none"})
			l.says("Timed out while the computer slept. Rollback refused. " + notAlone + " r3 failed, r2 deployed.")
		})
	}
}

// A wait that ends as any other is no sleep, on a slow machine either.
func TestAnOrdinaryTimeoutStillRollsBack(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newUpgradeLab(t, map[string]string{"web/templates/hook.yaml": postHook})
		o := upgradeOptions()
		o.OnFailure = RollBack
		run := l.does(l.plans(o, ofRepository("")))
		expect(t, []any{outcomeOf(run)["code"], outcomeOf(run)["rolledBack"], l.color("a")}, []any{"hookTimedOut", succeeded, "blue"})
	})
}

// Each sleep is shorter than what is left of the time, and none of them counts for another one.
func TestShortSleepsCostNothing(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newUpgradeLab(t, map[string]string{"web/templates/hook.yaml": postHook})
		s := l.sleeper()
		o := upgradeOptions()
		o.Timeout = 5 * time.Minute
		given := input(t, l.plans(o, ofRepository("extra: true")))
		l.ends("Complete")
		for _, at := range []string{"patch configmaps a", "create configmaps extra", "delete configmaps new"} {
			l.once(at, func() { s.sleep(3 * time.Minute) })
		}
		_, _ = l.Upgrade(t.Context(), l.api, shop, given)
		<-l.Run(shop).done
		expect(t, []any{l.seen()["state"], l.status(3), l.color("a")}, []any{succeeded, "deployed", "green"})
	})
}

// Another client can have taken the release over. The record says so, and stays as that client left it.
func TestARunThatOversleptLeavesTheReleaseOfAnother(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newUpgradeLab(t, map[string]string{"web/templates/hook.yaml": postHook})
		s := l.sleeper()
		o := upgradeOptions()
		o.OnFailure, o.Timeout = RollBack, 5*time.Minute
		given := input(t, l.plans(o, ofRepository("")))
		l.once("watch jobs", func() {
			s.sleep(8 * time.Hour)
			l.put(secretsAt+keyOf("web", 3), func(r map[string]any) {
				metadataOf(r)["labels"].(map[string]any)["status"] = "superseded"
			})
			l.record(4, common.StatusDeployed, second)
			l.reset()
		})
		_, _ = l.Upgrade(t.Context(), l.api, shop, given)
		<-l.Run(shop).done
		expect(t, []any{outcomeOf(l.seen())["code"], l.status(3), l.status(4), len(l.wrote())}, []any{"takenOver", "superseded", "deployed", 0})
	})
}

// It failed before the sleep, or the rollback after it was under way.
func TestARollbackAfterAFailureDoesNotGoOnAfterALongSleep(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newUpgradeLab(t, nil)
		s := l.sleeper()
		o := upgradeOptions()
		o.OnFailure = RollBack
		plan := l.plans(o, ofRepository("extra: true"))
		broken(l)
		l.once("create secrets "+keyOf("web", 4), func() { s.sleep(8 * time.Hour) })
		run := l.does(plan)
		back := run["rollback"].(map[string]any)
		expect(t, []any{run["state"], outcomeOf(run)["code"], outcomeOf(run)["rolledBack"]}, []any{failed, "applyFailed", failed})
		expect(t, []any{outcomeOf(back)["code"], l.status(4), l.color("a")}, []any{"timedOut", "failed", "green"})
		l.says(outcomeOf(run)["text"].(string) + " Rollback failed. " + outcomeOf(back)["text"].(string) + " r4 failed, r2 deployed.")
	})
}

func TestAnInstallThatOversleptIsNotUninstalled(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newInstallLab(t, map[string]string{"web/templates/hook.yaml": strings.Replace(freshHook, "pre-install,", "", 1)})
		s := l.sleeper()
		o := installOptions()
		o.OnFailure = Uninstall
		plan := l.plans(o, "")
		l.once("watch jobs", func() { s.sleep(8 * time.Hour) })
		run := l.does(plan)
		expect(t, []any{run["state"], outcomeOf(run)["code"], outcomeOf(run)["uninstalled"], outcomeOf(run)["uninstallReason"]}, []any{failed, "timedOut", refused, notAlone})
		expect(t, []any{l.status(1), l.color("a")}, []any{"failed", "green"})
	})
}

func TestAnUninstallThatOversleptDeletesNothingMore(t *testing.T) {
	for at, stored := range map[string]string{
		"delete configmaps b": "failed", "patch jobs hook": "failed",
		"watch jobs": "deployed", // For the former hook to go. Nothing was changed yet, so the record is as before.
	} {
		synctest.Test(t, func(t *testing.T) {
			var change []func(*release.Release)
			if at != "delete configmaps b" {
				change = append(change, removing(release.HookPreDelete))
			}
			l := newAwayLab(t, change...)
			s := l.sleeper()
			plan := l.plansAway(awayOptions())
			l.reset()
			var before []string
			l.once(at, func() { s.sleep(8 * time.Hour); before = l.wrote() })
			run := l.goesAway(plan)
			expect(t, []any{at, run["state"], outcomeOf(run)["code"], l.status(2), l.status(1)}, []any{at, failed, "timedOut", stored, "superseded"})
			late := slices.DeleteFunc(objectWrites(l.wrote()[len(before):]), func(w string) bool { return w == at })
			if len(late) != 0 {
				t.Error("written after the sleep:", late)
			}
		})
	}
}

// The history of a release goes last. What is left of it can be deleted by another uninstall.
func TestTheHistoryStaysAfterALongSleep(t *testing.T) {
	for _, during := range []string{"delete secrets " + keyOf("web", 1), "get secrets " + keyOf("web", 3)} {
		synctest.Test(t, func(t *testing.T) {
			l := newAwayLab(t)
			s := l.sleeper()
			plan := l.plansAway(awayOptions())
			var objectsGone atomic.Bool
			l.on = func(_ http.ResponseWriter, _ *http.Request, c call) bool {
				if gone := l.status(2) == "uninstalled"; gone && c.String() == during && objectsGone.CompareAndSwap(false, true) {
					s.sleep(8 * time.Hour)
				}
				return false
			}
			run := l.goesAway(plan)
			first := map[bool]string{true: "none", false: "superseded"}[during == "delete secrets "+keyOf("web", 1)]
			expect(t, []any{run["state"], outcomeOf(run)["code"], l.status(1), l.status(2)}, []any{failed, "historyLeft", first, "uninstalled"})
		})
	}
}

// Nobody could write or read the record after the computer woke up.
func TestAnUninstallWithoutANetworkOffersARecovery(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newAwayLab(t)
		s := l.sleeper()
		plan := l.plansAway(awayOptions())
		var away atomic.Bool
		l.once("delete configmaps b", func() { s.sleep(8 * time.Hour); away.Store(true) })
		next := l.on
		l.on = func(w http.ResponseWriter, r *http.Request, c call) bool {
			if away.Load() && c.resource == "secrets" {
				panic(http.ErrAbortHandler)
			}
			return next(w, r, c)
		}
		run := l.goesAway(plan)
		expect(t, []any{run["state"], l.status(2), run["recovery"]}, []any{failed, "uninstalling", map[string]any{"possible": true}})
	})
}

// A plan is older than it says when either clock says so. One that was set back does not make it younger.
func TestAPlanExpiresWhileTheComputerSleeps(t *testing.T) {
	for name, c := range map[string]struct{ awake, moved time.Duration }{
		"asleep":                 {0, 15 * time.Minute},
		"with a clock set back":  {15 * time.Minute, -8 * time.Hour},
		"partly asleep":          {8 * time.Minute, 7 * time.Minute},
		"with a clock set ahead": {0, 24 * time.Hour},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				l := newLab(t)
				s := l.sleeper()
				given := input(t, l.planned(options()))
				time.Sleep(c.awake)
				s.sleep(c.moved)
				_, err := l.Rollback(t.Context(), l.api, shop, given)
				expect(t, sdk.ErrorCode(err), "CONFLICT")
				expect(t, l.wrote(), []string(nil))
			})
		})
	}
}
