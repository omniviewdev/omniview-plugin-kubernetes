package operate

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"helm.sh/helm/v4/pkg/release/common"
	release "helm.sh/helm/v4/pkg/release/v1"
)

const claimsAt = "/api/v1/namespaces/shop/persistentvolumeclaims/"

// ofOther makes an object of another release out of one, or a new one.
func ofOther(kind, name string) func(map[string]any) {
	return func(o map[string]any) {
		if o["kind"] == nil {
			o["apiVersion"], o["kind"] = "v1", kind
			if kind == "Job" {
				o["apiVersion"] = "batch/v1"
			}
		}
		m := metadataOf(o)
		m["name"], m["namespace"], m["annotations"] = name, "shop", map[string]any{releaseName: "other", releaseNamespace: "shop"}
	}
}

func patiently(t *testing.T, d time.Duration) {
	settled, looked, read := settleFor, lookFor, readFor
	settleFor, lookFor, readFor = d, d, d
	t.Cleanup(func() { settleFor, lookFor, readFor = settled, looked, read })
}

func (l lab) loseOnce(what string) {
	var once atomic.Bool
	l.lose = func(c call) bool { return c.String() == what && !c.dry && once.CompareAndSwap(false, true) }
}

// duringHook does something while the hook of a run is watched, once.
func (l lab) duringHook(f func()) {
	l.ends("Complete")
	next := l.on
	var once sync.Once
	l.on = func(w http.ResponseWriter, r *http.Request, c call) bool {
		if c.String() == "watch jobs" {
			once.Do(f)
		}
		return next(w, r, c)
	}
}

func TestWhatBelongsToAnotherIsNeverWritten(t *testing.T) {
	marks := map[string]func(map[string]any){
		"another release": ofOther("ConfigMap", ""),
		"Flux": func(o map[string]any) {
			metadataOf(o)["labels"] = map[string]any{"kustomize.toolkit.fluxcd.io/name": "apps"}
		},
		"Argo CD": func(o map[string]any) {
			metadataOf(o)["annotations"].(map[string]any)["argocd.argoproj.io/tracking-id"] = "apps"
		},
		"nobody we know": func(o map[string]any) { metadataOf(o)["uid"] = "uid-other" },
	}
	for who, mark := range marks {
		for _, name := range []string{"a", "new"} {
			t.Run(name+" of "+who, func(t *testing.T) {
				synctest.Test(t, func(t *testing.T) {
					l := newLab(t, hooked(release.HookPreRollback))
					given := input(t, l.planned(options()))
					l.duringHook(func() {
						l.put(objectsAt+name, func(o map[string]any) { mark(o); metadataOf(o)["name"] = name })
					})
					was := l.color(name)
					_, err := l.Rollback(t.Context(), l.api, shop, given)
					expect(t, sdk.ErrorCode(err), "PARTIAL_RESULT")
					expect(t, l.color(name), was)
					run := l.seen()
					expect(t, []any{run["state"], outcomeOf(run)["code"], l.status(3)}, []any{failed, "objectTaken", "failed"})
				})
			})
		}
	}
	t.Run("between the look at an object and its write", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			for _, c := range []struct{ at, name string }{{"patch configmaps a", "a"}, {"delete configmaps new", "new"}} {
				l := newLab(t)
				given := input(t, l.planned(options()))
				was := l.color(c.name)
				l.at(c.at, func() { l.put(objectsAt+c.name, ofOther("ConfigMap", c.name)) })
				_, _ = l.Rollback(t.Context(), l.api, shop, given)
				expect(t, l.color(c.name), was)
				expect(t, outcomeOf(l.seen())["code"], "objectTaken")
			}
		})
	})
	t.Run("what a controller writes meanwhile stops nothing", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := newLab(t)
			given := input(t, l.planned(options()))
			l.at("patch configmaps a", func() { l.put(objectsAt+"a", func(o map[string]any) { o["status"] = "x" }) })
			_, err := l.Rollback(t.Context(), l.api, shop, given)
			expect(t, []any{err, l.color("a"), l.status(3)}, []any{nil, "red", "deployed"})
		})
	})
	t.Run("what was made meanwhile is not taken over", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := newLab(t, hooked(release.HookPreRollback))
			given := input(t, l.planned(options()))
			l.duringHook(func() { l.put(objectsAt+"old", ofOther("ConfigMap", "old")) })
			_, _ = l.Rollback(t.Context(), l.api, shop, given)
			expect(t, []any{l.color("old"), outcomeOf(l.seen())["code"]}, []any{"", "objectTaken"})
		})
	})
}

func TestTheObjectOfAHookThatIsNotOfThePlan(t *testing.T) {
	l := newLab(t, hooked(release.HookPreRollback))
	l.ends("Complete")
	given := input(t, l.planned(options()))
	l.put(jobsAt+"hook", ofOther("Job", "hook"))
	uid := metadataOf(l.get(jobsAt + "hook"))["uid"]
	l.reset()
	_, err := l.Rollback(t.Context(), l.api, shop, given)
	expect(t, sdk.ErrorCode(err), "CONFLICT")
	expect(t, l.wrote(), []string(nil))
	expect(t, metadataOf(l.get(jobsAt + "hook"))["uid"], uid)

	t.Run("also after the check", func(t *testing.T) {
		l := newLab(t, hooked(release.HookPreRollback))
		given := input(t, l.planned(options()))
		l.at("create secrets "+keyOf("web", 3), func() { l.put(jobsAt+"hook", ofOther("Job", "hook")) })
		uid := func() any { return metadataOf(l.get(jobsAt + "hook"))["uid"] }
		_, _ = l.Rollback(t.Context(), l.api, shop, given)
		run := l.seen()
		if l.get(jobsAt+"hook") == nil || textIn(l.get(jobsAt+"hook"), "annotations", releaseName) != "other" {
			t.Error("the Job of another release was replaced", uid())
		}
		expect(t, []any{run["state"], outcomeOf(run)["code"], l.color("a")}, []any{failed, "objectTaken", "blue"})
	})
}

func (l lab) erase(path string) {
	l.api.mu.Lock()
	defer l.api.mu.Unlock()
	delete(l.objects, path)
}

func TestTheReleaseGoesWhileItIsRolledBack(t *testing.T) {
	uninstall := func(l lab) {
		for i := 1; i < 4; i++ {
			l.erase(secretsAt + keyOf("web", i))
		}
		for _, name := range []string{"a", "b", "new"} {
			l.erase(objectsAt + name)
		}
	}
	t.Run("uninstalled during a hook", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := newLab(t, hooked(release.HookPreRollback))
			given := input(t, l.planned(options()))
			l.duringHook(func() { uninstall(l) })
			_, err := l.Rollback(t.Context(), l.api, shop, given)
			expect(t, sdk.ErrorCode(err), "CANCELLED")
			run := l.seen()
			expect(t, []any{run["state"], outcomeOf(run)["code"], run["record"], l.color("a"), l.color("old"), l.status(3)}, []any{stopped, "takenOver", nil, "none", "none", "none"})
		})
	})
	t.Run("uninstalled before an object is made", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := newLab(t)
			given := input(t, l.planned(options()))
			l.at("patch configmaps a", func() { uninstall(l) })
			_, _ = l.Rollback(t.Context(), l.api, shop, given)
			expect(t, []any{outcomeOf(l.seen())["code"], l.color("old")}, []any{"takenOver", "none"})
		})
	})
	t.Run("another client made a newer revision", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := newLab(t, hooked(release.HookPreRollback))
			given := input(t, l.planned(options()))
			l.duringHook(func() { l.record(4, common.StatusDeployed, second) })
			_, _ = l.Rollback(t.Context(), l.api, shop, given)
			run := l.seen()
			expect(t, []any{outcomeOf(run)["code"], l.color("a"), l.status(3), l.status(4), recordOf(run)["settled"]}, []any{"takenOver", "blue", "failed", "deployed", true})
		})
	})
	t.Run("a newer revision at the end is not written over", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := newLab(t)
			given := input(t, l.planned(options()))
			l.at("delete configmaps new", func() { l.record(4, common.StatusDeployed, second) })
			_, _ = l.Rollback(t.Context(), l.api, shop, given)
			expect(t, []any{outcomeOf(l.seen())["code"], l.status(3), l.status(4)}, []any{"takenOver", "failed", "deployed"})
		})
	})
	t.Run("the record changes at the very end", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			patiently(t, time.Second)
			l := newLab(t)
			given := input(t, l.planned(options()))
			l.at("update secrets "+keyOf("web", 3), func() {
				l.put(secretsAt+keyOf("web", 3), func(o map[string]any) {
					metadataOf(o)["labels"].(map[string]any)["status"] = "uninstalled"
					delete(o, "data")
				})
			})
			_, _ = l.Rollback(t.Context(), l.api, shop, given)
			run := l.seen()
			expect(t, []any{outcomeOf(run)["code"], recordOf(run)["status"]}, []any{"takenOver", "uninstalled"})
		})
	})
	t.Run("the head changes after the check", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := newLab(t)
			given := input(t, l.planned(options()))
			var once sync.Once
			l.on = func(_ http.ResponseWriter, r *http.Request, c call) bool {
				// Helm lists whole records, which the check does not.
				if c.String() == "list secrets" && !strings.Contains(r.Header.Get("Accept"), "Partial") {
					once.Do(func() {
						l.erase(secretsAt + keyOf("web", 2))
						l.record(2, common.StatusDeployed, second+configMap("other", "x"))
						l.install(configMap("other", "x"))
					})
				}
				return false
			}
			_, _ = l.Rollback(t.Context(), l.api, shop, given)
			expect(t, []any{l.seen()["state"], l.color("other"), l.color("a"), l.status(3)}, []any{refused, "x", "blue", "none"})
		})
	})
}

func TestTheAnswerOfARecordIsLost(t *testing.T) {
	third := keyOf("web", 3)
	for name, c := range map[string]struct {
		lost string
		hook bool
	}{
		"of the new one":    {"create secrets " + third, false},
		"of one in between": {"update secrets " + third, true},
		"of the last one":   {"update secrets " + third, false},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				patiently(t, time.Second)
				l := newLab(t)
				if c.hook {
					l = newLab(t, hooked(release.HookPreRollback))
					l.ends("Complete")
				}
				given := input(t, l.planned(options()))
				l.loseOnce(c.lost)
				_, err := l.Rollback(t.Context(), l.api, shop, given)
				expect(t, []any{err, l.seen()["state"], l.status(3), l.status(2)}, []any{nil, succeeded, "deployed", "superseded"})
			})
		})
	}
	// away has no record be read or written from a request on.
	away := func(l lab, from string, reached bool) (back func()) {
		var gone, over atomic.Bool
		l.lose = func(c call) bool {
			if c.String() == from && !c.dry && reached {
				gone.Store(true)
			}
			return gone.Load() && !over.Load() && c.resource == "secrets"
		}
		l.on = func(_ http.ResponseWriter, _ *http.Request, c call) bool {
			if c.String() == from && !c.dry && !reached {
				gone.Store(true)
			}
			if over.Load() {
				return false
			}
			if gone.Load() && c.resource == "secrets" && c.verb != "create" && c.verb != "update" || gone.Load() && !reached {
				panic(http.ErrAbortHandler)
			}
			return false
		}
		return func() { over.Store(true) }
	}
	for name, reached := range map[string]bool{"stored": true, "not stored": false} {
		t.Run("of the new one, and nobody can read it: "+name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				patiently(t, time.Second)
				l := newLab(t)
				given := input(t, l.planned(options()))
				away(l, "create secrets "+third, reached)
				_, err := l.Rollback(t.Context(), l.api, shop, given)
				expect(t, sdk.ErrorCode(err), "UNAVAILABLE")
				run := l.seen()
				expect(t, []any{run["state"], outcomeOf(run)["code"], run["recovery"], l.color("a")}, []any{unknown, "recordUnknown", map[string]any{"possible": true}, "blue"})
			})
		})
	}
	t.Run("of the last one, and nobody can read it", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			patiently(t, time.Second)
			l := newLab(t)
			given := input(t, l.planned(options()))
			back := away(l, "update secrets "+third, true)
			_, _ = l.Rollback(t.Context(), l.api, shop, given)
			run := l.seen()
			expect(t, []any{run["state"], outcomeOf(run)["code"], run["recovery"]}, []any{unknown, "recordUnknown", map[string]any{"possible": true}})
			if text := outcomeOf(run)["text"].(string); strings.Contains(text, "could not be stored") {
				t.Error("nobody knows that: ", text)
			}
			back()
			if err := l.Settle(t.Context(), l.api, l.Run(shop)); err != nil {
				t.Fatal(err)
			}
			run = l.seen()
			expect(t, []any{l.status(3), run["state"], recordOf(run)["settled"], run["recovery"]}, []any{"deployed", succeeded, true, map[string]any{"possible": false}})
		})
	})
}

// The way to the server breaks, and the server does what it has a moment later.
func TestAWriteWithoutAnAnswerLandsLater(t *testing.T) {
	for name, after := range map[string]time.Duration{"while it is looked for": 300 * time.Millisecond, "after that": 1500 * time.Millisecond} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				patiently(t, time.Second)
				l := newLab(t)
				given := input(t, l.planned(options()))
				landed := make(chan struct{})
				l.at("patch configmaps a", func() {
					go func() {
						time.Sleep(after)
						l.put(objectsAt+"a", func(o map[string]any) { o["data"].(map[string]any)["color"] = "red" })
						close(landed)
					}()
					panic(http.ErrAbortHandler)
				})
				_, _ = l.Rollback(t.Context(), l.api, shop, given)
				<-landed
				want := map[string]string{"while it is looked for": "changed", "after that": unknown}[name]
				run := l.seen()
				if !strings.HasPrefix(results(run), "ConfigMap/a "+want+",") {
					t.Error(results(run), outcomeOf(run)["text"])
				}
			})
		})
	}
}

func claimHook(policies ...release.HookDeletePolicy) func(*release.Release) {
	return func(r *release.Release) {
		r.Hooks = []*release.Hook{{
			Name: "data", Kind: "PersistentVolumeClaim", Path: "x", Events: []release.HookEvent{release.HookPreRollback}, DeletePolicies: policies,
			Manifest: "apiVersion: v1\nkind: PersistentVolumeClaim\nmetadata: {name: data}\n",
		}}
	}
}

func TestLostDataNeedsItsOwnYes(t *testing.T) {
	claim := func(l lab) {
		l.put(claimsAt+"data", func(o map[string]any) {
			o["apiVersion"], o["kind"] = "v1", "PersistentVolumeClaim"
			metadataOf(o)["name"], metadataOf(o)["namespace"] = "data", "shop"
		})
	}
	for name, make := range map[string]func(t *testing.T) lab{
		"a hook with no policy": func(t *testing.T) lab { l := newLab(t, claimHook()); claim(l); return l },
		"a hook with policies": func(t *testing.T) lab {
			l := newLab(t, claimHook(release.HookBeforeHookCreation, release.HookSucceeded))
			claim(l)
			return l
		},
		"an object": func(t *testing.T) lab {
			l := newLab(t)
			manifest := second + "---\napiVersion: v1\nkind: PersistentVolumeClaim\nmetadata: {name: data}\n"
			l.record(3, common.StatusDeployed, manifest)
			l.install(manifest)
			return l
		},
		"the claims of a set": func(t *testing.T) lab {
			l := newLab(t)
			manifest := second + "---\napiVersion: apps/v1\nkind: StatefulSet\nmetadata: {name: data}\nspec: {persistentVolumeClaimRetentionPolicy: {whenDeleted: Delete}, volumeClaimTemplates: [{metadata: {name: x}}]}\n"
			l.record(3, common.StatusDeployed, manifest)
			l.install(manifest)
			return l
		},
	} {
		t.Run(name, func(t *testing.T) {
			l := make(t)
			plan := l.planned(options())
			expect(t, []any{plan["ready"], stateOf(plan, "deletesData"), plan["execute"]}, []any{false, fail, nil})
			o := options()
			o.Accept = []string{"deletesData", "hookObjects"}
			plan = l.planned(o)
			expect(t, []any{plan["ready"], stateOf(plan, "deletesData")}, []any{true, pass})
			given := input(t, plan)
			if !strings.Contains(fmt.Sprint(given["deletesData"]), "/data") {
				t.Error("the question does not name it: ", printed(given))
			}
			if !strings.Contains(printed(plan["warnings"]), `"deletesData"`) {
				t.Error(printed(plan["warnings"]))
			}
		})
	}
	t.Run("nothing is lost", func(t *testing.T) {
		l := newLab(t, claimHook())
		plan := l.planned(options())
		expect(t, []any{plan["ready"], stateOf(plan, "deletesData"), input(t, plan)["deletesData"]}, []any{true, pass, nil})
	})
}

func objectWrites(all []string) []string {
	return slices.DeleteFunc(slices.Clone(all), func(w string) bool { return strings.Contains(w, " secrets ") })
}

// nth does something at the n-th request of a run, and answers which one that was.
func (l lab) nth(n int, do func(http.ResponseWriter, call)) *atomic.Value {
	var i atomic.Int64
	hit, next := &atomic.Value{}, l.on
	l.on = func(w http.ResponseWriter, r *http.Request, c call) bool {
		if i.Add(1) == int64(n) {
			hit.Store(c.String())
			do(w, c)
		}
		return next != nil && next(w, r, c)
	}
	return hit
}

// A run is stopped at each of its requests, and loses the answer of each. The loops share the processors, each case in a
// bubble of its own: one loop alone waits for one goroutine most of the time.
func TestEveryRequest(t *testing.T) {
	for name, loop := range map[string]func(*testing.T){
		"stop of a rollback": stopRollback, "stop of an upgrade": stopUpgrade, "stop of an install": stopInstall, "stop of an uninstall": stopUninstall,
		"answers of a rollback": loseRollback, "answers of an upgrade": loseUpgrade, "answers of an install": loseInstall, "answers of an uninstall": loseUninstall,
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			loop(t)
		})
	}
}

// numberOf counts the requests of a run up to the first one that is what, dry runs aside.
func numberOf(t *testing.T, what string, begin func(*testing.T) (lab, func())) (n int) {
	t.Helper()
	synctest.Test(t, func(t *testing.T) {
		l, run := begin(t)
		var count, at atomic.Int64
		next := l.on
		l.on = func(w http.ResponseWriter, r *http.Request, c call) bool {
			if i := count.Add(1); c.String() == what && !c.dry {
				at.CompareAndSwap(0, i)
			}
			return next != nil && next(w, r, c)
		}
		run()
		n = int(at.Load())
	})
	if n == 0 {
		t.Fatal("the run has no request ", what)
	}
	return n
}

func stopRollback(t *testing.T) {
	for n, more := 1, true; more; n++ {
		synctest.Test(t, func(t *testing.T) {
			l := newLab(t, hooked(release.HookPreRollback, release.HookPostRollback))
			l.ends("Complete")
			given := input(t, l.planned(options()))
			l.reset()
			var before []string
			took := false
			hit := l.nth(n, func(http.ResponseWriter, call) { took = l.Run(shop).stop(errByPerson); before = l.wrote() })
			_, _ = l.Rollback(t.Context(), l.api, shop, given)
			if hit.Load() == nil {
				if n < 30 {
					t.Error("only", n, "requests")
				}
				more = false
				return
			}
			time.Sleep(20 * time.Millisecond)
			synctest.Wait() // The request that stopped it is over.
			late := objectWrites(l.wrote()[len(before):])
			if took && (len(late) > 1 || len(late) == 1 && late[0] != hit.Load()) {
				t.Errorf("%d %s: written after the stop: %v", n, hit.Load(), late)
			}
			l.agrees(fmt.Sprint(n, " ", hit.Load()))
		})
	}
}

// The gate alone has to hold, whatever the code before it does.
func TestNothingPassesAShutGate(t *testing.T) {
	l := newLab(t)
	line := newActor(t.Context(), l.changing(), shop.Namespace, nil)
	infos, err := build(line.client, configMap("late", "x"), false)
	if err != nil {
		t.Fatal(err)
	}
	line.begin(&identity{}, sentAs(infos[0], shop, digestOf(infos[0], shop)))
	line.close(errByPerson)
	_, err = line.client.Update(nil, infos, updateOptions(false, true)...)
	expect(t, []any{err != nil, l.color("late")}, []any{true, "none"})
	t.Run("nor what no plan names", func(t *testing.T) {
		line := newActor(t.Context(), l.changing(), shop.Namespace, nil)
		infos, err := build(line.client, configMap("late", "x"), false)
		if err != nil {
			t.Fatal(err)
		}
		_, err = line.client.Update(nil, infos, updateOptions(false, true)...)
		expect(t, []any{err != nil, l.color("late")}, []any{true, "none"})
	})
}

func loseRollback(t *testing.T) {
	for _, reached := range []bool{true, false} {
		for n, more := 1, true; more; n++ {
			synctest.Test(t, func(t *testing.T) {
				l := newLab(t, hooked(release.HookPreRollback, release.HookPostRollback))
				l.ends("Complete")
				given := input(t, l.planned(options()))
				var target atomic.Bool
				hit := l.nth(n, func(_ http.ResponseWriter, c call) {
					switch {
					case c.verb == "watch":
					case !reached:
						panic(http.ErrAbortHandler)
					default:
						target.Store(true)
					}
				})
				l.lose = func(c call) bool { return c.String() == hit.Load() && target.CompareAndSwap(true, false) }
				_, _ = l.Rollback(t.Context(), l.api, shop, given)
				if hit.Load() == nil {
					more = false
					return
				}
				l.agrees(fmt.Sprint("reached=", reached, " ", n, " ", hit.Load()))
			})
		}
	}
}

// agrees compares what a run says with the cluster.
func (l lab) agrees(what string) {
	l.t.Helper()
	run := l.seen()
	bad := func(format string, a ...any) {
		l.t.Errorf("%s: %s\n%s\n%s", what, fmt.Sprintf(format, a...), results(run), printed(outcomeOf(run)))
	}
	for name, done := range map[string]string{"a": "red", "old": "back", "new": "none"} {
		for _, part := range strings.Split(results(run), ", ") {
			said, ok := strings.CutPrefix(part, "ConfigMap/"+name+" ")
			if !ok || said == unknown {
				continue
			}
			told := said == "changed" || said == "created" || said == "deleted"
			if told != (l.color(name) == done) {
				bad("%s is told as %s and is %s", name, said, l.color(name))
			}
		}
	}
	third := l.status(3)
	record, _ := run["record"].(map[string]any)
	switch {
	case run["state"] == unknown:
	case record == nil && third != "none", run["state"] == refused && third != "none":
		bad("no record is told, and there is one: %s", third)
	case record != nil && record["settled"] == true && record["status"] != third, record != nil && record["settled"] == false && !pending(third):
		bad("the record is told as %s, and is %s", printed(record), third)
	case (run["state"] == succeeded) != (third == "deployed"):
		bad("%s, and the record is %s", run["state"], third)
	}
	if recovery, _ := run["recovery"].(map[string]any); pending(third) && recovery["possible"] != true {
		bad("pending, and no recovery is offered")
	}
}

func TestOneSlotStaysFreeForAStop(t *testing.T) {
	var labs []lab
	hold := make(chan struct{})
	done := make(chan error, 8)
	for range maxTogether {
		l := newLab(t)
		given := input(t, l.planned(options()))
		at := make(chan struct{})
		l.at("patch configmaps a", func() { close(at); <-hold })
		go func() { _, err := l.Rollback(context.Background(), l.api, shop, given); done <- err }()
		<-at
		labs = append(labs, l)
	}
	one := newLab(t)
	given := input(t, one.planned(options()))
	one.reset()
	_, err := one.Rollback(t.Context(), one.api, shop, given)
	var told *sdk.ResourceOperationError
	if !errors.As(err, &told) || told.Code != "CONFLICT" || told.Fields["/busy"] == "" {
		t.Errorf("%+v", err)
	}
	expect(t, one.wrote(), []string(nil))

	// A stop does not wait, so it keeps no place either.
	answer, err := labs[0].Stop(shop, labs[0].Run(shop).id)
	expect(t, []any{answer, err}, []any{map[string]any{"state": stopping}, nil})
	close(hold)
	stops := 0
	for range maxTogether {
		if <-done != nil {
			stops++
		}
	}
	expect(t, stops, 1)
	if _, err := one.Rollback(t.Context(), one.api, shop, given); err != nil {
		t.Error("the refused plan is not used up: ", err)
	}
}

func TestARecoveryKnowsTheRunsOfEveryConnection(t *testing.T) {
	l := newLab(t)
	other := New() // Another context for the same cluster.
	given := input(t, l.planned(options()))
	l.at("patch configmaps a", func() {
		plan, err := other.PlanRecovery(context.Background(), l.api, shop, "")
		expect(t, []any{err, stateOf(plan, "run"), plan["ready"]}, []any{nil, fail, false})
	})
	if _, err := l.Rollback(t.Context(), l.api, shop, given); err != nil {
		t.Error(err)
	}
}

func TestNoTextOfAServerIsTold(t *testing.T) {
	var out bytes.Buffer
	log.SetOutput(&out)
	defer log.SetOutput(os.Stderr)
	l := newLab(t, func(r *release.Release) {
		r.Hooks = []*release.Hook{job("hook", release.HookPreRollback)}
		r.Hooks[0].DeletePolicies = []release.HookDeletePolicy{release.HookBeforeHookCreation, release.HookFailed}
		r.Hooks[0].OutputLogPolicies = []release.HookOutputLogPolicy{release.HookOutputOnFailed}
	})
	l.ends("Failed")
	next := l.on
	l.on = func(w http.ResponseWriter, r *http.Request, c call) bool {
		if c.String() == "delete jobs hook" && l.get(jobsAt+"hook") != nil || c.String() == "list pods" {
			answer(w, 403, problem(403, "Forbidden", "admission webhook says token=PRIVATE"))
			return true
		}
		return next(w, r, c)
	}
	_, _ = l.run(options())
	if strings.Contains(out.String(), "PRIVATE") {
		t.Error("in the log of the process: ", out.String())
	}
	t.Run("of an error that nobody knows", func(t *testing.T) {
		l := newLab(t)
		given := input(t, l.planned(options()))
		l.on = refuse("patch configmaps a", 418, problem(418, "Teapot", "token=PRIVATE"))
		_, _ = l.Rollback(t.Context(), l.api, shop, given)
		expect(t, l.seen()["state"], failed)            // seen looks for the text,
		expect(t, l.planned(options())["ready"], false) // and so does planned.
	})
}

func TestTheContentOfTheTargetIsCompared(t *testing.T) {
	l := newLab(t)
	given := input(t, l.planned(options()))
	l.plans[0].content[0]++
	l.reset()
	_, err := l.Rollback(t.Context(), l.api, shop, given)
	expect(t, sdk.ErrorCode(err), "CONFLICT")
	expect(t, []any{l.wrote(), outcomeOf(l.seen())["code"]}, []any{[]string(nil), "planDiffers"})
}

func TestARecordThatHoldsNothingWhereSomethingBelongs(t *testing.T) {
	l := newLab(t, func(r *release.Release) { r.Hooks = []*release.Hook{nil} })
	expect(t, stateOf(l.planned(options()), "target"), fail)
	l = newLab(t, hooked(release.HookPreRollback, release.HookPreRollback))
	expect(t, stateOf(l.planned(options()), "hooks"), fail)
}

func TestAnObjectThatVanishesWhileItIsDeleted(t *testing.T) {
	l := newLab(t)
	given := input(t, l.planned(options()))
	l.at("delete configmaps new", func() { l.erase(objectsAt + "new") })
	_, _ = l.Rollback(t.Context(), l.api, shop, given)
	if !strings.Contains(results(l.seen()), "ConfigMap/new gone") {
		t.Error(results(l.seen()))
	}
}
func recordOf(run map[string]any) map[string]any { r, _ := run["record"].(map[string]any); return r }

// A revision of another client can come at any object. Nothing is written after the first sign of it.
func TestAnotherRevisionComesWhileObjectsAreApplied(t *testing.T) {
	for _, onServer := range []bool{false, true} {
		for at, wrote := range map[string][]string{
			"patch configmaps a":   {"red", "none", "extra"}, // This request was on its way.
			"get configmaps b":     {"red", "none", "extra"},
			"get configmaps new":   {"red", "back", "extra"},
			"get configmaps old":   {"red", "none", "extra"},
			"get configmaps other": nil,
		} {
			if wrote == nil {
				continue
			}
			t.Run(fmt.Sprint(at, " server ", onServer), func(t *testing.T) {
				l := newLab(t, func(r *release.Release) {
					if onServer {
						r.ApplyMethod = string(release.ApplyMethodServerSideApply)
					}
				})
				given := input(t, l.planned(options()))
				var made atomic.Bool
				var once sync.Once
				l.on = func(_ http.ResponseWriter, _ *http.Request, c call) bool {
					if c.String() == "create secrets "+keyOf("web", 3) && !c.dry {
						made.Store(true)
					}
					if made.Load() && c.String() == at {
						once.Do(func() { l.record(4, common.StatusDeployed, second) })
					}
					return false
				}
				_, _ = l.Rollback(t.Context(), l.api, shop, given)
				run := l.seen()
				expect(t, []any{run["state"], outcomeOf(run)["code"], l.status(4)}, []any{stopped, "takenOver", "deployed"})
				expect(t, []string{l.color("a"), l.color("old"), l.color("new")}, wrote)
			})
		}
	}
}

func TestTheRecordOfAnotherSettlesNoRun(t *testing.T) {
	deaf := func(t *testing.T, at string) (lab, func()) {
		patiently(t, 500*time.Millisecond)
		l := newLab(t)
		given := input(t, l.planned(options()))
		var gone, over atomic.Bool
		l.on = func(_ http.ResponseWriter, _ *http.Request, c call) bool {
			if c.String() == at && !c.dry {
				gone.Store(true)
			}
			if gone.Load() && !over.Load() && c.resource == "secrets" {
				panic(http.ErrAbortHandler)
			}
			return false
		}
		_, _ = l.Rollback(t.Context(), l.api, shop, given)
		expect(t, l.seen()["state"], unknown)
		return l, func() { over.Store(true) }
	}
	learnt := func(t *testing.T, l lab) map[string]any {
		if err := l.Settle(t.Context(), l.api, l.Run(shop)); err != nil {
			t.Fatal(err)
		}
		return l.seen()
	}
	third := " secrets " + keyOf("web", 3)
	t.Run("ours never came", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l, back := deaf(t, "create"+third)
			back()
			l.record(3, common.StatusDeployed, second) // helm upgrade
			run := learnt(t, l)
			expect(t, []any{run["state"], run["record"], run["recovery"]}, []any{unknown, nil, map[string]any{"possible": false}})
		})
	})
	t.Run("ours was replaced", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l, back := deaf(t, "update"+third)
			back()
			l.erase(secretsAt + keyOf("web", 3))
			l.record(3, common.StatusDeployed, second)
			run := learnt(t, l)
			expect(t, []any{run["state"], run["record"]}, []any{unknown, nil})
		})
	})
	t.Run("ours was marked as failed", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l, back := deaf(t, "update"+third)
			back()
			plan, err := l.PlanRecovery(t.Context(), l.api, shop, "")
			if err != nil {
				t.Fatal(err)
			}
			if _, err := l.Recover(t.Context(), l.api, shop, input(t, plan)); err != nil {
				t.Fatal(err)
			}
			run := learnt(t, l)
			expect(t, []any{run["state"], recordOf(run)["status"], run["recovery"]}, []any{unknown, "failed", map[string]any{"possible": false}})
		})
	})
}

// An object that another release makes in the last moment stays as it is, and is not deleted either.
func TestOnlyWhatWasMadeHereIsDeleted(t *testing.T) {
	for careless, text := range map[bool]string{false: "belongs to release shop/other now", true: "this change went into it"} {
		t.Run(text, func(t *testing.T) {
			l := newLab(t, func(r *release.Release) { r.ApplyMethod = string(release.ApplyMethodServerSideApply) })
			l.careless = careless
			o := options()
			o.OnFailure = RemoveCreated
			given := input(t, l.planned(o))
			l.at("patch configmaps old", func() {
				l.put(objectsAt+"old", func(o map[string]any) {
					ofOther("ConfigMap", "old")(o)
					o["data"] = map[string]any{"precious": "yes"}
				})
			})
			_, _ = l.Rollback(t.Context(), l.api, shop, given)
			run := l.seen()
			data, _ := l.get(objectsAt + "old")["data"].(map[string]any)
			expect(t, []any{run["state"], outcomeOf(run)["code"], data["precious"], data["color"] != nil}, []any{failed, "objectTaken", "yes", careless})
			if said := outcomeOf(run)["text"].(string); !strings.Contains(said, text) || strings.Contains(results(run), "old created") {
				t.Error(said, results(run))
			}
		})
	}
}

func TestAnotherLoginNeedsAnotherPlan(t *testing.T) {
	for name, change := range map[string]func(lab){
		"the connection was opened again": func(l lab) { l.access.Session = "2" },
		"the person is another one":       func(l lab) { l.login = "other" },
	} {
		t.Run(name, func(t *testing.T) {
			l := newLab(t)
			given := input(t, l.planned(options()))
			change(l)
			l.reset()
			_, err := l.Rollback(t.Context(), l.api, shop, given)
			expect(t, sdk.ErrorCode(err), "CONFLICT")
			expect(t, l.wrote(), []string(nil))
			l.record(3, common.StatusPendingRollback, first)
			plan, _ := l.PlanRecovery(t.Context(), l.api, shop, "")
			l.login, l.access.Session = "third", "3"
			_, err = l.Recover(t.Context(), l.api, shop, input(t, plan))
			expect(t, []any{sdk.ErrorCode(err), l.status(3)}, []any{"CONFLICT", "pending-rollback"})
		})
	}
}

func owned(kind, name string, uid any) func(map[string]any) {
	return func(o map[string]any) {
		o["apiVersion"], o["kind"] = "v1", "PersistentVolumeClaim"
		m := metadataOf(o)
		m["name"], m["namespace"] = "data-db-1", "shop"
		m["ownerReferences"] = []any{map[string]any{"apiVersion": map[string]string{"ConfigMap": "v1", "Database": "db.test/v1", "Pod": "v1"}[kind], "kind": kind, "name": name, "uid": uid}}
		o["spec"] = map[string]any{"volumeName": "pv"}
	}
}

func TestDataThatGoesWithAChange(t *testing.T) {
	database := func(size int) string {
		return fmt.Sprintf("---\napiVersion: db.test/v1\nkind: Database\nmetadata: {name: db}\nspec: {size: %d}\n", size)
	}
	set := func(replicas int, policy string) string {
		return fmt.Sprintf("---\napiVersion: apps/v1\nkind: StatefulSet\nmetadata: {name: db}\nspec: {replicas: %d, persistentVolumeClaimRetentionPolicy: {whenScaled: %s}, volumeClaimTemplates: [{metadata: {name: data}}]}\n", replicas, policy)
	}
	uidOf := func(l lab, path string) any { return metadataOf(l.get(path))["uid"] }
	const databases = "/apis/db.test/v1/namespaces/shop/databases/"
	// between makes revision 3 and answers a plan back to revision 4 at most.
	between := func(t *testing.T, was, now string) lab {
		l := newLab(t)
		l.record(3, common.StatusSuperseded, second+was)
		l.record(4, common.StatusDeployed, second+now)
		l.install(second + now)
		return l
	}
	for name, c := range map[string]struct {
		was, now string
		add      func(lab)
		state    string
		names    string
	}{
		"a set that shrinks": {set(1, "Delete"), set(2, "Delete"), func(l lab) { l.put(claimsAt+"data-db-1", owned("Pod", "x", "x")) }, fail, "PersistentVolumeClaim/data-db-1"},
		"one that keeps":     {set(1, "Retain"), set(2, "Retain"), func(l lab) { l.put(claimsAt+"data-db-1", owned("Pod", "x", "x")) }, pass, ""},
		"one that grows":     {set(2, "Delete"), set(1, "Delete"), func(l lab) {}, pass, ""},
		"what a deleted object owns": {"", configMap("owner", "x"), func(l lab) {
			l.put(claimsAt+"data-db-1", owned("ConfigMap", "owner", uidOf(l, objectsAt+"owner")))
		}, fail, "PersistentVolumeClaim/data-db-1"},
		"over another owner": {"", configMap("owner", "x"), func(l lab) {
			owner := owned("ConfigMap", "owner", uidOf(l, objectsAt+"owner"))
			l.put(objectsAt+"middle", func(o map[string]any) {
				owner(o)
				o["kind"], metadataOf(o)["name"] = "ConfigMap", "middle"
			})
			l.put(claimsAt+"data-db-1", owned("ConfigMap", "middle", uidOf(l, objectsAt+"middle")))
		}, fail, "PersistentVolumeClaim/data-db-1"},
		"what somebody else owns":        {"", configMap("owner", "x"), func(l lab) { l.put(claimsAt+"data-db-1", owned("ConfigMap", "a", uidOf(l, objectsAt+"a"))) }, pass, ""},
		"a custom resource that is gone": {"", database(1), func(l lab) {}, unknown, "not known: Database/db"},
		"one that changes and owns a claim": {database(1), database(2), func(l lab) {
			l.put(claimsAt+"data-db-1", owned("Database", "db", uidOf(l, databases+"db")))
		}, unknown, "not known: PersistentVolumeClaim/data-db-1"},
		"one that changes and owns none": {database(1), database(2), func(l lab) {}, pass, ""},
		"claims that nobody may list": {"", configMap("owner", "x"), func(l lab) {
			l.deny = func(verb, resource, _ string) bool { return resource == "persistentvolumeclaims" }
		}, unknown, "not known: the volume claims of shop, which this login may not list"},
	} {
		t.Run(name, func(t *testing.T) {
			l := between(t, c.was, c.now)
			c.add(l)
			o := options()
			o.To = 3
			plan := l.planned(o)
			expect(t, []any{stateOf(plan, "deletesData"), plan["ready"]}, []any{c.state, c.state == pass})
			o.Accept = []string{"deletesData"}
			plan = l.planned(o)
			expect(t, plan["ready"], true)
			var want any
			if c.names != "" {
				want = c.names
			}
			expect(t, input(t, plan)["deletesData"], want)
		})
	}
	t.Run("a claim that came after the plan", func(t *testing.T) {
		l := between(t, "", configMap("owner", "x"))
		o := options()
		o.To = 3
		given := input(t, l.planned(o))
		l.put(claimsAt+"data-db-1", owned("ConfigMap", "owner", uidOf(l, objectsAt+"owner")))
		_, err := l.Rollback(t.Context(), l.api, shop, given)
		expect(t, []any{sdk.ErrorCode(err), l.color("owner")}, []any{"CONFLICT", "x"})
	})
	t.Run("a volume that stays", func(t *testing.T) {
		l := between(t, "", configMap("owner", "x"))
		l.put(claimsAt+"data-db-1", owned("ConfigMap", "owner", uidOf(l, objectsAt+"owner")))
		l.put("/api/v1/persistentvolumes/pv", func(o map[string]any) {
			o["apiVersion"], o["kind"], o["spec"] = "v1", "PersistentVolume", map[string]any{"persistentVolumeReclaimPolicy": "Retain"}
			metadataOf(o)["name"] = "pv"
		})
		o := options()
		o.To = 3
		if text := printed(l.planned(o)["warnings"]); !strings.Contains(text, "1 volume stays") {
			t.Error(text)
		}
	})
}

func TestAnAnswerHasAnEnd(t *testing.T) {
	ran := func(n int) func(*release.Release) {
		return func(r *release.Release) {
			for i := range n {
				h := job(fmt.Sprint("h", i), release.HookPreRollback)
				h.LastRun = release.HookExecution{Phase: "Succeeded", StartedAt: time.Now().Add(time.Hour)}
				r.Hooks = append(r.Hooks, h)
			}
		}
	}
	l := newLab(t)
	for i := 3; i < 23; i++ {
		l.record(i, common.StatusSuperseded, second, ran(50))
	}
	plan := l.planned(options())
	expect(t, []any{len(plan["notUndone"].([]any)), plan["notUndoneMore"]}, []any{maxNotUndone, int64(900)})
	for name, change := range map[string]func(lab){
		"hooks": func(l lab) { l.record(1, common.StatusSuperseded, first, ran(maxHooks+1)) },
	} {
		t.Run(name, func(t *testing.T) {
			l := newLab(t)
			l.erase(secretsAt + keyOf("web", 1))
			change(l)
			_, err := l.Plan(t.Context(), l.api, shop, options())
			expect(t, sdk.ErrorCode(err), "RESOURCE_LIMIT")
		})
	}
}

func TestNoRecordIsSentAfterAStop(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		patiently(t, time.Second)
		l := newLab(t)
		given := input(t, l.planned(options()))
		var n atomic.Int64
		l.on = func(w http.ResponseWriter, _ *http.Request, c call) bool {
			if c.String() == "create secrets "+keyOf("web", 3) && !c.dry && n.Add(1) == 1 {
				l.halt()
				answer(w, 503, problem(503, "ServiceUnavailable", "x"))
				return true
			}
			return false
		}
		_, _ = l.Rollback(t.Context(), l.api, shop, given)
		expect(t, []any{n.Load(), l.status(3), l.seen()["state"]}, []any{int64(1), "none", unknown})
	})
}

func TestTwoDeployedRevisionsAreTold(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		patiently(t, 300*time.Millisecond)
		l := newLab(t)
		given := input(t, l.planned(options()))
		l.on = refuse("update secrets "+keyOf("web", 2), 403, problem(403, "Forbidden", "no"))
		_, _ = l.Rollback(t.Context(), l.api, shop, given)
		record, _ := l.seen()["record"].(map[string]any)
		expect(t, record["previous"], any(map[string]any{"revision": int64(2), "status": "deployed"}))
	})
}

// A panic in one run must not end the plugin and every other run with it.
func TestAPanicEndsOneRun(t *testing.T) {
	l := newLab(t)
	given := input(t, l.planned(options()))
	l.plans[0].objects[0].declared = nil
	_, _ = l.Rollback(t.Context(), l.api, shop, given)
	run := l.seen()
	expect(t, []any{run["state"], outcomeOf(run)["code"], together.Load()}, []any{failed, "internal", int32(0)})
	expect(t, run["stop"], map[string]any{"possible": false, "requested": "", "reason": ""}) // Nobody asked for one.
}

func TestThePlanTellsItsLimits(t *testing.T) {
	ids := func(l lab) (out []string) {
		for _, it := range l.planned(options())["limits"].([]any) {
			out = append(out, it.(map[string]any)["id"].(string))
		}
		return out
	}
	expect(t, ids(newLab(t)), []string{"others", "release", "closing"})
	expect(t, ids(newLab(t, hooked(release.HookPreRollback), func(r *release.Release) { r.ApplyMethod = string(release.ApplyMethodServerSideApply) })), []string{"others", "release", "hooks", "closing"})
}

// Closing waits for what holds the connection. A cluster that never answers must not hold it for minutes.
func TestClosingADeafClusterIsQuick(t *testing.T) {
	// deaf has nothing be answered from a request on, and closes the connection then.
	deaf := func(l lab, from string) {
		var gone atomic.Bool
		l.on = func(_ http.ResponseWriter, r *http.Request, c call) bool {
			if c.String() == from && gone.CompareAndSwap(false, true) {
				go func() { time.Sleep(50 * time.Millisecond); l.close() }()
			}
			if gone.Load() {
				<-r.Context().Done()
				panic(http.ErrAbortHandler)
			}
			return false
		}
	}
	quick := func(t *testing.T, done <-chan struct{}) {
		t.Helper()
		began := time.Now()
		select {
		case <-done:
			t.Log(time.Since(began))
		case <-time.After(closeFor + 2*time.Second):
			t.Fatal("the connection is still held after ", time.Since(began))
		}
	}
	for name, c := range map[string]struct{ at, state, code, third string }{
		"during the check":      {"get configmaps new", stopped, "connectionClosed", "none"},
		"during a write":        {"patch configmaps a", stopped, "connectionClosed", "pending-rollback"},
		"during the new record": {"create secrets " + keyOf("web", 3), unknown, "recordUnknown", "none"},
		"during the last one":   {"update secrets " + keyOf("web", 3), unknown, "recordUnknown", "pending-rollback"},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				l := newLab(t)
				given := input(t, l.planned(options()))
				deaf(l, c.at)
				p, err := l.approve(shop, given, rollbacks)
				if err != nil {
					t.Fatal(err)
				}
				quick(t, l.start(t.Context(), l.api, p).done)
				run := l.seen()
				expect(t, []any{run["state"], outcomeOf(run)["code"], l.status(3)}, []any{c.state, c.code, c.third})
				expect(t, run["recovery"], map[string]any{"possible": c.at != "get configmaps new"})
			})
		})
	}
	for name, do := range map[string]func(lab) error{
		"during a plan": func(l lab) error {
			deaf(l, "get configmaps a")
			_, err := l.Plan(context.Background(), l.api, shop, options())
			return err
		},
		"during a recovery": func(l lab) error {
			l.record(3, common.StatusPendingRollback, first)
			plan, _ := l.PlanRecovery(context.Background(), l.api, shop, "")
			deaf(l, "update secrets "+keyOf("web", 3))
			_, err := l.Recover(context.Background(), l.api, shop, input(t, plan))
			return err
		},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				l := newLab(t)
				done := make(chan struct{})
				go func() {
					defer close(done)
					if do(l) == nil {
						t.Error("it passed")
					}
				}()
				quick(t, done)
			})
		})
	}
	t.Run("one that is only slow has its result stored", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := newLab(t)
			given := input(t, l.planned(options()))
			var began atomic.Bool
			l.on = func(_ http.ResponseWriter, _ *http.Request, c call) bool {
				if c.String() == "patch configmaps a" && !c.dry && began.CompareAndSwap(false, true) {
					l.close()
				}
				if began.Load() {
					time.Sleep(300 * time.Millisecond)
				}
				return false
			}
			_, _ = l.Rollback(t.Context(), l.api, shop, given)
			expect(t, []any{l.status(3), recordOf(l.seen())["settled"], l.color("a")}, []any{"failed", true, "red"})
		})
	})
}
