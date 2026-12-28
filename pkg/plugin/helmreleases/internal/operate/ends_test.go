package operate

import (
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"helm.sh/helm/v4/pkg/release/common"
	release "helm.sh/helm/v4/pkg/release/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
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
		"it is gone":            {func(l lab) { l.erase("/api/v1/namespaces/shop") }, "Failed", "namespaceGoes", "The namespace was deleted. The hook Job/hook failed."},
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

func TestANamespaceThatGoesBeforeTheRecordIsTheReason(t *testing.T) {
	l := newLab(t)
	given := input(t, l.planned(options()))
	next := refuse("create secrets "+keyOf("web", 3), 403, problem(403, "Forbidden", "because it is being terminated"))
	l.on = func(w http.ResponseWriter, r *http.Request, c call) bool {
		if c.dry {
			return false
		}
		if c.verb == "create" && c.resource == "secrets" {
			l.put("/api/v1/namespaces/shop", func(o map[string]any) {
				o["apiVersion"], o["kind"], o["metadata"], o["status"] = "v1", "Namespace", map[string]any{"name": "shop"}, map[string]any{"phase": "Terminating"}
			})
		}
		return next(w, r, c)
	}
	_, _ = l.Rollback(t.Context(), l.api, shop, given)
	out := outcomeOf(l.seen())
	expect(t, []any{l.seen()["state"], out["code"], out["text"]}, []any{refused, "namespaceGoes", "The namespace is being deleted. The cluster forbids it: the new record was not stored."})
}

func TestAnUninstallSaysThatNothingWasDeleted(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newAwayLab(t, removing(release.HookPreDelete))
		plan := l.plansAway(awayOptions())
		l.whileHook("Complete", l.halt)
		run := l.goesAway(plan)
		expect(t, []any{run["state"], outcomeOf(run)["text"], l.color("a"), l.status(2)}, []any{stopped, "Stopped in Omniview. Nothing of the release was deleted.", "blue", "failed"})
	})
}

func TestAPlanNamesTheRightToReadTheRecords(t *testing.T) {
	denied := refuse("list secrets", 403, problem(403, "Forbidden", "PRIVATE"))
	for name, plan := range map[string]func(*testing.T) error{
		"install": func(t *testing.T) error {
			l := newInstallLab(t, nil)
			l.on = denied
			_, err := l.PlanInstall(t.Context(), l.api, shop, installOptions(), ofRepository(""))
			return err
		},
		"upgrade": func(t *testing.T) error {
			l := newUpgradeLab(t, nil)
			l.on = denied
			_, err := l.PlanUpgrade(t.Context(), l.api, shop, upgradeOptions(), ofRepository(""))
			return err
		},
		"rollback": func(t *testing.T) error {
			l := newLab(t)
			l.on = denied
			_, err := l.Plan(t.Context(), l.api, shop, options())
			return err
		},
		"uninstall": func(t *testing.T) error {
			l := newAwayLab(t)
			l.on = denied
			_, err := l.PlanUninstall(t.Context(), l.api, shop, awayOptions())
			return err
		},
		"recovery": func(t *testing.T) error {
			l := newLab(t)
			l.on = denied
			_, err := l.PlanRecovery(t.Context(), l.api, shop, "")
			return err
		},
	} {
		t.Run(name, func(t *testing.T) {
			if err := plan(t); sdk.ErrorCode(err) != "INVALID_REQUEST" || !strings.Contains(err.Error(), "This login may not list secrets in shop.") {
				t.Error(err)
			}
		})
	}
	// The page of a run has words of its own for it.
	l := newLab(t)
	l.on = denied
	if _, _, err := l.Operations.Look(t.Context(), l.api, shop); !apierrors.IsForbidden(err) {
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
							o["metadata"] = map[string]any{"name": "hook-abc", "namespace": "shop", "labels": map[string]any{"controller-uid": uid}}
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

func TestAnUninstallWhoseLoginEndedSaysSo(t *testing.T) {
	for name, fails := range map[string]func(*http.Request) bool{
		"before it looks at an object": func(*http.Request) bool { return true },
		"before it deletes it":         func(r *http.Request) bool { return !reads(r) },
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				l := newAwayLab(t, removing(release.HookPreDelete))
				plan := l.plansAway(awayOptions())
				l.whileHook("Complete", func() {})
				var ended atomic.Bool
				l.loggedOut = func(r *http.Request) bool { return ended.Load() && fails(r) }
				next := l.on
				l.on = func(w http.ResponseWriter, r *http.Request, c call) bool {
					if c.verb == "delete" && c.resource == "configmaps" && !c.dry {
						ended.Store(true) // This one is still answered.
					}
					return next(w, r, c)
				}
				run := l.goesAway(plan)
				out := outcomeOf(run)
				expect(t, []any{run["state"], out["code"], out["text"]}, []any{failed, "clusterLost", "The login ended: ConfigMap/b. The result could not be stored."})
			})
		})
	}
}
