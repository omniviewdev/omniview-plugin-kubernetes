package operate

import (
	"errors"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"helm.sh/helm/v4/pkg/release/common"
	release "helm.sh/helm/v4/pkg/release/v1"
)

// atWork is a record of an operation that stands in these hooks.
func atWork(hooks ...*release.Hook) func(*release.Release) {
	return func(r *release.Release) {
		for _, h := range hooks {
			h.LastRun.Phase = release.HookPhaseRunning
		}
		r.Hooks = hooks
	}
}

func (l lab) jobIs(name string, spec, status map[string]any) {
	l.put(jobsAt+name, func(o map[string]any) {
		o["apiVersion"], o["kind"], o["spec"], o["status"] = "batch/v1", "Job", spec, status
		o["metadata"] = map[string]any{"name": name, "namespace": "shop"}
	})
}

func ended(how string) map[string]any {
	return map[string]any{"conditions": []any{map[string]any{"type": how, "status": "True"}}}
}

func checkOf(t *testing.T, plan map[string]any, id string) map[string]any {
	t.Helper()
	for _, c := range plan["checks"].([]any) {
		if c := c.(map[string]any); c["id"] == id {
			return c
		}
	}
	t.Fatalf("no check %s, ready is %v", id, plan["ready"])
	return nil
}

func answers(verb, resource string, code int, reason string) func(http.ResponseWriter, *http.Request, call) bool {
	return func(w http.ResponseWriter, _ *http.Request, c call) bool {
		if c.verb != verb || c.resource != resource {
			return false
		}
		answer(w, code, problem(code, reason, "PRIVATE"))
		return true
	}
}

const waits = "Hook Job/hook has not ended: wait, or delete it if stuck."

// Each of these is a state of the cluster in which a person asks to mark a pending record as failed.
func TestARecoveryWaitsForTheHook(t *testing.T) {
	claim := &release.Hook{Name: "data", Kind: "PersistentVolumeClaim", Manifest: "apiVersion: v1\nkind: PersistentVolumeClaim\nmetadata: {name: data}\nspec: {}\n"}
	pod := &release.Hook{Name: "once", Kind: "Pod", Manifest: "apiVersion: v1\nkind: Pod\nmetadata: {name: once}\nspec: {}\n"}
	const podAt = "/api/v1/namespaces/shop/pods/once"
	nameless := job("")
	nameless.Manifest = strings.Replace(job("hook").Manifest, "name: hook", "generateName: migrate-", 1)
	deleted := func(path string, in time.Duration, first func(lab)) func(lab) {
		return func(l lab) {
			first(l)
			l.put(path, func(o map[string]any) {
				metadataOf(o)["deletionTimestamp"] = time.Now().Add(in).UTC().Format(time.RFC3339)
			})
		}
	}
	going := func(kind, path, phase string) func(lab) {
		return func(l lab) {
			l.put(path, func(o map[string]any) {
				o["apiVersion"], o["kind"], o["status"] = "v1", kind, map[string]any{"phase": phase}
				o["metadata"] = map[string]any{"name": path[strings.LastIndex(path, "/")+1:], "namespace": "shop"}
			})
		}
	}
	is := func(spec, status map[string]any) func(lab) { return func(l lab) { l.jobIs("hook", spec, status) } }
	for name, c := range map[string]struct {
		hooks       []*release.Hook
		is          func(lab)
		ready       bool
		state, said string
	}{
		"no hooks":              {nil, nil, true, pass, "No hook of this operation is at work."},
		"running":               {[]*release.Hook{job("hook")}, is(nil, map[string]any{"active": 1}), false, fail, waits},
		"not seen by its maker": {[]*release.Hook{job("hook")}, is(nil, nil), false, fail, waits},
		"between two tries":     {[]*release.Hook{job("hook")}, is(nil, map[string]any{"failed": 1}), false, fail, waits},
		"ended":                 {[]*release.Hook{job("hook")}, is(nil, ended("Complete")), true, pass, "No hook of this operation is at work."},
		"failed":                {[]*release.Hook{job("hook")}, is(nil, ended("Failed")), true, pass, "No hook of this operation is at work."},
		"deleted":               {[]*release.Hook{job("hook")}, nil, true, unknown, "Hook Job/hook is not there: it ended and was deleted, or it is about to start."},
		"two deleted":           {[]*release.Hook{job("early"), job("hook")}, nil, true, unknown, "Hooks Job/early and Job/hook are not there: they ended and were deleted, or they are about to start."},
		"named by the server":   {[]*release.Hook{nameless}, nil, true, unknown, "Nobody knows whether hook Job/migrate-* has ended."},
		"suspended":             {[]*release.Hook{job("hook")}, is(map[string]any{"suspend": true}, nil), true, unknown, "Nobody knows whether hook Job/hook has ended."},
		"suspended, its Pod is not gone": {
			[]*release.Hook{job("hook")}, is(map[string]any{"suspend": true}, map[string]any{"active": 1}), false, fail, waits,
		},
		"held back from its deletion":                 {[]*release.Hook{job("hook")}, deleted(jobsAt+"hook", -time.Hour, is(nil, nil)), true, unknown, "Nobody knows whether hook Job/hook has ended."},
		"held back, and its Pod runs":                 {[]*release.Hook{job("hook")}, deleted(jobsAt+"hook", -time.Hour, is(nil, map[string]any{"active": 1})), true, unknown, "Nobody knows whether hook Job/hook has ended."},
		"held back after it ended":                    {[]*release.Hook{job("hook")}, deleted(jobsAt+"hook", -time.Hour, is(nil, ended("Complete"))), true, pass, "No hook of this operation is at work."},
		"a Pod whose node is gone":                    {[]*release.Hook{pod}, deleted(podAt, -time.Hour, going("Pod", podAt, "Running")), true, unknown, "Nobody knows whether hook Pod/once has ended."},
		"a Pod that still has time to end":            {[]*release.Hook{pod}, deleted(podAt, time.Hour, going("Pod", podAt, "Running")), false, fail, "Hook Pod/once is being deleted and can still run: check again soon."},
		"a Job that is deleted at a time yet to come": {[]*release.Hook{job("hook")}, deleted(jobsAt+"hook", time.Hour, is(nil, nil)), false, fail, "Hook Job/hook is being deleted and can still run: check again soon."},
		"a Job deleted a minute ago":                  {[]*release.Hook{job("hook")}, deleted(jobsAt+"hook", -time.Minute, is(nil, map[string]any{"active": 1})), false, fail, "Hook Job/hook is being deleted and can still run: check again soon."},
		"a Pod deleted a minute ago":                  {[]*release.Hook{pod}, deleted(podAt, -time.Minute, going("Pod", podAt, "Running")), false, fail, "Hook Pod/once is being deleted and can still run: check again soon."},
		"unreadable": {
			[]*release.Hook{job("hook")}, func(l lab) { l.on = answers("get", "jobs", 403, "Forbidden") }, true, unknown,
			"This login may not read hook Job/hook: look at it with one that may.",
		},
		"no answer": {
			[]*release.Hook{job("hook")}, func(l lab) { l.on = answers("get", "jobs", 500, "InternalError") }, false, fail,
			"The cluster did not say whether hook Job/hook has ended. Check again.",
		},
		"of a version that is not served": {
			[]*release.Hook{{Name: "hook", Kind: "Job", Manifest: strings.Replace(job("hook").Manifest, "batch/v1", "batch/v0", 1)}}, nil, true, unknown, "Nobody knows whether hook Job/hook has ended.",
		},
		"a Pod":               {[]*release.Hook{pod}, going("Pod", podAt, "Pending"), false, fail, strings.ReplaceAll(waits, "Job/hook", "Pod/once")},
		"a Pod that ended":    {[]*release.Hook{pod}, going("Pod", podAt, "Succeeded"), true, pass, "No hook of this operation is at work."},
		"a kind of no end":    {[]*release.Hook{claim}, going("PersistentVolumeClaim", "/api/v1/namespaces/shop/persistentvolumeclaims/data", "Pending"), true, unknown, "Helm does not wait for hook PersistentVolumeClaim/data, but it can still be at work."},
		"two, the first over": {[]*release.Hook{job("early"), job("hook")}, func(l lab) { l.jobIs("early", nil, ended("Complete")); l.jobIs("hook", nil, nil) }, false, fail, waits},
		"two at work": {
			[]*release.Hook{job("early"), job("hook")}, func(l lab) { l.jobIs("early", nil, nil); l.jobIs("hook", nil, nil) }, false, fail,
			"Hooks Job/early and Job/hook have not ended: wait, or delete them if stuck.",
		},
	} {
		t.Run(name, func(t *testing.T) {
			l := newLab(t)
			l.record(3, common.StatusPendingRollback, first, atWork(c.hooks...))
			if c.is != nil {
				c.is(l)
			}
			plan, err := l.PlanRecovery(t.Context(), l.api, shop, "")
			if err != nil {
				t.Fatal(err)
			}
			got := checkOf(t, plan, "hooks")
			expect(t, []any{plan["ready"], got["state"], got["text"], got["blocks"], plan["execute"] != nil}, []any{c.ready, c.state, c.said, !c.ready, c.ready})
			if !c.ready {
				return
			}
			if _, err := l.Recover(t.Context(), l.api, shop, input(t, plan)); err != nil {
				t.Fatal(err)
			}
			expect(t, l.status(3), "failed")
		})
	}
}

// The record says that the hook runs before its Job is there, so the record does not change when the Job comes.
func TestARecoveryLooksAtTheHookAgainBeforeItWrites(t *testing.T) {
	for name, c := range map[string]struct {
		change func(lab)
		said   string
	}{
		"it began":            {func(l lab) { l.jobIs("hook", nil, map[string]any{"active": 1}) }, waits + " Nothing was changed."},
		"nobody answers":      {func(l lab) { l.on = answers("get", "jobs", 500, "InternalError") }, "The cluster did not say whether hook Job/hook has ended. Check again. Nothing was changed."},
		"it may not be read":  {func(l lab) { l.on = answers("get", "jobs", 403, "Forbidden") }, ""},
		"it began, and ended": {func(l lab) { l.jobIs("hook", nil, ended("Failed")) }, ""},
	} {
		t.Run(name, func(t *testing.T) {
			l := newLab(t)
			l.record(3, common.StatusPendingRollback, first, atWork(job("hook")))
			plan, err := l.PlanRecovery(t.Context(), l.api, shop, "")
			if err != nil {
				t.Fatal(err)
			}
			c.change(l)
			l.reset()
			_, err = l.Recover(t.Context(), l.api, shop, input(t, plan))
			if c.said == "" {
				expect(t, []any{err, l.status(3)}, []any{nil, "failed"})
				return
			}
			if err == nil {
				t.Fatal("it marked the record as failed")
			}
			expect(t, []any{sdk.ErrorCode(err), l.status(3), l.wrote()}, []any{"CONFLICT", "pending-rollback", []string(nil)})
			if !strings.Contains(err.Error(), c.said) {
				t.Errorf("it says %q, want %q", err, c.said)
			}
			// It is no lock: the Job is deleted, the cluster answers, and the next plan passes.
			l.on = nil
			l.erase(jobsAt + "hook")
			if plan, err = l.PlanRecovery(t.Context(), l.api, shop, ""); err != nil {
				t.Fatal(err)
			}
			if _, err := l.Recover(t.Context(), l.api, shop, input(t, plan)); err != nil {
				t.Fatal(err)
			}
			expect(t, l.status(3), "failed")
		})
	}
}

// An uninstall asks the same question, so it has the same answer for a Job that waits for its next try.
func TestAnUninstallWaitsForAHookBetweenTwoTries(t *testing.T) {
	l := lab{newAPI(t), New()}
	l.record(1, common.StatusPendingInstall, second, atWork(job("hook")))
	l.put(secretsAt+keyOf("web", 1), func(o map[string]any) { metadataOf(o)["creationTimestamp"] = "2026-01-01T00:00:00Z" })
	l.jobIs("hook", nil, map[string]any{"failed": 1})
	expect(t, stateOf(l.plansAway(awayOptions()), "quiet"), fail)
	l.jobIs("hook", nil, ended("Failed"))
	expect(t, stateOf(l.plansAway(awayOptions()), "quiet"), unknown)
}

// A rollback copies the hooks of an older revision with their last run.
func TestARecoveryPassesOverTheHookOfAnOlderOperation(t *testing.T) {
	deployed := time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)
	rollback, uninstall := common.StatusPendingRollback, common.StatusUninstalling
	for name, c := range map[string]struct {
		status                     common.Status
		deployed, deleted, started time.Time
		ready                      bool
	}{
		"of an older one": {rollback, deployed, time.Time{}, deployed.Add(-time.Hour), true},
		"of this one":     {rollback, deployed, time.Time{}, deployed.Add(time.Second), false},
		"no start":        {rollback, deployed, time.Time{}, time.Time{}, false},
		"no deployment":   {rollback, time.Time{}, time.Time{}, deployed, false},
		// The clock of the client that uninstalls is behind that of the one that deployed.
		"of an uninstall, by another clock": {uninstall, deployed, deployed.Add(-time.Hour), deployed.Add(-time.Hour + time.Second), false},
		"older than the uninstall":          {uninstall, deployed, deployed.Add(time.Hour), deployed.Add(time.Second), true},
		"an uninstall of no time":           {uninstall, deployed, time.Time{}, deployed.Add(-time.Hour), false},
	} {
		t.Run(name, func(t *testing.T) {
			l := newLab(t)
			l.record(3, c.status, first, atWork(job("hook")), func(r *release.Release) {
				r.Info.LastDeployed, r.Info.Deleted, r.Hooks[0].LastRun.StartedAt = c.deployed, c.deleted, c.started
			})
			l.jobIs("hook", nil, map[string]any{"active": 1})
			plan, err := l.PlanRecovery(t.Context(), l.api, shop, "")
			if err != nil {
				t.Fatal(err)
			}
			expect(t, plan["ready"], c.ready)
		})
	}
}

// The first write has no usable answer, and the hook begins before the next one.
func TestARecoveryLooksAtTheHookBeforeEachWrite(t *testing.T) {
	for name, c := range map[string]struct {
		code  int
		ends  bool
		tries int
		is    string
	}{
		"the answer was lost":              {http.StatusServiceUnavailable, false, 1, "pending-rollback"},
		"the write was refused":            {http.StatusTooManyRequests, false, 1, "pending-rollback"},
		"the hook ended while it is asked": {http.StatusServiceUnavailable, true, 2, "failed"},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				l := newLab(t)
				l.record(3, common.StatusPendingRollback, first, atWork(job("hook")))
				plan, err := l.PlanRecovery(t.Context(), l.api, shop, "")
				if err != nil {
					t.Fatal(err)
				}
				var tries atomic.Int32
				l.on = func(w http.ResponseWriter, _ *http.Request, it call) bool {
					if it.String() != "update secrets "+keyOf("web", 3) || tries.Add(1) > 1 {
						return false
					}
					l.jobIs("hook", nil, map[string]any{"active": 1})
					if c.ends {
						time.AfterFunc(2*time.Second, func() { l.jobIs("hook", nil, ended("Complete")) })
					}
					answer(w, c.code, problem(c.code, "", "PRIVATE"))
					return true
				}
				_, err = l.Recover(t.Context(), l.api, shop, input(t, plan))
				expect(t, []any{int(tries.Load()), l.status(3)}, []any{c.tries, c.is})
				if err == nil != c.ends {
					t.Fatal(err)
				}
				var marked interface{ ActionOutcomeUnknown() bool }
				switch lost := errors.As(err, &marked) && marked.ActionOutcomeUnknown(); {
				case c.ends:
				case c.code == http.StatusTooManyRequests:
					expect(t, []any{lost, sdk.ErrorCode(err), strings.Contains(err.Error(), waits+" Nothing was changed.")}, []any{false, "CONFLICT", true})
				default:
					expect(t, lost, true)
				}
			})
		})
	}
}

// The record is about to say failed, and the hook is still judged as that of an uninstall.
func TestARecoveryOfAnUninstallLooksAtTheHookAgain(t *testing.T) {
	deployed := time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)
	l := newLab(t)
	l.record(3, common.StatusUninstalling, first, atWork(job("hook")), func(r *release.Release) {
		r.Info.LastDeployed, r.Info.Deleted = deployed, deployed.Add(-time.Hour)
		r.Hooks[0].LastRun.StartedAt = r.Info.Deleted.Add(time.Second)
	})
	plan, err := l.PlanRecovery(t.Context(), l.api, shop, "")
	if err != nil {
		t.Fatal(err)
	}
	l.jobIs("hook", nil, map[string]any{"active": 1})
	_, err = l.Recover(t.Context(), l.api, shop, input(t, plan))
	expect(t, []any{sdk.ErrorCode(err), l.status(3)}, []any{"CONFLICT", "uninstalling"})
}
