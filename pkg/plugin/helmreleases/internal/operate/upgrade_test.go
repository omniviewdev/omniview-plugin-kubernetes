package operate

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"log"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	charts "helm.sh/helm/v4/pkg/chart/common"
	chart "helm.sh/helm/v4/pkg/chart/v2"
	"helm.sh/helm/v4/pkg/release/common"
	release "helm.sh/helm/v4/pkg/release/v1"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
)

// packed is a package with these files.
func packed(files map[string]string) []byte {
	var out bytes.Buffer
	zip := gzip.NewWriter(&out)
	archive := tar.NewWriter(zip)
	for name, body := range files {
		_ = archive.WriteHeader(&tar.Header{Name: name, Mode: 0o600, Size: int64(len(body)), Typeflag: tar.TypeReg})
		_, _ = archive.Write([]byte(body))
	}
	_ = archive.Close()
	_ = zip.Close()
	return out.Bytes()
}

const nextChart = "apiVersion: v2\nname: web\nversion: 2.0.0\nappVersion: '9'\n"

// next is a package of the next version. Its template has a, and new only with a value.
func next(more map[string]string) map[string]string {
	files := map[string]string{
		"web/Chart.yaml":  nextChart,
		"web/values.yaml": "color: green\npassword: ''\nextra: false\n",
		"web/templates/all.yaml": "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: a}\ndata: {color: {{ .Values.color }}, secret: {{ .Values.password | quote }}}\n---\napiVersion: v1\nkind: ConfigMap\nmetadata: {name: b}\ndata: {color: same}\n" +
			"{{ if .Values.extra }}\n---\napiVersion: v1\nkind: ConfigMap\nmetadata: {name: extra}\ndata: {color: extra}\n{{ end }}",
	}
	for name, body := range more {
		files[name] = body
	}
	return files
}

type upgradeLab struct {
	lab
	fetched int
}

func newUpgradeLab(t *testing.T, more map[string]string, change ...func(*release.Release)) *upgradeLab {
	l := &upgradeLab{lab: newLab(t)}
	for _, f := range change {
		l.record(3, common.StatusFailed, second, f)
	}
	l.serve(next(more))
	l.reset()
	return l
}

func (l *upgradeLab) serve(files map[string]string) {
	data := packed(files)
	sum := sha256.Sum256(data)
	l.charts = func(host.ChartRef) (host.Package, error) {
		l.fetched++
		return host.Package{Data: data, Origin: "lab", Address: "https://charts.test/web-2.0.0.tgz", Digest: "sha256:" + hex.EncodeToString(sum[:]), Signature: unsigned}, nil
	}
}

func upgradeOptions() Options {
	return Options{Wait: WaitHooks, OnFailure: Leave, Timeout: 5 * time.Second, Strategy: ResetThenReuse}
}

func ofRepository(values string) Upgrade {
	return Upgrade{Source: Source{Kind: FromRepository, ChartRef: host.ChartRef{Repository: "lab", Chart: "web", Version: "2.0.0"}}, Values: values}
}

func (l *upgradeLab) plans(o Options, asked Upgrade) map[string]any {
	l.t.Helper()
	plan := func(o Options) (map[string]any, error) { return l.PlanUpgrade(l.t.Context(), l.api, shop, o, asked) }
	answer, err := plan(saysYes(o, plan))
	if err != nil {
		l.t.Fatal(err)
	}
	if _, err := sdk.ValueFromNative(answer); err != nil {
		l.t.Fatal(err)
	}
	l.titled(answer)
	if text := printed(answer); strings.Contains(text, "canary") || strings.Contains(text, "PRIVATE") {
		l.t.Fatalf("the plan tells a value: %s", text)
	}
	return answer
}

// titled says that a page finds a short title for each check and warning, and a summary of one line.
func (l *upgradeLab) titled(plan map[string]any) {
	l.t.Helper()
	for _, list := range []string{"checks", "warnings"} {
		for _, it := range plan[list].([]any) {
			it := it.(map[string]any)
			if title, _ := it["title"].(string); title == "" || len(strings.Fields(title)) > 4 {
				l.t.Errorf("%s %v has the title %q", list, it["id"], title)
			}
		}
	}
	if summary := plan["summary"].(string); len(summary) > 90 {
		l.t.Errorf("a long summary: %s", summary)
	}
}

func (l *upgradeLab) does(plan map[string]any) map[string]any {
	l.t.Helper()
	_, _ = l.Upgrade(l.t.Context(), l.api, shop, input(l.t, plan))
	run := l.Run(shop)
	<-run.done
	return l.seen()
}

func (l lab) stored(revision int) *release.Release {
	l.t.Helper()
	body, _, err := l.ledger(inSecrets).raw(context.Background(), keyOf(shop.Name, revision))
	if err != nil {
		l.t.Fatal(err)
	}
	out, err := opened(body)
	if err != nil {
		l.t.Fatal(err)
	}
	return out
}

func textOf(plan map[string]any, id string) string {
	for _, c := range plan["checks"].([]any) {
		if c := c.(map[string]any); c["id"] == id {
			return c["text"].(string)
		}
	}
	return ""
}

func warned(plan map[string]any) []string {
	var out []string
	for _, w := range plan["warnings"].([]any) {
		out = append(out, w.(map[string]any)["id"].(string))
	}
	return out
}

func TestAnUpgradeDoesWhatItsPlanSays(t *testing.T) {
	l := newUpgradeLab(t, nil)
	plan := l.plans(upgradeOptions(), ofRepository("extra: true\nsecretly: canary-typed\n"))
	expect(t, l.wrote(), []string(nil))
	expect(t, plan["counts"], map[string]any{create: int64(1), change: int64(1), same: int64(1), remove: int64(1), keep: int64(0), notOurs: int64(0), gone: int64(0), unknown: int64(0)})
	run := l.does(plan)
	expect(t, run["state"], succeeded)
	expect(t, outcomeOf(run)["text"], "Upgraded to web 2.0.0 (r3).")
	expect(t, results(run), "ConfigMap/a changed, ConfigMap/b unchanged, ConfigMap/extra created, ConfigMap/new deleted")
	expect(t, []string{l.color("a"), l.color("extra"), l.color("new")}, []string{"green", "extra", "none"})
	expect(t, []string{l.status(1), l.status(2), l.status(3)}, []string{"superseded", "superseded", "deployed"})
	expect(t, l.fetched, 1)
	kept := l.stored(3)
	expect(t, kept.Config, map[string]any{"password": "canary-value", "extra": true, "secretly": "canary-typed"})
	expect(t, []any{kept.Chart.Metadata.Version, len(kept.Chart.Templates), kept.Info.Description, kept.ApplyMethod}, []any{"2.0.0", 1, "Upgrade complete", "csa"})
	if l.Run(shop).plan.next != nil {
		t.Error("the run still holds the values")
	}
	ran := l.Run(shop)
	if _, err := l.Upgrade(t.Context(), l.api, shop, input(t, plan)); sdk.ErrorCode(err) != "CONFLICT" || l.Run(shop) != ran {
		t.Errorf("a plan was used twice: %v", err)
	}
}

func TestWhatIsAppliedIsWhatWasReviewed(t *testing.T) {
	l := newUpgradeLab(t, map[string]string{"web/templates/random.yaml": `{{ $old := lookup "v1" "ConfigMap" "shop" "b" }}
apiVersion: v1
kind: ConfigMap
metadata: {name: random}
data: {color: {{ randAlphaNum 12 | quote }}, at: {{ now | date "2006" | quote }}, old: {{ $old.data.color }}}
`})
	plan := l.plans(upgradeOptions(), ofRepository(""))
	var reviewed string
	for _, p := range l.Operations.plans {
		reviewed = p.next.release.Manifest
	}
	for _, o := range plan["objects"].([]any) {
		o := o.(map[string]any)
		if (o["renders"] == "once") != (o["name"] == "random") {
			t.Errorf("%v renders %v", o["name"], o["renders"])
		}
	}
	if !slices.Contains(warned(plan), "renders") {
		t.Error(warned(plan))
	}
	l.put(objectsAt+"unrelated", func(o map[string]any) { o["data"] = map[string]any{} })
	expect(t, l.does(plan)["state"], succeeded)
	expect(t, l.stored(3).Manifest, reviewed)
	if color := l.color("random"); len(color) != 12 || !strings.Contains(reviewed, color) {
		t.Errorf("applied %q, reviewed %s", color, reviewed)
	}
}

// A chart can render something else each time, with a password or a name that it draws. Two plans of the same change are
// the same change then. What somebody did in between is not.
func TestARenderThatIsRandomByItselfIsNoChange(t *testing.T) {
	files := map[string]string{
		"web/templates/password.yaml": "apiVersion: v1\nkind: Secret\nmetadata: {name: drawn}\nstringData: {password: {{ randAlphaNum 12 | quote }}}\n",
		"web/templates/named.yaml":    "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: \"drawn-{{ randAlphaNum 6 | lower }}\"}\ndata: {color: red}\n",
		"web/templates/test.yaml":     "apiVersion: v1\nkind: Pod\nmetadata: {name: \"test-{{ randAlphaNum 6 | lower }}\", annotations: {helm.sh/hook: test}}\nspec: {containers: [{name: x, image: x}]}\n",
		"web/templates/pre.yaml":      "apiVersion: batch/v1\nkind: Job\nmetadata: {name: \"pre-{{ randAlphaNum 6 | lower }}\", annotations: {helm.sh/hook: pre-upgrade}}\nspec: {template: {spec: {containers: [{name: x, image: x}]}}}\n",
		"web/templates/clock.yaml":    "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: clock}\ndata: {day: {{ now | date \"2006-01-02\" | quote }}}\n",
		"web/templates/found.yaml":    "{{ $b := lookup \"v1\" \"ConfigMap\" \"shop\" \"b\" }}\napiVersion: v1\nkind: Secret\nmetadata: {name: found}\nstringData: {color: {{ $b.data.color | quote }}}\n",
	}
	synctest.Test(t, func(t *testing.T) {
		l := newUpgradeLab(t, files)
		first := l.plans(upgradeOptions(), ofRepository(""))
		time.Sleep(30 * time.Hour)
		second := l.plans(upgradeOptions(), ofRepository(""))
		if first["digest"] == second["digest"] {
			t.Error("the two renders are the same, so this shows nothing")
		}
		if first["basis"] == nil {
			t.Fatal("the plan has no basis")
		}
		expect(t, second["basis"], first["basis"])
		for _, o := range second["objects"].([]any) {
			o := o.(map[string]any)
			drawn := o["name"] == "clock" || strings.HasPrefix(o["name"].(string), "drawn")
			if (o["renders"] == "once") != drawn {
				t.Errorf("%v renders %v", o["name"], o["renders"])
			}
		}
		if hook := second["hooks"].([]any)[0].(map[string]any); hook["renders"] != "once" {
			t.Error(hook)
		}
		for name, change := range map[string]func() map[string]any{
			"another value": func() map[string]any { return l.plans(upgradeOptions(), ofRepository("password: canary-other")) },
			"a live object": func() map[string]any {
				l.put(objectsAt+"a", func(o map[string]any) { o["data"] = map[string]any{"color": "theirs"} })
				return l.plans(upgradeOptions(), ofRepository(""))
			},
		} {
			if change()["basis"] == first["basis"] {
				t.Error(name, "is no change")
			}
		}
		before := l.plans(upgradeOptions(), ofRepository(""))
		l.put(objectsAt+"b", func(o map[string]any) { o["data"] = map[string]any{"color": "canary-found"} })
		if l.plans(upgradeOptions(), ofRepository(""))["basis"] == before["basis"] {
			t.Error("what a template found in the cluster is no change")
		}
	})
}

func TestStrategiesOfValues(t *testing.T) {
	l := newUpgradeLab(t, nil)
	for strategy, want := range map[string]struct {
		config map[string]any
		color  string
	}{
		ResetThenReuse: {map[string]any{"password": "canary-value"}, "green"},
		Reset:          {map[string]any{}, "green"},
	} {
		o := upgradeOptions()
		o.Strategy = strategy
		plan := l.plans(o, ofRepository(""))
		p := l.Operations.plans[len(l.Operations.plans)-1]
		expect(t, p.next.release.Config, want.config)
		if !strings.Contains(p.next.release.Manifest, "color: "+want.color) {
			t.Errorf("%s: %s", strategy, p.next.release.Manifest)
		}
		expect(t, slices.Contains(warned(plan), "valuesDropped"), strategy == Reset)
	}
	// The defaults of the former chart replace the new ones, so the color is not there.
	o := upgradeOptions()
	o.Strategy = Reuse
	expect(t, stateOf(l.plans(o, ofRepository("color: canary-x")), "render"), pass)
	// null takes a value of the release away, and the default is back.
	l.plans(upgradeOptions(), ofRepository("password: null"))
	expect(t, l.Operations.plans[len(l.Operations.plans)-1].next.release.Config, map[string]any{})
}

// An empty value is null. What comes in its place hangs on what the release had, and on what is done with that.
func TestAnEmptyValueIsSaidWithWhatComesInItsPlace(t *testing.T) {
	const known, blank, unnamed = "password: changeme\n", "password: ''\n", ""
	for _, c := range []struct{ defaults, strategy, values, want string }{
		{known, ResetThenReuse, "password:", "password chart"}, // The release has one.
		{known, ResetThenReuse, "color:", "color nothing"},     // The release has none, so the default goes.
		{known, Reset, "password:", "password nothing"},
		{known, Reuse, "password:", "password former"},
		{blank, ResetThenReuse, "password:", "password nothing"},
		{blank, Reset, "password:", "password nothing"},
		{blank, Reuse, "password:", "password former"},
		{unnamed, ResetThenReuse, "password:", "password nothing"},
		{unnamed, Reuse, "password:", "password former"},
		{known, ResetThenReuse, "blank:", ""},
		{known, ResetThenReuse, "password: ''", ""},
	} {
		l := newUpgradeLab(t, map[string]string{"web/values.yaml": "color: green\nblank: ''\n" + c.defaults, "web/templates/config.yaml": configMap("web", "{{ .Values.color }}")})
		o := upgradeOptions()
		o.Strategy = c.strategy
		plan := l.plans(o, ofRepository(c.values))
		var got string
		for _, it := range plan["values"].(map[string]any)["issues"].([]any) {
			if issue := it.(map[string]any); issue["id"] == "empty" {
				got += issue["path"].(string) + " " + issue["becomes"].(string)
			}
		}
		expect(t, []any{c, got, slices.Contains(warned(plan), "valuesEmpty")}, []any{c, c.want, c.want != ""})
		if strings.Contains(printed(plan), "changeme") {
			t.Error("the plan tells a default")
		}
	}
}

func TestValuesAreNamedAndNeverTold(t *testing.T) {
	inProcesses(t) // What Helm prints goes with the process.
	l := newUpgradeLab(t, map[string]string{
		"web/values.yaml": "color: green\npassword: ''\nextra: false\nservice: {port: 80}\ngroup: {}\n",
	})
	var logged bytes.Buffer
	former := log.Writer()
	log.SetOutput(&logged)
	defer log.SetOutput(former)
	plan := l.plans(upgradeOptions(), ofRepository("service: canary-text\nstrange: canary-odd\ngroup: {canary-name: 1}\npassword: {deep: canary-deep}\n"))
	values := plan["values"].(map[string]any)
	issues := printed(values["issues"])
	for _, want := range []string{
		`{"id":"type","is":"string","path":"service","wants":"map"}`, `{"id":"type","is":"map","path":"password","wants":"string"}`, `{"id":"unknown","path":"strange"}`,
	} {
		if !strings.Contains(issues, want) {
			t.Errorf("%s is not in %s", want, issues)
		}
	}
	if strings.Contains(issues, "group") {
		t.Errorf("a map that is open: %s", issues)
	}
	if text := logged.String(); strings.Contains(text, "canary") {
		t.Errorf("the log has %s", text)
	}
	expect(t, len(values["choices"].([]any)), 3)
}

func TestAPlanThatCannotBeMade(t *testing.T) {
	for name, c := range map[string]struct {
		files map[string]string
		text  string
		check string
		says  string
	}{
		"indent":       {text: " color: red\n# more\n\nsize: canary\nlast: 1\n", check: "values", says: "Helm reads nothing from line 4 on. Those values would be lost."},
		"ended":        {text: "color: red\n...\n# more\nsize: canary\n", check: "values", says: "Helm reads nothing from line 4 on."},
		"flow":         {text: "{color: red}\n\nsize: canary\n", check: "values", says: "Helm reads nothing from line 3 on."},
		"indent once":  {text: "\n  color: red\n size: canary\n", check: "values", says: "Helm reads nothing from line 3 on"},
		"yaml":         {text: "a: b\nc: canary: x\n", check: "values", says: "The values are no valid YAML: look at line 2."},
		"schema":       {files: map[string]string{"web/values.schema.json": `{"properties":{"color":{"type":"integer"}},"required":["needed"]}`}, text: "color: canary", check: "values", says: "The schema of the chart refuses the values."},
		"template":     {files: map[string]string{"web/templates/x.yaml": "\n{{ fail .Values.password }}"}, check: "render", says: "The chart refuses these values at web/templates/x.yaml:2:3."},
		"syntax":       {files: map[string]string{"web/templates/x.yaml": "{{ if }}"}, check: "render", says: "A template failed at web/templates/x.yaml:1."},
		"result":       {files: map[string]string{"web/templates/x.yaml": "a: b: {{ .Values.password }}"}, check: "render", says: "A template does not give valid YAML at web/templates/x.yaml."},
		"version":      {files: map[string]string{"web/Chart.yaml": nextChart + "kubeVersion: '>=9.0.0'\n"}, check: "kubeVersion", says: "The chart asks for Kubernetes >=9.0.0, and this cluster has v1.34.0."},
		"library":      {files: map[string]string{"web/Chart.yaml": nextChart + "type: library\n"}, check: "chart", says: "The chart is a library"},
		"dependencies": {files: map[string]string{"web/Chart.yaml": nextChart + "dependencies: [{name: redis, version: 1.x.x, repository: 'https://u:canary@x.test'}]\n"}, check: "dependencies", says: "The package lacks redis"},
		"another":      {files: map[string]string{"web/Chart.yaml": "apiVersion: v2\nname: web\nversion: 3.0.0\n"}, check: "chart", says: "The package says that it is web 3.0.0"},
		"outside":      {files: map[string]string{"web/../../evil": "x"}, check: "chart", says: "The package has files that would lie outside of it."},
		"no chart":     {files: map[string]string{"web/Chart.yaml": "x"}, check: "chart", says: "The package is damaged"},
		"kind":         {files: map[string]string{"web/templates/x.yaml": "apiVersion: x.test/v1\nkind: Thing\nmetadata: {name: x}\n"}, check: "served", says: "The cluster does not serve x.test/v1 Thing."},
	} {
		t.Run(name, func(t *testing.T) {
			l := newUpgradeLab(t, c.files)
			plan := l.plans(upgradeOptions(), ofRepository(c.text))
			expect(t, []any{plan["ready"], plan["execute"], stateOf(plan, c.check)}, []any{false, nil, fail})
			if got := textOf(plan, c.check); !strings.HasPrefix(got, c.says) {
				t.Errorf("%s: %s", c.check, got)
			}
			expect(t, len(plan["values"].(map[string]any)["choices"].([]any)), 3)
			expect(t, l.wrote(), []string(nil))
			expect(t, len(l.Operations.plans), 0)
		})
	}
}

// Helm takes the values of all documents that begin with `---`.
func TestValuesOfMoreThanOneDocumentAreTaken(t *testing.T) {
	for _, text := range []string{"---\ncolor: red\n", "color: red\n---\n", "color: red\n...\n# the end\n", "color: red\n---\nsize: 1\n", "color: red\n...\n---\nsize: 1\n"} {
		l := newUpgradeLab(t, nil)
		plan := l.plans(upgradeOptions(), ofRepository(text))
		expect(t, []any{text, plan["ready"], stateOf(plan, "values")}, []any{text, true, pass})
	}
}

func TestAPackageThatIsNotTheOneOfItsSource(t *testing.T) {
	l := newUpgradeLab(t, nil)
	give := l.charts
	l.charts = func(ref host.ChartRef) (host.Package, error) {
		out, err := give(ref)
		out.Digest = "sha256:" + strings.Repeat("0", 64)
		return out, err
	}
	expect(t, stateOf(l.plans(upgradeOptions(), ofRepository("")), "digest"), fail)
	l.charts = give
	asked := ofRepository("")
	asked.Source.Digest = "sha256:" + strings.Repeat("0", 64)
	expect(t, stateOf(l.plans(upgradeOptions(), asked), "digest"), fail)
	asked.Source.Digest = ""
	l.charts = func(ref host.ChartRef) (host.Package, error) { out, err := give(ref); out.Digest = ""; return out, err }
	plan := l.plans(upgradeOptions(), asked)
	expect(t, []any{stateOf(plan, "digest"), stateOf(plan, "signature"), plan["ready"]}, []any{unknown, unknown, true})
}

func TestHostilePackages(t *testing.T) {
	t.Parallel()
	inside := packed(map[string]string{"deep/Chart.yaml": "apiVersion: v2\nname: deep\nversion: 1.0.0\n"})
	for range 40 {
		inside = packed(map[string]string{"deep/Chart.yaml": "apiVersion: v2\nname: deep\nversion: 1.0.0\n", "deep/charts/deep.tgz": string(inside)})
	}
	// 200 MiB of zeros. One MiB is packed once, and gzip reads what follows the end of a member as well.
	member := func(body []byte) []byte {
		var out bytes.Buffer
		zip := gzip.NewWriter(&out)
		_, _ = zip.Write(body)
		_ = zip.Close()
		return out.Bytes()
	}
	var head bytes.Buffer
	_ = tar.NewWriter(&head).WriteHeader(&tar.Header{Name: "web/big", Mode: 0o600, Size: 200 << 20, Typeflag: tar.TypeReg})
	bomb := append(member(head.Bytes()), bytes.Repeat(member(make([]byte, 1<<20)), 201)...)
	many := make(map[string]string)
	for i := range maxPackageFiles + 1 {
		many["web/f"+hex.EncodeToString([]byte{byte(i >> 16), byte(i >> 8), byte(i)})] = ""
	}
	for name, data := range map[string][]byte{"deep": inside, "bomb": bomb, "many": packed(many)} {
		if _, problem := load(data); !strings.HasPrefix(problem, "The package is larger than Omniview unpacks") {
			t.Errorf("%s: %q", name, problem)
		}
	}
}

// The one that is deployed is what Helm goes on from, also when a newer one failed.
func TestAnUpgradeAfterAFailedOne(t *testing.T) {
	l := &upgradeLab{lab: newLab(t)}
	l.record(3, common.StatusFailed, second+configMap("left", "half"))
	l.install(second + configMap("left", "half"))
	l.serve(next(nil))
	l.reset()
	plan := l.plans(upgradeOptions(), ofRepository(""))
	expect(t, plan["base"].(map[string]any)["revision"], int64(2))
	if !slices.Contains(warned(plan), "leftBehind") {
		t.Error(warned(plan))
	}
	run := l.does(plan)
	expect(t, []any{run["state"], run["result"], run["base"]}, []any{succeeded, int64(4), int64(2)})
	expect(t, []string{l.status(2), l.status(3), l.status(4), l.color("left")}, []string{"superseded", "failed", "deployed", "half"})
}

func TestAChangeOfValuesWithTheStoredChart(t *testing.T) {
	stored := func(r *release.Release) {
		r.Chart.Templates = []*charts.File{{Name: "templates/a.yaml", Data: []byte("apiVersion: v1\nkind: ConfigMap\nmetadata: {name: a}\ndata: {color: {{ .Values.color }}}\n")}}
		r.Chart.Values = map[string]any{"color": "stored"}
	}
	l := &upgradeLab{lab: lab{newAPI(t), New()}}
	l.record(1, common.StatusDeployed, configMap("a", "stored"), stored)
	l.install(configMap("a", "stored"))
	plan := l.plans(upgradeOptions(), Upgrade{Source: Source{Kind: FromRelease}, Values: "color: typed"})
	run := l.does(plan)
	expect(t, []any{run["state"], outcomeOf(run)["text"], l.color("a")}, []any{succeeded, "Changed the values of web 1.0.1 (r2).", "typed"})
	expect(t, l.stored(2).Config["password"], "canary-value")
	// Helm keeps no subchart in a record, so rendering it again would leave them out.
	l.record(3, common.StatusDeployed, configMap("a", "stored"), stored, func(r *release.Release) {
		r.Chart.Lock = &chart.Lock{Dependencies: []*chart.Dependency{{Name: "redis"}}}
	})
	expect(t, stateOf(l.plans(upgradeOptions(), Upgrade{Source: Source{Kind: FromRelease}}), "chart"), fail)
}

func TestAnUpgradeIsHeldToItsPlan(t *testing.T) {
	for name, change := range map[string]func(*upgradeLab){
		"an object changed": func(l *upgradeLab) {
			l.put(objectsAt+"a", func(o map[string]any) { o["data"].(map[string]any)["color"] = "hand" })
		},
		"a new object appeared": func(l *upgradeLab) {
			l.put(objectsAt+"extra", func(o map[string]any) {
				o["kind"], o["apiVersion"] = "ConfigMap", "v1"
				metadataOf(o)["name"] = "extra"
			})
		},
		"a newer revision": func(l *upgradeLab) { l.record(3, common.StatusDeployed, second) },
		"the base changed": func(l *upgradeLab) {
			l.put(secretsAt+keyOf(shop.Name, 2), func(o map[string]any) { metadataOf(o)["annotations"] = map[string]any{"x": "y"} })
		},
	} {
		t.Run(name, func(t *testing.T) {
			l := newUpgradeLab(t, nil)
			given := input(t, l.plans(upgradeOptions(), ofRepository("extra: true")))
			change(l)
			l.reset()
			if _, err := l.Upgrade(t.Context(), l.api, shop, given); sdk.ErrorCode(err) != "CONFLICT" {
				t.Errorf("%v", err)
			}
			<-l.Run(shop).done
			expect(t, l.wrote(), []string(nil))
			expect(t, l.seen()["state"], refused)
		})
	}
}

func broken(l *upgradeLab) {
	l.on = func(w http.ResponseWriter, _ *http.Request, it call) bool {
		if it.dry || it.verb != "delete" || it.name != "new" {
			return false
		}
		answer(w, 403, problem(403, "Forbidden", "PRIVATE"))
		return true
	}
}

// says is the last message of a run for the host, which is also the text of the run.
func (l *upgradeLab) says(want string) {
	l.t.Helper()
	r := l.Run(shop)
	expect(l.t, []any{r.shown(releaseAt).Message, r.Object()["text"]}, []any{want, want})
}

func TestAFailedUpgradeIsRolledBack(t *testing.T) {
	l := newUpgradeLab(t, nil)
	o := upgradeOptions()
	o.OnFailure = RollBack
	plan := l.plans(o, ofRepository("extra: true"))
	expect(t, []any{plan["rollback"].(map[string]any)["to"], plan["rollback"].(map[string]any)["result"]}, []any{int64(2), int64(4)})
	broken(l)
	run := l.does(plan)
	expect(t, []any{run["state"], outcomeOf(run)["code"], outcomeOf(run)["rolledBack"]}, []any{failed, "applyFailed", succeeded})
	expect(t, []string{l.color("a"), l.color("extra"), l.color("new")}, []string{"blue", "none", "extra"})
	expect(t, []string{l.status(2), l.status(3), l.status(4)}, []string{"superseded", "failed", "deployed"})
	expect(t, run["rollback"].(map[string]any)["state"], succeeded)
	expect(t, run["recovery"], map[string]any{"possible": false})
	l.says(outcomeOf(run)["text"].(string) + " Rolled back to r2 (r4).")
	t.Log(outcomeOf(run)["text"])
}

func TestAFailedUpgradeIsLeft(t *testing.T) {
	l := newUpgradeLab(t, nil)
	plan := l.plans(upgradeOptions(), ofRepository("extra: true"))
	broken(l)
	run := l.does(plan)
	expect(t, []any{run["state"], outcomeOf(run)["rolledBack"], run["rollback"]}, []any{failed, "no", nil})
	l.says(outcomeOf(run)["text"].(string))
	expect(t, []string{l.color("a"), l.status(2), l.status(3)}, []string{"green", "deployed", "failed"})
}

func TestARollbackAfterAFailureKeepsItsPromises(t *testing.T) {
	o := upgradeOptions()
	o.OnFailure = RollBack
	t.Run("nothing changed, so nothing is rolled back", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := newUpgradeLab(t, map[string]string{"web/templates/hook.yaml": "apiVersion: batch/v1\nkind: Job\nmetadata: {name: pre, annotations: {helm.sh/hook: pre-upgrade}}\nspec: {template: {spec: {containers: [{name: x, image: x}]}}}\n"})
			plan := l.plans(o, ofRepository(""))
			l.on = func(w http.ResponseWriter, _ *http.Request, it call) bool {
				if it.dry || it.verb != "create" || it.resource != "jobs" {
					return false
				}
				answer(w, 403, problem(403, "Forbidden", "PRIVATE"))
				return true
			}
			run := l.does(plan)
			expect(t, []any{run["state"], outcomeOf(run)["code"], outcomeOf(run)["rolledBack"]}, []any{failed, "hookFailed", "no"})
			l.says(outcomeOf(run)["text"].(string) + " Rollback not needed. r3 failed, r2 deployed.")
			expect(t, []string{l.color("a"), l.status(2), l.status(3), l.status(4)}, []string{"blue", "deployed", "failed", "none"})
		})
	})
	t.Run("a stop leaves what is there", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := newUpgradeLab(t, nil)
			plan := l.plans(o, ofRepository("extra: true"))
			l.on = func(_ http.ResponseWriter, _ *http.Request, it call) bool {
				if !it.dry && it.verb == "create" && it.name == "extra" {
					_, _ = l.Stop(shop, l.Run(shop).id)
				}
				return false
			}
			run := l.does(plan)
			expect(t, []any{run["state"], outcomeOf(run)["rolledBack"], run["rollback"]}, []any{stopped, "no", nil})
			expect(t, []string{l.status(2), l.status(3), l.status(4)}, []string{"deployed", "failed", "none"})
			l.says("Stopped in Omniview. No rollback. r3 failed, r2 deployed.")
		})
	})
	t.Run("a stop during the rollback", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := newUpgradeLab(t, nil)
			plan := l.plans(o, ofRepository("extra: true"))
			l.on = func(w http.ResponseWriter, _ *http.Request, it call) bool {
				switch {
				case it.dry:
				case it.verb == "delete" && it.name == "new":
					answer(w, 403, problem(403, "Forbidden", "PRIVATE"))
					return true
				case it.verb == "patch" && it.name == "a" && l.status(4) != "none":
					_, _ = l.Stop(shop, l.Run(shop).id)
				}
				return false
			}
			run := l.does(plan)
			expect(t, []any{run["state"], outcomeOf(run)["code"], outcomeOf(run)["rolledBack"]}, []any{failed, "applyFailed", stopped})
			expect(t, []string{l.status(3), l.status(4), l.color("extra")}, []string{"failed", "failed", "extra"})
			l.says(outcomeOf(run)["text"].(string) + " Rollback stopped. r4 failed, r2 deployed.")
		})
	})
	t.Run("an object without an answer", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			lookFor = 50 * time.Millisecond
			defer func() { lookFor = 5 * time.Second }()
			l := newUpgradeLab(t, nil)
			plan := l.plans(o, ofRepository("extra: true"))
			l.on = func(_ http.ResponseWriter, _ *http.Request, it call) bool {
				if !it.dry && it.verb == "delete" && it.name == "new" {
					panic(http.ErrAbortHandler)
				}
				return false
			}
			run := l.does(plan)
			expect(t, []any{outcomeOf(run)["unknown"], outcomeOf(run)["rolledBack"], l.status(4)}, []any{int64(1), refused, "none"})
			l.says(outcomeOf(run)["text"].(string) + " Rollback refused. A request without an answer can still change 1 object. r3 failed, r2 deployed.")
		})
	})
	t.Run("another client in between", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := newUpgradeLab(t, nil)
			plan := l.plans(o, ofRepository("extra: true"))
			var once atomic.Bool
			l.on = func(w http.ResponseWriter, _ *http.Request, it call) bool {
				if it.dry || it.verb != "delete" || it.name != "new" || !once.CompareAndSwap(false, true) {
					return false
				}
				l.record(4, common.StatusDeployed, second)
				answer(w, 403, problem(403, "Forbidden", "PRIVATE"))
				return true
			}
			run := l.does(plan)
			if state := run["state"]; state != stopped || l.color("a") != "green" || run["rollback"] != nil {
				t.Errorf("%s", printed(run))
			}
			l.says(outcomeOf(run)["text"].(string))
		})
	})
	t.Run("another client during the rollback", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := newUpgradeLab(t, nil)
			plan := l.plans(o, ofRepository("extra: true"))
			broken(l)
			l.once("patch configmaps a", func() { // The upgrade's own patch comes first.
				l.once("patch configmaps a", func() { l.record(5, common.StatusDeployed, second) })
			})
			run := l.does(plan)
			expect(t, outcomeOf(run["rollback"].(map[string]any))["code"], "takenOver")
			l.says(outcomeOf(run)["text"].(string) + " Rollback stopped.")
		})
	})
}

const claimOf = "apiVersion: v1\nkind: PersistentVolumeClaim\nmetadata: {name: data}\nspec: {accessModes: [ReadWriteOnce], resources: {requests: {storage: 1Gi}}}\n"

func TestTheDataThatARollbackDeletesIsNamedBefore(t *testing.T) {
	l := newUpgradeLab(t, map[string]string{"web/templates/claim.yaml": claimOf})
	o := upgradeOptions()
	expect(t, l.plans(o, ofRepository(""))["ready"], true)
	o.OnFailure = RollBack
	plan := l.plans(o, ofRepository(""))
	expect(t, []any{plan["ready"], stateOf(plan, "deletesData")}, []any{false, fail})
	expect(t, plan["rollback"].(map[string]any)["deletesData"], []any{"/PersistentVolumeClaim//data"})
	o.Accept = []string{"deletesData"}
	plan = l.plans(o, ofRepository(""))
	if text, _ := input(t, plan)["onFailure"].(string); !strings.Contains(text, "PersistentVolumeClaim/data") {
		t.Errorf("the question does not name it: %v", input(t, plan))
	}
	broken(l)
	expect(t, outcomeOf(l.does(plan))["rolledBack"], succeeded)
	if l.get("/api/v1/namespaces/shop/persistentvolumeclaims/data") != nil {
		t.Error("the claim is still there")
	}
}

func TestARollbackDeletesNoDataThatWasNotNamed(t *testing.T) {
	// The person said yes to the claim of the chart, and to no other one.
	l := newUpgradeLab(t, map[string]string{"web/templates/claim.yaml": claimOf})
	o := upgradeOptions()
	o.OnFailure, o.Accept = RollBack, []string{"deletesData"}
	plan := l.plans(o, ofRepository("extra: true"))
	l.on = func(w http.ResponseWriter, _ *http.Request, it call) bool {
		if it.dry || it.verb != "delete" || it.name != "new" {
			return false
		}
		owner := metadataOf(l.get(objectsAt + "extra"))["uid"]
		l.put("/api/v1/namespaces/shop/persistentvolumeclaims/theirs", func(o map[string]any) {
			o["apiVersion"], o["kind"], o["spec"] = "v1", "PersistentVolumeClaim", map[string]any{}
			m := metadataOf(o)
			m["name"], m["namespace"], m["ownerReferences"] = "theirs", "shop", []any{map[string]any{"apiVersion": "v1", "kind": "ConfigMap", "name": "extra", "uid": owner}}
		})
		answer(w, 403, problem(403, "Forbidden", "PRIVATE"))
		return true
	}
	run := l.does(plan)
	expect(t, []any{outcomeOf(run)["rolledBack"], l.status(4), l.color("extra")}, []any{refused, "none", "extra"})
	if text := outcomeOf(run)["rollbackReason"].(string); !strings.Contains(text, "PersistentVolumeClaim/theirs") {
		t.Error(text)
	}
}

func TestDefinitionsOfTheChartAreCompared(t *testing.T) {
	definition := func(name, extra string) string {
		return "apiVersion: apiextensions.k8s.io/v1\nkind: CustomResourceDefinition\nmetadata: {name: " + name + "}\nspec: {group: x.test, scope: Namespaced, versions: [{name: v1, served: true" + extra + "}]}\n---\n"
	}
	l := newUpgradeLab(t, map[string]string{"web/crds/all.yaml": definition("same.x.test", "") + definition("other.x.test", ", storage: true") + definition("missing.x.test", "") + definition("hidden.x.test", "")})
	l.on = func(w http.ResponseWriter, r *http.Request, it call) bool {
		if it.resource != "customresourcedefinitions" {
			return false
		}
		switch it.name {
		case "missing.x.test":
			answer(w, 404, problem(404, "NotFound", "PRIVATE"))
		case "hidden.x.test":
			answer(w, 403, problem(403, "Forbidden", "PRIVATE"))
		default: // The cluster adds something of its own.
			answer(w, 200, map[string]any{"apiVersion": "apiextensions.k8s.io/v1", "kind": "CustomResourceDefinition", "metadata": map[string]any{"name": it.name, "uid": "u"}, "spec": map[string]any{
				"group": "x.test", "scope": "Namespaced", "conversion": map[string]any{"strategy": "None"}, "versions": []any{map[string]any{"name": "v1", "served": true}},
			}})
		}
		return true
	}
	plan := l.plans(upgradeOptions(), ofRepository(""))
	states := make(map[string]any)
	for _, c := range plan["crds"].([]any) {
		c := c.(map[string]any)
		states[c["name"].(string)] = c["state"]
		if fields := c["fields"].([]any); (len(fields) != 0) != (c["state"] == differs) {
			t.Errorf("%v has the fields %v", c["name"], fields)
		}
	}
	expect(t, states, map[string]any{"same.x.test": same, "other.x.test": differs, "missing.x.test": "missing", "hidden.x.test": unknown})
	expect(t, []any{plan["ready"], slices.Contains(warned(plan), "crds")}, []any{true, true})
}

func TestTheTextOfWhatIsNewIsMasked(t *testing.T) {
	l := newUpgradeLab(t, map[string]string{"web/templates/hook.yaml": "apiVersion: batch/v1\nkind: Job\nmetadata: {name: pre, annotations: {helm.sh/hook: pre-upgrade}}\nspec: {template: {spec: {containers: [{name: x, image: 'img:1', args: ['canary-hook']}]}}}\n"})
	plan := l.plans(upgradeOptions(), ofRepository("extra: true"))
	hook, _ := plan["hooks"].([]any)[0].(map[string]any)["text"].(string)
	if !strings.Contains(hook, "img:1") || !strings.Contains(hook, "<hidden>") {
		t.Errorf("the hook reads %q", hook)
	}
	for _, o := range plan["objects"].([]any) {
		o := o.(map[string]any)
		if text, _ := o["text"].(string); (text != "") != (o["action"] == create) {
			t.Errorf("%v has the text %q", o["name"], text)
		}
	}
}

func TestAnUpgradeThatPanicsEndsAlone(t *testing.T) {
	l := newUpgradeLab(t, nil)
	l.plans(upgradeOptions(), ofRepository(""))
	run := newRun(l.Operations, l.Operations.plans[len(l.Operations.plans)-1])
	x := &execution{Run: run}
	var err error
	func() {
		defer x.caught(&err)
		panic("in a goroutine of Helm")
	}()
	expect(t, []any{err, x.broken, run.stoppedBy()}, []any{errBroken, "in a goroutine of Helm", errBroken})
}

func TestAPlanIsForgottenWhenItExpires(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newUpgradeLab(t, nil)
		l.plans(upgradeOptions(), ofRepository("password: canary-typed"))
		p := l.Operations.plans[0]
		l.Operations.plans = nil
		p.expires = l.clock.For(20 * time.Millisecond)
		l.remember(p)
		time.Sleep(200 * time.Millisecond)
		l.Operations.mu.Lock()
		defer l.Operations.mu.Unlock()
		expect(t, len(l.Operations.plans), 0)
	})
}

func TestWhatAnUpgradeIsAskedFor(t *testing.T) {
	registry := func(reference, version, digest string) Upgrade {
		return Upgrade{Source: Source{Kind: FromRegistry, ChartRef: host.ChartRef{Reference: reference, Version: version}, Digest: digest}}
	}
	for name, asked := range map[string]Upgrade{
		"no source":  {},
		"a login":    registry("oci://u:p@x.test/web", "1.0.0", ""),
		"a tag":      registry("oci://x.test/web:1", "1.0.0", ""),
		"a file":     registry("file:///etc/passwd", "1.0.0", ""),
		"a range":    registry("oci://x.test/web", ">1.0.0", ""),
		"no version": registry("oci://x.test/web", "", ""),
		"a digest":   registry("oci://x.test/web", "1.0.0", "md5:1"),
		"hidden":     ofRepository("password: <hidden>"),
		"large":      ofRepository(strings.Repeat("a", maxValuesText+1)),
		"a path":     {Source: Source{Kind: FromRepository, ChartRef: host.ChartRef{Repository: "x", Chart: "../x", Version: "1.0.0"}}},
	} {
		if err := asked.valid(); sdk.ErrorCode(err) != "INVALID_INPUT" {
			t.Errorf("%s: %v", name, err)
		}
	}
	if err := registry("oci://x.test:5000/a/web", "1.0.0+b", "").valid(); err != nil {
		t.Error(err)
	}
}

// agrees compares what a run says with the cluster, whatever went wrong in it.
func (l *upgradeLab) agrees(what string) {
	l.t.Helper()
	run := l.seen()
	bad := func(format string, a ...any) {
		l.t.Errorf("%s: %s\n%s\n%s", what, fmt.Sprintf(format, a...), results(run), printed(outcomeOf(run)))
	}
	for _, part := range []struct {
		run      any
		revision int
	}{{run, 3}, {run["rollback"], 4}} {
		told, _ := part.run.(map[string]any)
		stored := l.status(part.revision)
		if told == nil {
			if stored != "none" {
				bad("revision %d is stored as %s, and nothing says so", part.revision, stored)
			}
			continue
		}
		if told["state"] == unknown {
			continue
		}
		record, _ := told["record"].(map[string]any)
		if said, _ := record["status"].(string); said != stored && (record != nil || stored != "none") {
			bad("revision %d is told as %q and stored as %s", part.revision, said, stored)
		}
		if told["state"] == succeeded && stored != "deployed" {
			bad("revision %d is told as a success", part.revision)
		}
	}
	colors := strings.Join([]string{l.color("a"), l.color("extra"), l.color("new")}, " ")
	switch {
	case run["state"] == succeeded && colors != "green extra none":
		bad("a success with %s", colors)
	case outcomeOf(run)["rolledBack"] == succeeded && colors != "blue none extra":
		bad("rolled back to %s", colors)
	case run["state"] == refused && colors != "blue none extra":
		bad("nothing was changed, with %s", colors)
	}
}

// hard is an upgrade with hooks before and after, that fails at its end when it is told to and is rolled back then.
func hard(t *testing.T, fails bool) (*upgradeLab, map[string]any) {
	l := newUpgradeLab(t, map[string]string{
		"web/templates/hook.yaml": "apiVersion: batch/v1\nkind: Job\nmetadata: {name: hook, annotations: {helm.sh/hook: 'pre-upgrade,post-upgrade'}}\nspec: {template: {spec: {containers: [{name: x, image: x}]}}}\n",
	})
	o := upgradeOptions()
	o.OnFailure = RollBack
	given := input(t, l.plans(o, ofRepository("extra: true")))
	l.reset()
	l.ends("Complete")
	if fails {
		ends := l.on
		broken(l)
		breaks := l.on
		l.on = func(w http.ResponseWriter, r *http.Request, it call) bool { return ends(w, r, it) || breaks(w, r, it) }
	}
	return l, given
}

func stopUpgrade(t *testing.T) {
	for _, fails := range []bool{false, true} {
		first := 1
		if fails { // Before the request that fails, a stop leaves nothing that the other half did not see.
			first = numberOf(t, "delete configmaps new", func(t *testing.T) (lab, func()) {
				l, given := hard(t, true)
				return l.lab, func() { _, _ = l.Upgrade(t.Context(), l.api, shop, given); <-l.Run(shop).done }
			})
		}
		for n, more := first, true; more; n++ {
			synctest.Test(t, func(t *testing.T) {
				l, given := hard(t, fails)
				var before []string
				took := false
				hit := l.nth(n, func(http.ResponseWriter, call) { took = l.Run(shop).stop(errByPerson); before = l.wrote() })
				_, _ = l.Upgrade(t.Context(), l.api, shop, given)
				<-l.Run(shop).done
				if hit.Load() == nil {
					if n < 40 {
						t.Error("only", n, "requests")
					}
					more = false
					return
				}
				time.Sleep(10 * time.Millisecond)
				synctest.Wait() // The request that stopped it is over.
				late := objectWrites(l.wrote()[len(before):])
				if took && (len(late) > 1 || len(late) == 1 && late[0] != hit.Load()) {
					t.Errorf("%d %s: written after the stop: %v", n, hit.Load(), late)
				}
				l.agrees(fmt.Sprint("fails=", fails, " ", n, " ", hit.Load()))
			})
		}
	}
}

func loseUpgrade(t *testing.T) {
	for _, fails := range []bool{false, true} {
		for n, more := 1, true; more; n++ {
			synctest.Test(t, func(t *testing.T) {
				l, given := hard(t, fails)
				var target atomic.Bool
				hit := l.nth(n, func(_ http.ResponseWriter, it call) { target.Store(it.verb != "watch") })
				l.lose = func(it call) bool { return it.String() == hit.Load() && target.CompareAndSwap(true, false) }
				_, _ = l.Upgrade(t.Context(), l.api, shop, given)
				<-l.Run(shop).done
				if hit.Load() == nil {
					more = false
					return
				}
				l.agrees(fmt.Sprint("fails=", fails, " ", n, " ", hit.Load()))
			})
		}
	}
}

// A set that an upgrade makes larger lets go of the claims of its new replicas when it is rolled back.
func TestTheClaimsOfASetThatGrowsAreNamedBefore(t *testing.T) {
	set := func(replicas string) string {
		return "apiVersion: apps/v1\nkind: StatefulSet\nmetadata: {name: db}\nspec:\n  replicas: " + replicas + "\n  persistentVolumeClaimRetentionPolicy: {whenScaled: Delete, whenDeleted: Retain}\n" +
			"  selector: {matchLabels: {app: db}}\n  template: {metadata: {labels: {app: db}}, spec: {containers: [{name: x, image: x}]}}\n  volumeClaimTemplates: [{metadata: {name: data}}]\n"
	}
	l := &upgradeLab{lab: lab{newAPI(t), New()}}
	l.record(1, common.StatusDeployed, "---\n"+set("1"))
	l.install("---\n" + set("1"))
	l.serve(map[string]string{"web/Chart.yaml": nextChart, "web/templates/db.yaml": set("3")})
	o := upgradeOptions()
	o.OnFailure = RollBack
	plan := l.plans(o, ofRepository(""))
	expect(t, plan["rollback"].(map[string]any)["deletesData"], []any{"/PersistentVolumeClaim/shop/data-db-1", "/PersistentVolumeClaim/shop/data-db-2"})
	expect(t, stateOf(plan, "deletesData"), fail)
	o.OnFailure = Leave
	expect(t, stateOf(l.plans(o, ofRepository("")), "deletesData"), pass)
}

// A chart with subcharts, one of them off and one under another name.
func TestSubchartsOfAChart(t *testing.T) {
	part := func(name string) map[string]string {
		return map[string]string{
			"web/charts/" + name + "/Chart.yaml":         "apiVersion: v2\nname: " + name + "\nversion: 1.0.0\n",
			"web/charts/" + name + "/values.yaml":        "color: " + name + "\n",
			"web/charts/" + name + "/templates/all.yaml": "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: {{ .Chart.Name }}}\ndata: {color: {{ .Values.color }}}\n",
		}
	}
	files := next(map[string]string{"web/Chart.yaml": nextChart + "dependencies: [{name: one, version: 1.0.0, alias: first}, {name: two, version: 1.0.0, condition: two.enabled}]\n"})
	for _, name := range []string{"one", "two"} {
		for path, body := range part(name) {
			files[path] = body
		}
	}
	l := newUpgradeLab(t, nil)
	l.serve(files)
	plan := l.plans(upgradeOptions(), ofRepository("first: {color: typed}\ntwo: {enabled: false}\n"))
	expect(t, plan["chart"].(map[string]any)["dependencies"], []any{
		map[string]any{"name": "first", "version": "1.0.0", "enabled": true, "included": true}, map[string]any{"name": "two", "version": "1.0.0", "enabled": false, "included": true},
	})
	expect(t, plan["values"].(map[string]any)["issues"], []any{})
	expect(t, l.does(plan)["state"], succeeded)
	expect(t, []string{l.color("first"), l.color("two")}, []string{"typed", "none"})
}

// A hook with a random name is the one from before under a new name. Only another text makes it a changed one.
func TestAHookWithARandomNameIsNotNew(t *testing.T) {
	hook := func(value string) map[string]string {
		return map[string]string{"web/templates/pre.yaml": "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: \"pre-{{ randAlphaNum 6 | lower }}\", annotations: {helm.sh/hook: pre-upgrade}}\ndata: {v: " + value + "}\n"}
	}
	l := newUpgradeLab(t, hook("one"))
	expect(t, l.does(l.plans(upgradeOptions(), ofRepository("")))["state"], succeeded)
	before := l.stored(3).Hooks[0].Name
	for value, want := range map[string]string{"one": "same", "two": "changed"} {
		l.serve(next(hook(value)))
		again := l.plans(upgradeOptions(), ofRepository(""))["hooks"].([]any)[0].(map[string]any)
		expect(t, []any{again["versus"], again["was"], again["name"] == before}, []any{want, before, false})
	}
}

// originOf is the source that was remembered of a revision.
func (a *api) originOf(revision int) string {
	a.mu.Lock()
	defer a.mu.Unlock()
	for key, home := range a.origins {
		if number, uid, _ := strings.Cut(key, " "); number == strconv.Itoa(revision) && uid != "" {
			return home.ID
		}
	}
	return ""
}

// A release keeps the source of the revision that it has, and never that of one which it has no more.
func TestARevisionHasTheSourceOfItsOwnChart(t *testing.T) {
	mine := host.Home{ID: "repo:mine", Mark: "m"}
	begins := func(t *testing.T, o Options, asked Upgrade) (*upgradeLab, map[string]any) {
		l := newUpgradeLab(t, nil)
		plan := l.plans(o, asked)
		base := l.Operations.plans[len(l.Operations.plans)-1].base
		l.TookFrom(base.revision, base.uid, mine)
		return l, plan
	}
	t.Run("another source", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l, plan := begins(t, upgradeOptions(), ofRepository(""))
			expect(t, l.does(plan)["state"], succeeded)
			expect(t, []string{l.originOf(2), l.originOf(3)}, []string{"repo:mine", "repo:lab"})
		})
	})
	t.Run("the chart of the release", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l, plan := begins(t, upgradeOptions(), Upgrade{Source: Source{Kind: FromRelease}})
			expect(t, l.does(plan)["state"], succeeded)
			expect(t, l.originOf(3), "repo:mine")
		})
	})
	t.Run("no known source", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l, plan := begins(t, upgradeOptions(), Upgrade{Source: Source{Kind: FromRegistry, ChartRef: host.ChartRef{Reference: "oci://ghcr.test/x/web", Version: "2.0.0"}}})
			expect(t, l.does(plan)["state"], succeeded)
			expect(t, l.originOf(3), "")
		})
	})
	t.Run("a rollback after a failure", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			o := upgradeOptions()
			o.OnFailure = RollBack
			l, plan := begins(t, o, ofRepository("extra: true"))
			broken(l)
			run := l.does(plan)
			expect(t, []any{run["state"], outcomeOf(run)["rolledBack"], l.status(4)}, []any{failed, "succeeded", "deployed"})
			expect(t, l.originOf(4), "repo:mine")
		})
	})
}
