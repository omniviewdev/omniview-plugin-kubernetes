package operate

import (
	"errors"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"helm.sh/helm/v4/pkg/release/common"
	release "helm.sh/helm/v4/pkg/release/v1"
)

// What a run says at its end is what the cluster holds.

func TestAHookThatIsDeletedEndsItsWait(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, hooked(release.HookPreRollback))
		o := options()
		o.Timeout = 5 * time.Minute
		given := input(t, l.planned(o))
		var once sync.Once
		l.on = func(_ http.ResponseWriter, _ *http.Request, c call) bool {
			if c.String() == "watch jobs" {
				once.Do(func() { time.AfterFunc(20*time.Second, func() { l.erase(jobsAt + "hook") }) })
			}
			return false
		}
		begun := time.Now()
		_, _ = l.Rollback(t.Context(), l.api, shop, given)
		run := l.seen()
		if took := time.Since(begun); took > time.Minute {
			t.Errorf("it waited %s for a Job that is gone", took)
		}
		out := outcomeOf(run)
		expect(t, []any{run["state"], out["code"], out["text"], out["stillRunning"], l.color("a"), l.status(3)},
			[]any{failed, "hookGone", "The hook Job/hook was deleted before its end was seen. Nobody knows whether it did its work.", []any{}, "blue", "failed"})
		if !strings.HasPrefix(results(run), "Job/hook unknown") {
			t.Error(results(run))
		}
	})
}

func TestALookThatFailsDoesNotEndTheWaitForAHook(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, hooked(release.HookPreRollback))
		o := options()
		o.Timeout = 5 * time.Minute
		given := input(t, l.planned(o))
		var once sync.Once
		asked := false
		l.on = func(w http.ResponseWriter, _ *http.Request, c call) bool {
			if c.String() == "watch jobs" {
				once.Do(func() {
					time.AfterFunc(20*time.Second, func() {
						l.put(jobsAt+"hook", func(o map[string]any) {
							o["status"] = map[string]any{"conditions": []any{map[string]any{"type": "Complete", "status": "True"}}}
						})
					})
				})
			}
			if c.String() == "get jobs hook" && l.get(jobsAt+"hook") != nil {
				asked = true
				answer(w, 403, problem(403, "Forbidden", "PRIVATE"))
				return true
			}
			return false
		}
		_, err := l.Rollback(t.Context(), l.api, shop, given)
		expect(t, []any{err, l.seen()["state"], asked}, []any{nil, succeeded, true})
	})
}

func TestWhatAnUninstallLeavesIsCountedAtItsEnd(t *testing.T) {
	away := func(l lab) {
		for _, name := range []string{"a", "b", "new"} {
			l.erase(objectsAt + name)
		}
	}
	for name, c := range map[string]struct {
		during       func(lab)
		left, unread []any
	}{
		"another client uninstalls it": {func(l lab) { away(l); l.record(3, common.StatusDeployed, second) }, []any{}, []any{}},
		"one is there": {func(l lab) {
			l.erase(objectsAt + "a")
			l.erase(objectsAt + "b")
			l.record(3, common.StatusDeployed, second)
		}, []any{"ConfigMap/new"}, []any{}},
		"one cannot be read": {func(l lab) {
			away(l)
			l.record(3, common.StatusDeployed, second)
			next := l.on
			l.on = func(w http.ResponseWriter, r *http.Request, it call) bool {
				if it.String() == "get configmaps b" {
					answer(w, 403, problem(403, "Forbidden", "PRIVATE"))
					return true
				}
				return next(w, r, it)
			}
		}, []any{}, []any{"ConfigMap/b"}},
	} {
		t.Run(name, func(t *testing.T) {
			l := newAwayLab(t, removing(release.HookPreDelete))
			plan := l.plansAway(awayOptions())
			// What is asked during the hook comes one after the other.
			l.duringHook(func() { c.during(l) })
			out := outcomeOf(l.goesAway(plan))
			expect(t, []any{out["code"], out["left"], out["unread"]}, []any{"takenOver", c.left, c.unread})
		})
	}
}

func TestARecordThatIsRefusedIsToldAtOnce(t *testing.T) {
	const said = `secrets "x" is forbidden: User "PRIVATE" cannot update resource "secrets" in API group "" in the namespace "shop"`
	const text = "This login may not update secrets in shop: the result was not stored."
	tries := func(l lab, from string) *int {
		n := 0
		next := l.on
		l.on = func(w http.ResponseWriter, r *http.Request, c call) bool {
			if c.String() == from {
				n++
				answer(w, 403, problem(403, "Forbidden", said))
				return true
			}
			return next != nil && next(w, r, c)
		}
		return &n
	}
	t.Run("of a rollback", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := newLab(t)
			given := input(t, l.planned(options()))
			n := tries(l, "update secrets "+keyOf("web", 3))
			begun := time.Now()
			_, _ = l.Rollback(t.Context(), l.api, shop, given)
			run := l.seen()
			expect(t, []any{run["state"], outcomeOf(run)["code"], outcomeOf(run)["text"], l.status(3), run["recovery"]},
				[]any{failed, "recordDenied", text, "pending-rollback", map[string]any{"possible": true}})
			if *n > 3 || time.Since(begun) > 10*time.Second {
				t.Errorf("%d tries in %s", *n, time.Since(begun))
			}
		})
	})
	t.Run("of an uninstall", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := newAwayLab(t, removing(release.HookPreDelete))
			given := input(t, l.plansAway(awayOptions()))
			var n *int
			l.duringHook(func() { n = tries(l, "update secrets "+keyOf("web", 2)) })
			_, _ = l.Uninstall(t.Context(), l.api, shop, given)
			<-l.Run(shop).done
			run := l.seen()
			expect(t, []any{run["state"], outcomeOf(run)["code"], outcomeOf(run)["text"], l.status(2)}, []any{failed, "recordDenied", text + " Every object is gone.", "uninstalling"})
			if *n > 3 {
				t.Errorf("%d tries", *n)
			}
		})
	})
}

func TestTheObjectOfAHookThatCannotBeDeletedHasItsReason(t *testing.T) {
	l := newLab(t, func(r *release.Release) {
		hook := job("hook", release.HookPreRollback)
		hook.DeletePolicies = []release.HookDeletePolicy{release.HookSucceeded}
		r.Hooks = []*release.Hook{hook}
	})
	l.ends("Complete")
	next := l.on
	given := input(t, l.planned(options()))
	denied := refuse("delete jobs hook", 403, problem(403, "Forbidden", `jobs.batch "hook" is forbidden: User "PRIVATE" cannot delete resource "jobs" in API group "batch"`))
	l.on = func(w http.ResponseWriter, r *http.Request, c call) bool { return denied(w, r, c) || next(w, r, c) }
	_, _ = l.Rollback(t.Context(), l.api, shop, given)
	expect(t, outcomeOf(l.seen())["text"], "This login may not delete jobs.batch in shop: the object of the hook Job/hook could not be deleted.")
}

func TestALoginThatEndedIsNoLostCluster(t *testing.T) {
	ended := &url.Error{Op: "Delete", URL: "https://PRIVATE", Err: errors.New("getting credentials: exec: executable PRIVATE failed with exit code 1")}
	expect(t, explain(ended, "x"), told{text: "The login ended.", denied: true})
}

func TestAPendingRecordWithoutARunIsKnown(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		settled := settleFor
		settleFor = time.Second
		defer func() { settleFor = settled }()
		l := newLab(t)
		given := input(t, l.planned(options()))
		during := true
		l.on = func(w http.ResponseWriter, _ *http.Request, c call) bool {
			if c.String() != "update secrets "+keyOf("web", 3) {
				return false
			}
			during = during && !l.LeftOpen(shop, 3)
			answer(w, 503, problem(503, "ServiceUnavailable", "PRIVATE"))
			return true
		}
		_, _ = l.Rollback(t.Context(), l.api, shop, given)
		expect(t, []any{during, l.LeftOpen(shop, 3), l.LeftOpen(shop, 2)}, []any{true, true, false})
	})
}
