package operate

import (
	"net/http"
	"strings"
	"testing"
	"testing/synctest"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"helm.sh/helm/v4/pkg/release/common"
	release "helm.sh/helm/v4/pkg/release/v1"
)

// A person who deletes the namespace takes the ground away from a change. That is the reason of what follows.
func TestANamespaceThatGoesIsTheReason(t *testing.T) {
	going := func(l lab) {
		l.put("/api/v1/namespaces/shop", func(o map[string]any) {
			o["apiVersion"], o["kind"], o["status"] = "v1", "Namespace", map[string]any{"phase": "Terminating"}
			if o["metadata"] == nil {
				o["metadata"] = map[string]any{"name": "shop"}
			}
		})
	}
	for name, c := range map[string]struct {
		during     func(lab)
		ends       string
		code, text string
	}{
		"the hook fails":        {going, "Failed", "namespaceGoes", "The namespace is being deleted. The hook Job/hook failed."},
		"another client has it": {func(l lab) { going(l); l.record(4, common.StatusDeployed, second) }, "Complete", "namespaceGoes", "The namespace is being deleted. The release was uninstalled, or another client changed it, so Omniview stopped."},
		"it stays":              {func(lab) {}, "Failed", "hookFailed", "The hook Job/hook failed."},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				l := newLab(t, hooked(release.HookPreRollback))
				given := input(t, l.planned(options()))
				l.whileHook(c.ends, func() { c.during(l) })
				_, _ = l.Rollback(t.Context(), l.api, shop, given)
				out := outcomeOf(l.seen())
				expect(t, []any{out["code"], out["text"]}, []any{c.code, c.text})
			})
		})
	}
}

func TestAnUninstallSaysThatNothingWasDeleted(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newAwayLab(t, removing(release.HookPreDelete))
		plan := l.plansAway(awayOptions())
		l.whileHook("Complete", l.halt)
		run := l.goesAway(plan)
		expect(t, []any{run["state"], outcomeOf(run)["text"], l.color("a"), l.status(2)}, []any{stopped, "Stopped in Omniview: nothing was deleted.", "blue", "failed"})
	})
}

func TestAnInstallNamesTheRightToReadTheRecords(t *testing.T) {
	l := newInstallLab(t, nil)
	l.on = refuse("list secrets", 403, problem(403, "Forbidden", "PRIVATE"))
	_, err := l.PlanInstall(t.Context(), l.api, shop, installOptions(), ofRepository(""))
	if sdk.ErrorCode(err) != "INVALID_REQUEST" || !strings.Contains(err.Error(), "This login may not list secrets in shop.") {
		t.Error(err)
	}
}

// kubectl delete job --cascade=orphan leaves the Pod at work.
func TestThePodOfADeletedHookCanStillRun(t *testing.T) {
	for phase, want := range map[string][]any{"Running": {"/Pod/shop/hook-abc"}, "Succeeded": {}} {
		t.Run(phase, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				l := newLab(t, hooked(release.HookPreRollback))
				given := input(t, l.planned(options()))
				l.on = func(_ http.ResponseWriter, _ *http.Request, c call) bool {
					if job := l.get(jobsAt + "hook"); c.String() == "watch jobs" && job != nil {
						uid := metadataOf(job)["uid"]
						l.put("/api/v1/namespaces/shop/pods/hook-abc", func(o map[string]any) {
							o["apiVersion"], o["kind"], o["status"] = "v1", "Pod", map[string]any{"phase": phase}
							o["metadata"] = map[string]any{"name": "hook-abc", "namespace": "shop", "labels": map[string]any{"batch.kubernetes.io/controller-uid": uid}}
						})
						l.erase(jobsAt + "hook")
					}
					return false
				}
				_, _ = l.Rollback(t.Context(), l.api, shop, given)
				out := outcomeOf(l.seen())
				expect(t, []any{out["code"], out["stillRunning"]}, []any{"hookGone", want})
			})
		})
	}
}
