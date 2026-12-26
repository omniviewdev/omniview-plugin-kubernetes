package kustomize

import (
	"encoding/base64"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func TestAFolderSaysWhichOverlayUsesWhich(t *testing.T) {
	files := shop()
	files["node_modules/x/kustomization.yaml"], files[".git/kustomization.yaml"] = "namespace: x\n", "namespace: x\n"
	out, _ := do(t, folderOf(t, files), task{Do: doScan})
	var got []string
	for _, k := range out.Kustomizations {
		line := k.Path + " " + k.Role
		for _, use := range k.Uses {
			line += fmt.Sprintf(" %s[%d]=%s", use.Field, use.Index, use.Path)
		}
		got = append(got, line+" <"+strings.Join(k.UsedBy, ","))
		if k.Broken || len(k.Problems) != 0 {
			t.Errorf("%+v", k)
		}
	}
	want := []string{
		"base base <overlays/production,overlays/staging",
		"overlays/eu overlay resources[0]=overlays/production <",
		"overlays/production overlay resources[0]=base components[0]=parts/tls <overlays/eu",
		"overlays/staging overlay resources[0]=base <",
		"parts/tls component <overlays/production",
	}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Errorf("got\n%s", strings.Join(got, "\n"))
	}
}

func TestWhatIsNotRenderedHasItsReasonAndItsPlace(t *testing.T) {
	base := func(text string) map[string]string {
		return map[string]string{"app/kustomization.yaml": text, "app/web.yaml": deployment, "above.yaml": service}
	}
	with := func(files map[string]string, more ...string) map[string]string {
		for i := 0; i < len(more); i += 2 {
			files[more[i]] = more[i+1]
		}
		return files
	}
	function := "apiVersion: example.com/v1\nkind: Maker\nmetadata:\n  name: x\n  annotations:\n    config.kubernetes.io/function: |\n      "
	for name, c := range map[string]struct {
		files map[string]string
		want  Problem
	}{
		"missing base":         {base("resources: [web.yaml, ../nowhere]"), Problem{Code: missing, Field: "resources", Index: 1, Name: "../nowhere"}},
		"base outside":         {base("resources: [../../else]"), Problem{Code: outside, Field: "resources", Name: "../../else"}},
		"absolute base":        {base("resources: [/etc]"), Problem{Code: outside, Field: "resources", Name: "/etc"}},
		"file above":           {base("resources: [../above.yaml]"), Problem{Code: restricted, Field: "resources", Name: "../above.yaml"}},
		"cycle":                {with(base("resources: [../b]"), "b/kustomization.yaml", "resources: [../app]"), Problem{Code: cycle, File: "b/kustomization.yaml", Field: "resources", Name: "app"}},
		"itself":               {base("resources: [.]"), Problem{Code: cycle, Field: "resources", Name: "app"}},
		"folder above":         {with(base("resources: [..]"), "kustomization.yaml", "namespace: x"), Problem{Code: cycle, Field: "resources", Name: "."}},
		"empty folder":         {with(base("resources: [../b]"), "b/x", ""), Problem{Code: none, File: "b"}},
		"two files":            {with(base("namespace: x"), "app/kustomization.yml", "namespace: y"), Problem{Code: several, File: "app/kustomization.yml"}},
		"component as base":    {with(base("resources: [../b]"), "b/kustomization.yaml", "apiVersion: kustomize.config.k8s.io/v1alpha1\nkind: Component\nnamespace: x"), Problem{Code: wrongKind, Field: "resources", Name: "b"}},
		"base as component":    {with(base("components: [../b]"), "b/kustomization.yaml", "namespace: x"), Problem{Code: wrongKind, Field: "components", Name: "b"}},
		"remote folder":        {base("resources: ['https://me:canary@example.com/a/b//c?ref=canary']"), Problem{Code: remote, Field: "resources", Name: "https://example.com/a/b//c"}},
		"remote file":          {base("resources: [web.yaml]\npatches: [{path: 'http://example.com/p.yaml'}]"), Problem{Code: remote, Field: "patches", Name: "http://example.com/p.yaml"}},
		"remote by ssh":        {base("resources: ['git@example.com:a/b.git']"), Problem{Code: remote, Field: "resources", Name: "example.com:a/b.git"}},
		"remote on github":     {base("components: [github.com/a/b/c]"), Problem{Code: remote, Field: "components", Name: "github.com/a/b/c"}},
		"remote base below":    {with(base("resources: [../b]"), "b/kustomization.yaml", "bases: ['ssh://git@example.com/a']"), Problem{Code: remote, File: "b/kustomization.yaml", Field: "bases", Name: "ssh://example.com/a"}},
		"chart":                {base("helmCharts:\n- {name: redis, repo: 'https://example.com'}"), Problem{Code: helmChart, Field: "helmCharts", Name: "redis"}},
		"old chart":            {base("helmChartInflationGenerator:\n- {chartName: redis}"), Problem{Code: helmChart, Field: "helmChartInflationGenerator", Name: "redis"}},
		"chart as generator":   {base("generators:\n- |-\n  apiVersion: builtin\n  kind: HelmChartInflationGenerator\n  metadata: {name: x}\n  name: redis"), Problem{Code: helmChart, Field: "generators", Name: "HelmChartInflationGenerator"}},
		"exec function":        {with(base("generators: [f.yaml]"), "app/f.yaml", function+"exec: {path: ./run.sh}\n"), Problem{Code: "function", Field: "generators", Name: "Maker", Runs: "exec"}},
		"container function":   {with(base("resources: [web.yaml]\ntransformers: [f.yaml]"), "app/f.yaml", function+"container: {image: example.com/x}\n"), Problem{Code: "function", Field: "transformers", Name: "Maker", Runs: "container"}},
		"function in a folder": {with(base("resources: [web.yaml]\nvalidators: [../f]"), "f/kustomization.yaml", "resources: [f.yaml]", "f/f.yaml", function+"starlark: {path: x.star}\n"), Problem{Code: "function", Field: "validators", Name: "Maker", Runs: "starlark"}},
		"plugin":               {with(base("generators: [f.yaml]"), "app/f.yaml", "apiVersion: example.com/v1\nkind: Maker\nmetadata: {name: x}\n"), Problem{Code: "function", Field: "generators", Name: "Maker", Runs: "plugin"}},
		"missing file":         {base("configMapGenerator:\n- {name: a, files: [gone.txt]}"), Problem{Code: missing, Field: "configMapGenerator", Name: "gone.txt"}},
		"value as file":        {base("secretGenerator:\n- {name: a, files: [password=canary]}"), Problem{Code: missing, Field: "secretGenerator", Name: "password"}},
		"unknown field":        {base("resources: [web.yaml]\nresourcez: [canary]"), Problem{Code: unknown, Name: "resourcez"}},
		"bad yaml":             {base("namespace: x\nresources: [canary\n"), Problem{Code: malformed, Line: 2}},
		"other version":        {base("apiVersion: v1\nkind: Kustomization\n"), Problem{Code: version}},
		"patch without object": {base("resources: [web.yaml]\nnamespace: x\npatches:\n- patch: '{apiversion: v1, apiVersion: v1, kind: Service, metadata: {name: canary}}'"), Problem{Code: noTarget, Field: "patches"}},
		"patch below":          {with(base("resources: [../b]\nnamespace: x"), "b/web.yaml", deployment, "b/kustomization.yaml", "resources: [web.yaml]\npatches:\n- path: p.yaml", "b/p.yaml", service), Problem{Code: noTarget, File: "b/kustomization.yaml", Field: "patches", Name: "p.yaml"}},
		"object twice":         {with(base("resources: [web.yaml, b.yaml]"), "app/b.yaml", deployment), Problem{Code: duplicate, Field: "resources", Index: 1, Name: "b.yaml"}},
		"component alone":      {base("apiVersion: kustomize.config.k8s.io/v1alpha1\nkind: Component\nnamespace: x"), Problem{Code: wrongKind}},
	} {
		t.Run(name, func(t *testing.T) {
			dir := folderOf(t, c.files)
			if c.want.File == "" {
				c.want.File = "app/kustomization.yaml"
			}
			for _, what := range []string{doResult, doSteps} {
				out, text := do(t, dir, task{Do: what, Path: "app"})
				if len(out.Problems) != 1 || out.Problems[0] != c.want || len(out.Objects) != 0 {
					t.Errorf("%s: %+v", what, out.Problems)
				}
				if strings.Contains(text, "canary") || strings.Contains(text, dir) {
					t.Errorf("%s tells %s", what, text)
				}
			}
		})
	}
}

func TestALinkDoesNotLeaveTheFolder(t *testing.T) {
	away := folderOf(t, map[string]string{"kustomization.yaml": "namespace: canary\n", "web.yaml": deployment, "secret.txt": "canary"})
	for name, to := range map[string]string{"absolute": away, "relative": "../../" + filepath.Base(filepath.Dir(away)) + "/" + filepath.Base(away)} {
		for entry, text := range map[string]string{
			"folder": "resources: [../out]", "file through it": "resources: [../out/web.yaml]", "data": "configMapGenerator:\n- {name: a, files: [../out/secret.txt]}",
		} {
			dir := folderOf(t, map[string]string{"app/kustomization.yaml": text})
			if err := os.Symlink(to, filepath.Join(dir, "out")); err != nil {
				t.Skip(err)
			}
			out, _ := do(t, dir, task{Do: doResult, Path: "app"})
			if len(out.Problems) != 1 || out.Problems[0].Code != outside {
				t.Errorf("%s %s: %+v", name, entry, out)
			}
		}
	}
	// The kustomization itself, and one that stays inside.
	dir := folderOf(t, shop())
	if os.Symlink(filepath.Join(away, "kustomization.yaml"), filepath.Join(dir, "kustomization.yaml")) != nil || os.Symlink("overlays/staging", filepath.Join(dir, "current")) != nil {
		t.Fatal("no link")
	}
	if out, _ := do(t, dir, task{Do: doResult, Path: "."}); len(out.Problems) != 1 || out.Problems[0].Code != outside {
		t.Errorf("%+v", out)
	}
	if out, _ := do(t, dir, task{Do: doResult, Path: "current"}); len(out.Problems) != 0 || len(out.Objects) != 3 {
		t.Errorf("%+v", out)
	}
	if out, _ := do(t, dir, task{Do: doResult, Path: "../" + filepath.Base(away)}); len(out.Problems) != 1 || out.Problems[0].Code != outside {
		t.Errorf("%+v", out)
	}
}

func objectsOf(list []Object) string {
	var out []string
	for _, o := range list {
		text := o.Kind + "/" + o.Namespace + "/" + o.Name
		if o.Generated {
			text += "*"
		}
		out = append(out, text+"@"+o.File)
	}
	return strings.Join(out, " ")
}

func TestAResultNamesItsObjectsAndTheirFiles(t *testing.T) {
	out, _ := do(t, folderOf(t, shop()), task{Do: doResult, Path: "overlays/eu"})
	want := "Deployment/production/big-web-eu@base/deployment.yaml Service/production/big-web-eu@base/service.yaml Secret/production/big-login-eu*@base/kustomization.yaml Ingress/production/big-web-eu@overlays/production/ingress.yaml"
	if got := objectsOf(out.Objects); got != want {
		t.Errorf("got %s", got)
	}
}

// The digest at the end of a generated name is made of the data, so a guess can be tried against it.
var digest = regexp.MustCompile(`login(-eu)?-[2456789bcdfghkmt]{10}`)

func TestNoSecretLeavesTheProcess(t *testing.T) {
	files := shop()
	files["overlays/other/kustomization.yaml"] = "resources: [../../base]\nsecretGenerator:\n- {name: login, behavior: merge, literals: [password=canary-other]}\nconfigMapGenerator:\n- {name: page, literals: [text=canary-page]}\n"
	files["overlays/plain/kustomization.yaml"] = "resources: [s.yaml]\n"
	files["overlays/plain/s.yaml"] = "apiVersion: v1\nkind: Secret\nmetadata: {name: login, annotations: {note: canary-note}}\nstringData: {password: canary-plain}\n"
	dir := folderOf(t, files)
	var all string
	for _, asked := range []task{
		{Do: doScan}, {Do: doResult, Path: "base"}, {Do: doSteps, Path: "base"}, {Do: doSteps, Path: "overlays/other"}, {Do: doSteps, Path: "overlays/plain"},
		{Do: doCompare, Path: "base", To: "overlays/other"}, {Do: doCompare, Path: "overlays/plain", To: "overlays/other"},
		{Do: doObject, Path: "base", Object: Object{APIVersion: "v1", Kind: "Secret", Name: "login"}},
		{Do: doObject, Path: "base", Object: Object{APIVersion: "apps/v1", Kind: "Deployment", Name: "web"}},
		{Do: doObject, Path: "overlays/plain", Object: Object{APIVersion: "v1", Kind: "Secret", Name: "login"}},
	} {
		out, text := do(t, dir, asked)
		if len(out.Problems) != 0 || asked.Do == doObject && (out.Object == nil || !strings.Contains(out.Object.Text, "name: login")) {
			t.Fatalf("%+v: %s", asked, text)
		}
		all += text
	}
	for _, secret := range []string{"canary-literal", "canary-file", "canary-env", "canary-other", "canary-page", "canary-plain", "canary-note"} {
		if strings.Contains(all, secret) || strings.Contains(all, base64.StdEncoding.EncodeToString([]byte(secret))) {
			t.Errorf("%s is told", secret)
		}
	}
	if found := digest.FindString(all); found != "" || strings.Contains(all, dir) {
		t.Errorf("%q is told, or the folder", found)
	}
	if !strings.Contains(all, "data.password") {
		t.Error("nothing says that the password changed")
	}
}

func stepsOf(t *testing.T, dir, name string) string {
	t.Helper()
	out, _ := do(t, dir, task{Do: doSteps, Path: name})
	var lines []string
	for _, s := range out.Steps {
		line := fmt.Sprintf("%s[%d] %s: %s", s.Field, s.Index, s.Name, s.State)
		if s.Before {
			line += " with those before"
		}
		if len(s.Added)+len(s.Removed) != 0 {
			line += fmt.Sprintf(" +%d -%d", len(s.Added), len(s.Removed))
		}
		for _, c := range s.Changed {
			line += " " + c.Kind + "/" + c.Name
			if c.Was != nil {
				line += "<" + c.Was.Name
			}
			for _, f := range c.Fields {
				field := f.(map[string]any)
				line += fmt.Sprintf(" %v:%v>%v", field["path"], field["from"], field["to"])
			}
			if c.Renamed {
				line += " renamed"
			}
		}
		lines = append(lines, line)
	}
	return strings.Join(lines, "\n")
}

func TestEachEntrySaysWhatItChanges(t *testing.T) {
	dir := folderOf(t, map[string]string{
		"base/kustomization.yaml": "resources: [web.yaml]\nconfigMapGenerator:\n- {name: page, literals: [a=b]}\n",
		"base/web.yaml":           strings.ReplaceAll(strings.ReplaceAll(deployment, "secretRef", "configMapRef"), "login", "page"),
		"app/service.yaml":        service,
		"app/kustomization.yaml": `resources: [../base, service.yaml]
configMapGenerator:
- {name: page, behavior: merge, literals: [a=c]}
images:
- {name: nginx, newTag: "1.28"}
- {name: redis, newTag: "7"}
patches:
- target: {kind: Deployment, name: gone}
  patch: '[{"op": "replace", "path": "/spec/replicas", "value": 9}]'
- target: {kind: Deployment, name: web}
  patch: '[{"op": "replace", "path": "/spec/replicas", "value": 3}]'
namePrefix: a-
sortOptions: {order: legacy}
`,
	})
	want := `resources[0] ../base: changes +2 -0
resources[1] service.yaml: changes +1 -0
configMapGenerator[0] page: changes Deployment/web renamed ConfigMap/page data.a:<nil>><nil>
patches[0] Deployment/gone: nothing
patches[1] Deployment/web: changes Deployment/web spec.replicas:1>3
namePrefix[0] a-: changes Deployment/a-web<web metadata.name:web>a-web spec.template.spec.containers[web].envFrom[0].configMapRef.name:page>a-page ConfigMap/a-page<page metadata.name:page>a-page Service/a-web<web metadata.name:web>a-web
images[0] nginx: changes Deployment/a-web spec.template.spec.containers[web].image:nginx:1.27>nginx:1.28
images[1] redis: nothing
sortOptions[0] : changes`
	if got := stepsOf(t, dir, "app"); got != want {
		t.Errorf("got\n%s", got)
	}
}

// The last step has to be the kustomization itself, whatever order the entries were taken in.
func TestTheStepsEndAtTheResult(t *testing.T) {
	dir := folderOf(t, shop())
	at, err := openFolder(t.Context(), dir)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = at.root.Close() }()
	for _, name := range []string{"base", "overlays/staging", "overlays/production", "overlays/eu"} {
		w := &work{files: newFiles(insider{t.Context(), at.answer}), known: map[string]*kustomization{}}
		whole, err := w.build(name)
		if err != nil {
			t.Fatal(err)
		}
		entries, err := entriesOf(w.open(name).spec)
		if err != nil {
			t.Fatal(err)
		}
		undo, err := w.replace(w.open(name), entries[len(entries)-1].until)
		if err != nil {
			t.Fatal(err)
		}
		last, err := w.build(name)
		undo()
		left := maxFields
		if change := compare(whole, last, false, &left); err != nil || !change.empty() || change.Same != len(whole) {
			t.Errorf("%s: %+v %v", name, change, err)
		}
	}
}

func TestTwoOverlaysAreComparedByWhatTheyAreMadeFrom(t *testing.T) {
	out, text := do(t, folderOf(t, shop()), task{Do: doCompare, Path: "overlays/staging", To: "overlays/production"})
	if out.Change == nil {
		t.Fatal(text)
	}
	c := out.Change
	if objectsOf(c.Added) != "Ingress/production/big-web@overlays/production/ingress.yaml" || len(c.Removed) != 0 || len(c.Changed) != 3 {
		t.Fatalf("%+v", c)
	}
	for _, want := range []string{`"path":"spec.replicas","to":"5"`, `"path":"metadata.namespace","to":"production"`, `"name":"web","namespace":"staging"`} {
		if !strings.Contains(text, want) {
			t.Errorf("no %s in %s", want, text)
		}
	}
	if same, _ := do(t, folderOf(t, shop()), task{Do: doCompare, Path: "base", To: "base"}); !same.Change.empty() || same.Change.Same != 3 {
		t.Errorf("%+v", same.Change)
	}
}

func TestOneBrokenKustomizationDoesNotHideTheOthers(t *testing.T) {
	files := shop()
	files["base/kustomization.yaml"] += "helmCharts:\n- {name: redis}\n"
	files["other/kustomization.yaml"] = "namespace: x\n"
	out, _ := do(t, folderOf(t, files), task{Do: doScan})
	for _, k := range out.Kustomizations {
		if broken := k.Path != "other" && k.Role != "component"; k.Broken != broken || (len(k.Problems) != 0) != (k.Path == "base") {
			t.Errorf("%+v", k)
		}
	}
	if len(out.Kustomizations) != 6 {
		t.Errorf("%+v", out)
	}
}
