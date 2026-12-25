package operate

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	charts "helm.sh/helm/v4/pkg/chart/common"
	chart "helm.sh/helm/v4/pkg/chart/v2"
	"helm.sh/helm/v4/pkg/release/common"
	release "helm.sh/helm/v4/pkg/release/v1"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/confined"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/releases"
)

func limitedTo(t *testing.T, limits confined.Limits) {
	inProcesses(t)
	former := chartLimits
	chartLimits = limits
	t.Cleanup(func() { chartLimits = former })
}

// hardSchema takes twice the time for each definition more.
func hardSchema(depth int) string {
	var out strings.Builder
	out.WriteString(`{"$ref":"#/$defs/a0","$defs":{`)
	for i := range depth {
		fmt.Fprintf(&out, `"a%d":{"allOf":[{"$ref":"#/$defs/a%d"},{"$ref":"#/$defs/a%d"}]},`, i, i+1, i+1)
	}
	fmt.Fprintf(&out, `"a%d":{"type":"object"}}}`, depth)
	return out.String()
}

func TestAChartWithoutAnEndIsOneBlockedCheck(t *testing.T) {
	hook := func(body string) map[string]string {
		return map[string]string{"web/templates/x.yaml": body}
	}
	// The race detector takes several times the memory, and a slow machine several times the time. So a limit is near only
	// in the cases that are about it.
	roomy := confined.Limits{Memory: 2 << 30, Time: 2 * time.Minute, Output: chartLimits.Output}
	for name, c := range map[string]struct {
		limits confined.Limits
		files  map[string]string
		says   string
	}{
		"schema":     {confined.Limits{Memory: 2 << 30, Time: 2 * time.Second, Output: 8 << 20}, map[string]string{"web/values.schema.json": hardSchema(60)}, "Checking the values takes more than 2 seconds."},
		"time":       {confined.Limits{Memory: 2 << 30, Time: 2 * time.Second, Output: 8 << 20}, hook("{{ range $i := until 40000 }}{{ range until 40000 }}{{ end }}{{ end }}"), "Rendering the templates takes more than 2 seconds."},
		"memory":     {confined.Limits{Memory: 200 << 20, Time: 2 * time.Minute, Output: 8 << 20}, hook("{{ range until 2000000000 }}x{{ end }}"), "Rendering the templates takes more than 200 MiB of memory."},
		"doubling":   {confined.Limits{Memory: 200 << 20, Time: 2 * time.Minute, Output: 8 << 20}, hook(`{{ $x := "canary" }}{{ range until 60 }}{{ $x = printf "%s%s" $x $x }}{{ end }}`), "Rendering the templates takes more than 200 MiB of memory."},
		"output":     {confined.Limits{Memory: 2 << 30, Time: 2 * time.Minute, Output: 1 << 20}, hook("a: {{ repeat 2000000 \"x\" }}"), "The chart gives more than 1 MiB."},
		"rendered":   {roomy, map[string]string{"web/templates/x.yaml": "a: {{ repeat 20000000 \"x\" }}"}, "The templates give more than 16 MiB."},
		"lookups":    {roomy, hook(`{{ range until 600 }}{{ $x := lookup "v1" "ConfigMap" "shop" (printf "n%d" .) }}{{ end }}`), "The templates look up more than 500 things in the cluster."},
		"an entry":   {roomy, map[string]string{"web/values.yaml": "color: a\npassword: b\nmany: [" + strings.Repeat("0,", maxEntries) + "0]\n"}, "The values have more than 200000 entries."},
		"one object": {roomy, hook("a: &a " + strings.Repeat("x", 50_000) + "\nb: [" + strings.Repeat("*a,", 400) + "]\n"), "The templates gave objects that are too large to read."},
	} {
		t.Run(name, func(t *testing.T) {
			l := newUpgradeLab(t, c.files)
			if limitedTo(t, c.limits); c.limits == roomy {
				runConfined = withoutProcess // The program ends it.
			}
			start := time.Now()
			plan := l.plans(upgradeOptions(), ofRepository(""))
			t.Log(time.Since(start).Round(time.Millisecond))
			id := "limits"
			if name == "rendered" {
				id = "render"
			}
			expect(t, []any{plan["ready"], plan["execute"], stateOf(plan, id)}, []any{false, nil, fail})
			if text := textOf(plan, id); !strings.HasPrefix(text, c.says) {
				t.Error(text)
			}
			// What was known before the limit is still told.
			expect(t, []any{stateOf(plan, "chart"), plan["chart"].(map[string]any)["version"]}, []any{pass, "2.0.0"})
		})
	}
	// None of that is left for the next chart.
	limitedTo(t, roomy)
	expect(t, newUpgradeLab(t, nil).plans(upgradeOptions(), ofRepository(""))["ready"], true)
}

func TestAClosedConnectionEndsThePlanOfAnEndlessChart(t *testing.T) {
	inProcesses(t)
	l := newUpgradeLab(t, map[string]string{"web/values.schema.json": hardSchema(60)})
	done := make(chan error, 1)
	go func() {
		_, err := l.PlanUpgrade(l.closed, l.api, shop, upgradeOptions(), ofRepository(""))
		done <- err
	}()
	time.Sleep(500 * time.Millisecond)
	l.close()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Error(err)
		}
	case <-time.After(2 * time.Second):
		t.Error("the plan still holds the connection")
	}
}

// A rollback renders nothing, so it works where no process can be started.
func TestARollbackNeedsNoProcess(t *testing.T) {
	l := newUpgradeLab(t, nil)
	limitedTo(t, confined.Limits{})
	if _, err := l.PlanUpgrade(t.Context(), l.api, shop, upgradeOptions(), ofRepository("")); sdk.ErrorCode(err) != "UNAVAILABLE" {
		t.Errorf("an upgrade without a process: %v", err)
	}
	o := Options{To: 1, Wait: WaitHooks, OnFailure: Leave, Timeout: 5 * time.Second}
	plan, err := l.Plan(t.Context(), l.api, shop, o)
	if err != nil {
		t.Fatal(err)
	}
	expect(t, plan["ready"], true)
	_, _ = l.Rollback(t.Context(), l.api, shop, input(t, plan))
	<-l.Run(shop).done
	expect(t, l.seen()["state"], succeeded)
}

func TestWhatATemplateLooksUp(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const template = `{{ $one := lookup "v1" "ConfigMap" "shop" "b" }}{{ $all := lookup "v1" "ConfigMap" "shop" "" }}{{ $none := lookup "v1" "ConfigMap" "shop" "none" }}{{ $odd := lookup "v1" "ConfigMap" "shop" "../../secrets" }}
apiVersion: v1
kind: ConfigMap
metadata: {name: looked}
data: {one: {{ $one.metadata.name | quote }}, kind: {{ (index $all.items 0).kind | quote }}, none: {{ empty $none | quote }}, odd: {{ empty $odd | quote }}}
`
		l := newUpgradeLab(t, map[string]string{"web/templates/looks.yaml": template})
		l.plans(upgradeOptions(), ofRepository(""))
		if text := l.Operations.plans[0].next.release.Manifest; !strings.Contains(text, `data: {one: "b", kind: "ConfigMap", none: "true", odd: "true"}`) {
			t.Error(text)
		}

		l = newUpgradeLab(t, map[string]string{"web/templates/looks.yaml": template})
		l.deny = func(verb, resource, name string) bool { return resource == "configmaps" && verb == "list" }
		plan := l.plans(upgradeOptions(), ofRepository(""))
		expect(t, []any{plan["ready"], textOf(plan, "render")}, []any{false, "A template looked something up in the cluster. This login may not list configmaps."})

		l = newUpgradeLab(t, map[string]string{"web/templates/looks.yaml": template})
		l.on = func(w http.ResponseWriter, _ *http.Request, it call) bool {
			if it.resource == "configmaps" && it.verb == "list" {
				panic(http.ErrAbortHandler)
			}
			return false
		}
		if _, err := l.PlanUpgrade(t.Context(), l.api, shop, upgradeOptions(), ofRepository("")); err == nil {
			t.Error("a lost cluster is told as a fault of the chart")
		}

		l = newUpgradeLab(t, map[string]string{"web/templates/looks.yaml": `{{ lookup "canary.test/v1" "Thing" "shop" "x" }}`})
		expect(t, textOf(l.plans(upgradeOptions(), ofRepository("")), "render"), "A template looked something up in the cluster. The cluster does not serve that kind.")
	})
}

// A subchart that no file of the chart names shows in what it rendered, also when that is only a hook.
func TestAHookOfASubchartIsNotForgotten(t *testing.T) {
	l := newUpgradeLab(t, nil)
	l.record(3, common.StatusDeployed, second, func(r *release.Release) {
		r.Hooks = []*release.Hook{job("hook", release.HookPreUpgrade)}
		r.Hooks[0].Path = "web/charts/migrate/templates/job.yaml"
		r.Chart = &chart.Chart{Metadata: &chart.Metadata{APIVersion: "v2", Name: "web", Version: "1.0.0"}, Templates: []*charts.File{{Name: "templates/all.yaml", Data: []byte(second)}}}
	})
	plan := l.plans(upgradeOptions(), Upgrade{Source: Source{Kind: FromRelease}, Values: "x: 1"})
	expect(t, []any{plan["ready"], stateOf(plan, "chart")}, []any{false, fail})
	if text := textOf(plan, "chart"); !strings.HasPrefix(text, "This chart has subcharts, and Helm does not store them") {
		t.Error(text)
	}
}

func TestThePlansThatAreKeptHaveABound(t *testing.T) {
	o := New()
	for range 5 {
		o.remember(&plan{size: maxHeld / 3, expires: time.Now().Add(time.Minute)})
	}
	expect(t, len(o.plans), 3)
	o.remember(&plan{size: 2 * maxHeld, expires: time.Now().Add(time.Minute)})
	expect(t, len(o.plans), 1)
}

// What happens to a rollback after a failure when the result of the upgrade is not what this run stored.
func TestNothingIsRolledBackOverAnotherRecord(t *testing.T) {
	patiently(t, 200*time.Millisecond)
	record := "/api/v1/namespaces/shop/secrets/" + keyOf("web", 3)
	for name, c := range map[string]struct {
		on   func(l *upgradeLab, w http.ResponseWriter, it call) bool
		says string
	}{
		// The record of the failure is made anew by another client, as soon as this run stored its own.
		"another client": {func(l *upgradeLab, _ http.ResponseWriter, it call) bool {
			if held := l.get(record); held != nil && held["metadata"].(map[string]any)["labels"].(map[string]any)["status"] == "failed" && metadataOf(held)["uid"] != "theirs" {
				l.put(record, func(o map[string]any) { metadataOf(o)["uid"] = "theirs" })
			}
			return false
		}, "The release was changed by another client."},
		"not stored": {func(l *upgradeLab, w http.ResponseWriter, it call) bool {
			if it.dry || it.resource != "secrets" || it.name != keyOf("web", 3) || it.verb != "update" && it.verb != "patch" {
				return false
			}
			answer(w, 403, problem(403, "Forbidden", "PRIVATE"))
			return true
		}, "The result of the upgrade could not be stored."},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				l := newUpgradeLab(t, nil)
				o := upgradeOptions()
				o.OnFailure = RollBack
				plan := l.plans(o, ofRepository("extra: true"))
				broken(l)
				breaks := l.on
				l.on = func(w http.ResponseWriter, r *http.Request, it call) bool { return c.on(l, w, it) || breaks(w, r, it) }
				run := l.does(plan)
				expect(t, []any{run["state"], outcomeOf(run)["rolledBack"], run["rollback"], l.status(4), l.color("extra")}, []any{failed, refused, nil, "none", "extra"})
				if text := outcomeOf(run)["rollbackReason"].(string); !strings.Contains(text, c.says) {
					t.Error(text)
				}
			})
		})
	}
}

// The upgrade starts from the deployed revision, which is not the newest one here.
func TestAnotherRecordOfTheDeployedRevisionIsAnotherRelease(t *testing.T) {
	l := newUpgradeLab(t, nil, func(*release.Release) {})
	plan := l.plans(upgradeOptions(), ofRepository(""))
	expect(t, plan["base"].(map[string]any)["revision"], int64(2))
	l.put("/api/v1/namespaces/shop/secrets/"+keyOf("web", 2), func(o map[string]any) { metadataOf(o)["annotations"] = map[string]any{"x": "y"} })
	run := l.does(plan)
	expect(t, []any{run["state"], l.status(4), l.color("a")}, []any{refused, "none", "blue"})
	if text := outcomeOf(run)["text"].(string); !strings.HasPrefix(text, "The record of revision 2 changed.") {
		t.Error(text)
	}
}

func TestTheDataThatARollbackDoesNotBringBackIsNamed(t *testing.T) {
	l := newUpgradeLab(t, map[string]string{"web/templates/claim.yaml": claimOf})
	o := upgradeOptions()
	o.OnFailure, o.DeletesData = RollBack, true
	plan := l.plans(o, ofRepository("extra: true"))
	broken(l)
	run := l.does(plan)
	expect(t, outcomeOf(run)["rolledBack"], succeeded)
	expect(t, outcomeOf(run)["lostData"], []any{"PersistentVolumeClaim/data"})
}

func TestTheTaskTellsNoLogin(t *testing.T) {
	l := newUpgradeLab(t, nil)
	l.access.Config.BearerToken = "canary-token"
	body, err := json.Marshal(task{Source: ofRepository("").Source, Caps: charts.DefaultCapabilities})
	if err != nil || strings.Contains(string(body), "canary") {
		t.Errorf("%s %v", body, err)
	}
}

// The clients of Helm read values as floating point too, and store these digits for the same files.
func TestALargeNumberIsStoredAsTheClientStoresIt(t *testing.T) {
	l := newUpgradeLab(t, map[string]string{"web/values.yaml": "color: red\npassword: b\nmaxBytes: 10485760\nbig: 12345678901234567\nrate: 0.1\n"})
	expect(t, l.does(l.plans(upgradeOptions(), ofRepository("mine: 98765432109876543\nsmall: 10485760\n")))["state"], succeeded)
	data, _, err := l.ledger(inSecrets).raw(context.Background(), keyOf(shop.Name, 3))
	if err != nil {
		t.Fatal(err)
	}
	body, err := releases.Expand(data)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"mine":98765432109876540`, `"small":10485760`, `"big":12345678901234568`, `"maxBytes":10485760`, `"rate":0.1`} {
		if !strings.Contains(string(body), want) {
			t.Errorf("the record lacks %s", want)
		}
	}
}

// The limits that a chart reaches after its templates ended, or while they look something up.
func TestWhatTheProgramHoldsHasABound(t *testing.T) {
	t.Parallel()
	large := strings.Repeat("x", 2<<20)
	for name, c := range map[string]struct{ template, says string }{
		"looked up": {`{{ range until 40 }}{{ $x := lookup "v1" "ConfigMap" "shop" (printf "large%d" .) }}{{ end }}`, "The templates look up more than 32 MiB in the cluster."},
		"marks":     {"{{ range until 12 }}\n---\napiVersion: v1\nkind: ConfigMap\nmetadata: {name: c{{ . }}}\ndata: [{{ repeat 400000 \"0,\" }}0]\n{{ end }}", "The templates gave objects that are too large to read."},
		"hooks":     {"{{ range until 1001 }}\n---\napiVersion: v1\nkind: ConfigMap\nmetadata: {name: h{{ . }}, annotations: {helm.sh/hook: pre-delete}}\n{{ end }}", "The templates gave more than 1000 hooks."},
	} {
		t.Run(name, func(t *testing.T) {
			l := newUpgradeLab(t, map[string]string{"web/templates/x.yaml": c.template})
			l.on = func(w http.ResponseWriter, _ *http.Request, it call) bool {
				if !strings.HasPrefix(it.name, "large") {
					return false
				}
				answer(w, 200, map[string]any{"apiVersion": "v1", "kind": "ConfigMap", "metadata": map[string]any{"name": it.name}, "data": map[string]any{"a": large}})
				return true
			}
			plan := l.plans(upgradeOptions(), ofRepository(""))
			expect(t, []any{plan["ready"], stateOf(plan, "limits"), textOf(plan, "limits")}, []any{false, fail, c.says})
		})
	}
}
