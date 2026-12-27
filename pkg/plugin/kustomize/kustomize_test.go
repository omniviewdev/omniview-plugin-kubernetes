package kustomize

import (
	"encoding/base64"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"testing"
)

func TestAFolderSaysWhichOverlayUsesWhich(t *testing.T) {
	files := shop()
	files["node_modules/x/kustomization.yaml"], files[".git/kustomization.yaml"] = "namespace: x\n", "namespace: x\n"
	out, _ := do(t, folderOf(t, files), request{Do: askScan})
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
		"missing base":          {base("resources: [web.yaml, ../nowhere]"), Problem{Code: missing, Field: "resources", Index: 1, Name: "../nowhere"}},
		"base outside":          {base("resources: [../../else]"), Problem{Code: outside, Field: "resources", Name: "../../else"}},
		"absolute base":         {base("resources: [/etc]"), Problem{Code: outside, Field: "resources", Name: "/etc"}},
		"file above":            {base("resources: [../above.yaml]"), Problem{Code: restricted, Field: "resources", Name: "../above.yaml"}},
		"cycle":                 {with(base("resources: [../b]"), "b/kustomization.yaml", "resources: [../app]"), Problem{Code: cycle, File: "b/kustomization.yaml", Field: "resources", Name: "app"}},
		"itself":                {base("resources: [.]"), Problem{Code: cycle, Field: "resources", Name: "app"}},
		"folder above":          {with(base("resources: [..]"), "kustomization.yaml", "namespace: x"), Problem{Code: cycle, Field: "resources", Name: "."}},
		"empty folder":          {with(base("resources: [../b]"), "b/x", ""), Problem{Code: none, File: "b"}},
		"two files":             {with(base("namespace: x"), "app/kustomization.yml", "namespace: y"), Problem{Code: several, File: "app/kustomization.yml"}},
		"component as base":     {with(base("resources: [../b]"), "b/kustomization.yaml", "apiVersion: kustomize.config.k8s.io/v1alpha1\nkind: Component\nnamespace: x"), Problem{Code: wrongKind, Field: "resources", Name: "b"}},
		"base as component":     {with(base("components: [../b]"), "b/kustomization.yaml", "namespace: x"), Problem{Code: wrongKind, Field: "components", Name: "b"}},
		"remote folder":         {base("resources: ['https://me:canary@example.com/a/b//c?ref=canary']"), Problem{Code: remote, Field: "resources", Name: "https://example.com/a/b//c"}},
		"remote file":           {base("resources: [web.yaml]\npatches: [{path: 'http://example.com/p.yaml'}]"), Problem{Code: remote, Field: "patches", Name: "http://example.com/p.yaml"}},
		"remote by ssh":         {base("resources: ['git@example.com:a/b.git']"), Problem{Code: remote, Field: "resources", Name: "example.com:a/b.git"}},
		"remote on github":      {base("components: [github.com/a/b/c]"), Problem{Code: remote, Field: "components", Name: "github.com/a/b/c"}},
		"remote base below":     {with(base("resources: [../b]"), "b/kustomization.yaml", "bases: ['ssh://git@example.com/a']"), Problem{Code: remote, File: "b/kustomization.yaml", Field: "bases", Name: "ssh://example.com/a"}},
		"chart":                 {base("helmCharts:\n- {name: redis, repo: 'https://example.com'}"), Problem{Code: helmChart, Field: "helmCharts", Name: "redis"}},
		"old chart":             {base("helmChartInflationGenerator:\n- {chartName: redis}"), Problem{Code: helmChart, Field: "helmChartInflationGenerator", Name: "redis"}},
		"chart as generator":    {base("generators:\n- |-\n  apiVersion: builtin\n  kind: HelmChartInflationGenerator\n  metadata: {name: x}\n  name: redis"), Problem{Code: helmChart, Field: "generators", Name: "HelmChartInflationGenerator"}},
		"exec function":         {with(base("generators: [f.yaml]"), "app/f.yaml", function+"exec: {path: ./run.sh}\n"), Problem{Code: "function", Field: "generators", Name: "Maker", Runs: "exec"}},
		"container function":    {with(base("resources: [web.yaml]\ntransformers: [f.yaml]"), "app/f.yaml", function+"container: {image: example.com/x}\n"), Problem{Code: "function", Field: "transformers", Name: "Maker", Runs: "container"}},
		"function in a folder":  {with(base("resources: [web.yaml]\nvalidators: [../f]"), "f/kustomization.yaml", "resources: [f.yaml]", "f/f.yaml", function+"starlark: {path: x.star}\n"), Problem{Code: "function", Field: "validators", Name: "Maker", Runs: "starlark"}},
		"plugin":                {with(base("generators: [f.yaml]"), "app/f.yaml", "apiVersion: example.com/v1\nkind: Maker\nmetadata: {name: x}\n"), Problem{Code: "function", Field: "generators", Name: "Maker", Runs: "plugin"}},
		"missing file":          {base("configMapGenerator:\n- {name: a, files: [gone.txt]}"), Problem{Code: missing, Field: "configMapGenerator", Name: "a"}},
		"value as file":         {base("secretGenerator:\n- {name: a, files: [password=canary]}"), Problem{Code: missing, Field: "secretGenerator", Name: "a"}},
		"value as env":          {base("secretGenerator:\n- {name: a, envs: [PASSWORD=canary]}"), Problem{Code: missing, Field: "secretGenerator", Name: "a"}},
		"value as the old env":  {base("configMapGenerator:\n- {name: a, env: 'https://canary@example.com'}"), Problem{Code: remote, Field: "configMapGenerator", Name: "a"}},
		"value alone":           {base("secretGenerator:\n- {name: a, files: [canary]}"), Problem{Code: missing, Field: "secretGenerator", Name: "a"}},
		"login with a slash":    {base("resources: ['https://me:pa/canary@example.com/x']"), Problem{Code: remote, Field: "resources"}},
		"login with a hash":     {base("resources: ['https://me:canary#x@example.com/x']"), Problem{Code: remote, Field: "resources"}},
		"login with a question": {base("resources: ['https://me:canary?x@example.com/x']"), Problem{Code: remote, Field: "resources"}},
		"remote as a text":      {base("generators: [\"github.com/org/repo\\n\"]"), Problem{Code: remote, Field: "generators"}},
		"unknown field":         {base("resources: [web.yaml]\nresourcez: [canary]"), Problem{Code: unknown, Name: "resourcez"}},
		"bad yaml":              {base("namespace: x\nresources: [canary\n"), Problem{Code: malformed, Line: 2}},
		"other version":         {base("apiVersion: v1\nkind: Kustomization\n"), Problem{Code: version}},
		"patch without object":  {base("resources: [web.yaml]\nnamespace: x\npatches:\n- patch: '{apiversion: v1, apiVersion: v1, kind: Service, metadata: {name: canary}}'"), Problem{Code: noTarget, Field: "patches"}},
		"patch below":           {with(base("resources: [../b]\nnamespace: x"), "b/web.yaml", deployment, "b/kustomization.yaml", "resources: [web.yaml]\npatches:\n- path: p.yaml", "b/p.yaml", service), Problem{Code: noTarget, File: "b/kustomization.yaml", Field: "patches", Name: "p.yaml"}},
		"object twice":          {with(base("resources: [web.yaml, b.yaml]"), "app/b.yaml", deployment), Problem{Code: duplicate, Field: "resources", Index: 1, Name: "b.yaml"}},
		"component alone":       {base("apiVersion: kustomize.config.k8s.io/v1alpha1\nkind: Component\nnamespace: x"), Problem{Code: wrongKind}},
	} {
		t.Run(name, func(t *testing.T) {
			dir := folderOf(t, c.files)
			if c.want.File == "" {
				c.want.File = "app/kustomization.yaml"
			}
			for _, what := range []string{askResult, askSteps} {
				out, text := do(t, dir, request{Do: what, Path: "app"})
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
			out, _ := do(t, dir, request{Do: askResult, Path: "app"})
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
	if out, _ := do(t, dir, request{Do: askResult, Path: "."}); len(out.Problems) != 1 || out.Problems[0].Code != outside {
		t.Errorf("%+v", out)
	}
	if out, _ := do(t, dir, request{Do: askResult, Path: "current"}); len(out.Problems) != 0 || len(out.Objects) != 3 {
		t.Errorf("%+v", out)
	}
	if out, _ := do(t, dir, request{Do: askResult, Path: "../" + filepath.Base(away)}); len(out.Problems) != 1 || out.Problems[0].Code != outside {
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
	out, _ := do(t, folderOf(t, shop()), request{Do: askResult, Path: "overlays/eu"})
	want := "Secret/production/big-login-eu*@base/kustomization.yaml Service/production/big-web-eu@base/service.yaml Deployment/production/big-web-eu@base/deployment.yaml Ingress/production/big-web-eu@overlays/production/ingress.yaml"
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
	for _, asked := range []request{
		{Do: askScan}, {Do: askResult, Path: "base"}, {Do: askSteps, Path: "base"}, {Do: askSteps, Path: "overlays/other"}, {Do: askSteps, Path: "overlays/plain"},
		{Do: askCompare, Path: "base", To: "overlays/other"}, {Do: askCompare, Path: "overlays/plain", To: "overlays/other"},
		{Do: askObject, Path: "base", Object: Object{APIVersion: "v1", Kind: "Secret", Name: "login"}},
		{Do: askObject, Path: "base", Object: Object{APIVersion: "apps/v1", Kind: "Deployment", Name: "web"}},
		{Do: askObject, Path: "overlays/plain", Object: Object{APIVersion: "v1", Kind: "Secret", Name: "login"}},
	} {
		out, text := do(t, dir, asked)
		if len(out.Problems) != 0 || asked.Do == askObject && (out.Object == nil || !strings.Contains(out.Object.Text, "name: login")) {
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
	out, _ := do(t, dir, request{Do: askSteps, Path: name})
	var lines []string
	for _, s := range out.Steps {
		line := fmt.Sprintf("%s[%d] %s: %s", s.Field, s.Index, s.Name, s.State)
		if s.With != nil {
			line += fmt.Sprintf(" %s[%d]", s.With.Field, s.With.Index)
		}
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
sortOptions: {order: fifo}
`,
	})
	want := `resources[0] ../base: changes +2 -0
resources[1] service.yaml: changes +1 -0
configMapGenerator[0] page: changes ConfigMap/page data.a:<nil>><nil> Deployment/web renamed
patches[0] Deployment/gone: nothing
patches[1] Deployment/web: changes Deployment/web spec.replicas:1>3
namePrefix[0] a-: changes ConfigMap/a-page<page metadata.name:page>a-page Service/a-web<web metadata.name:web>a-web Deployment/a-web<web metadata.name:web>a-web spec.template.spec.containers[web].envFrom[0].configMapRef.name:page>a-page
images[0] nginx: changes Deployment/a-web spec.template.spec.containers[web].image:nginx:1.27>nginx:1.28
images[1] redis: nothing
sortOptions[0] : changes`
	if got := stepsOf(t, dir, "app"); got != want {
		t.Errorf("got\n%s", got)
	}
}

// The last step has to be the kustomization itself, whatever order the entries were taken in.
func TestTheStepsEndAtTheResult(t *testing.T) {
	at, err := openFolder(t.Context(), folderOf(t, shop()))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = at.root.Close() }()
	s := &session{at}
	for _, name := range []string{"base", "overlays/staging", "overlays/production", "overlays/eu"} {
		var out made
		k, _, err := s.open(t.Context(), name, &out)
		if err != nil {
			t.Fatal(err)
		}
		whole, err := s.render(t.Context(), name, task{Keep: true, Digests: true}, &out)
		if err != nil || len(whole.Digests) == 0 {
			t.Fatal(whole, err)
		}
		marks, _ := s.process(t.Context(), task{Do: doMark, Path: name, Upto: len(k.Entries)})
		last, err := s.process(t.Context(), task{Do: doRender, Path: name, Upto: len(k.Entries), Marks: marks.Marks, Differ: true, Before: whole.Kept, Left: maxFields})
		if err != nil || !last.Answer.Change.empty() || last.Answer.Change.Same != len(whole.Digests) {
			t.Errorf("%s: %+v %v", name, last, err)
		}
	}
}

func TestTwoOverlaysAreComparedByWhatTheyAreMadeFrom(t *testing.T) {
	out, text := do(t, folderOf(t, shop()), request{Do: askCompare, Path: "overlays/staging", To: "overlays/production"})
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
	if same, _ := do(t, folderOf(t, shop()), request{Do: askCompare, Path: "base", To: "base"}); !same.Change.empty() || same.Change.Same != 3 || same.Change.SamePlaced != 0 {
		t.Errorf("%+v", same.Change)
	}
}

func TestOneBrokenKustomizationDoesNotHideTheOthers(t *testing.T) {
	files := shop()
	files["base/kustomization.yaml"] += "helmCharts:\n- {name: redis}\n"
	files["other/kustomization.yaml"] = "namespace: x\n"
	out, _ := do(t, folderOf(t, files), request{Do: askScan})
	for _, k := range out.Kustomizations {
		if broken := k.Path != "other" && k.Role != "component"; k.Broken != broken || (len(k.Problems) != 0) != (k.Path == "base") {
			t.Errorf("%+v", k)
		}
	}
	if len(out.Kustomizations) != 6 {
		t.Errorf("%+v", out)
	}
}

func deployments(names ...string) string {
	var out strings.Builder
	for i, name := range names {
		fmt.Fprintf(&out, "---\napiVersion: apps/v1\nkind: Deployment\nmetadata: {name: %s}\nspec: {template: {spec: {containers: [{name: c, image: 'nginx:%d'}]}}}\n", name, i+1)
	}
	return out.String()
}

// told is a change in short.
func told(c *Change) string {
	if c == nil {
		return "none"
	}
	out := fmt.Sprintf("same %d", c.Same)
	for _, o := range c.Added {
		out += " +" + o.Name
	}
	for _, o := range c.Removed {
		out += " -" + o.Name
	}
	for _, o := range c.Changed {
		out += " " + o.Name
		if o.Was != nil {
			out += "<" + o.Was.Name
		}
		out += fmt.Sprintf("(%d)", len(o.Fields))
	}
	for _, o := range c.Unknown {
		out += " ?" + o.Name + ":" + o.Side
	}
	if c.Order {
		out += " order"
	}
	return out
}

func TestAnObjectIsComparedWithItself(t *testing.T) {
	patch := func(name string) string {
		return "- patch: |\n    apiVersion: apps/v1\n    kind: Deployment\n    metadata: {name: " + name + "}\n    $patch: delete\n"
	}
	for name, c := range map[string]struct {
		files map[string]string
		want  string
	}{
		"one of a file is gone": {map[string]string{
			"base/kustomization.yaml": "resources: [all.yaml]", "base/all.yaml": deployments("one", "two", "three"),
			"a/kustomization.yaml": "resources: [../base]\nnamePrefix: dev-\n", "b/kustomization.yaml": "resources: [../base]\nnamePrefix: prod-\npatches:\n" + patch("one"),
		}, "same 0 -dev-one prod-three<dev-three(1) prod-two<dev-two(1)"},
		"a list": {map[string]string{
			"base/kustomization.yaml": "resources: [all.yaml]", "base/all.yaml": "apiVersion: v1\nkind: List\nitems:\n- {apiVersion: v1, kind: Service, metadata: {name: one}}\n- {apiVersion: v1, kind: Service, metadata: {name: two}}\n",
			"a/kustomization.yaml": "resources: [../base]\nnamePrefix: dev-\n", "b/kustomization.yaml": "resources: [../base]\n",
		}, "same 0 one<dev-one(1) two<dev-two(1)"},
		"names that change places": {map[string]string{
			"base/kustomization.yaml": "resources: [all.yaml]", "base/all.yaml": deployments("one", "two"),
			"a/kustomization.yaml": "resources: [../base]\n",
			"b/kustomization.yaml": "resources: [../base]\npatches:\n- {target: {name: one}, options: {allowNameChange: true}, patch: '[{\"op\":\"replace\",\"path\":\"/metadata/name\",\"value\":\"old\"}]'}\n- {target: {name: two}, options: {allowNameChange: true}, patch: '[{\"op\":\"replace\",\"path\":\"/metadata/name\",\"value\":\"one\"}]'}\n",
		}, "same 0 old<one(1) one<two(1)"},
		"a base used twice": {map[string]string{
			"base/kustomization.yaml": "resources: [web.yaml]", "base/web.yaml": deployments("web"),
			"x/kustomization.yaml": "resources: [../base]\nnamePrefix: x-\n", "y/kustomization.yaml": "resources: [../base]\nnamePrefix: y-\n",
			"a/kustomization.yaml": "resources: [../x, ../y]\n", "b/kustomization.yaml": "resources: [../y, ../x]\nnameSuffix: -b\n",
		}, "same 0 x-web-b<x-web(1) y-web-b<y-web(1)"},
		"two files with one name": {map[string]string{
			"one/kustomization.yaml": "resources: [web.yaml]\nnamePrefix: x-", "one/web.yaml": deployments("web"), "two/kustomization.yaml": "resources: [web.yaml]\nnamePrefix: y-", "two/web.yaml": deployments("web"),
			"a/kustomization.yaml": "resources: [../one, ../two]\n", "b/kustomization.yaml": "resources: [../two]\nnameSuffix: -b\n",
		}, "same 0 -x-web y-web-b<y-web(1)"},
		"two files by another way": {map[string]string{
			"one/kustomization.yaml": "resources: [web.yaml]\nnamePrefix: x-", "one/web.yaml": deployments("web"), "two/kustomization.yaml": "resources: [web.yaml]\nnamePrefix: y-", "two/web.yaml": deployments("web"),
			"m/kustomization.yaml": "resources: [../one]\nnamePrefix: m-\n", "n/kustomization.yaml": "resources: [../one]\nnamePrefix: n-\n",
			"a/kustomization.yaml": "resources: [../m, ../two]\n", "b/kustomization.yaml": "resources: [../two, ../n]\n",
		}, "same 1 n-x-web<m-x-web(1)"},
		"a file that is a patch too": {map[string]string{
			"base/kustomization.yaml": "resources: [one.yaml, two.yaml]", "base/one.yaml": deployments("one"), "base/two.yaml": deployments("two"),
			"a/kustomization.yaml": "resources: [../base]\n", "b/kustomization.yaml": "resources: [../base]\nnamePrefix: b-\npatches:\n- {path: two.yaml, target: {name: one}}\n", "b/two.yaml": deployments("two"),
		}, "same 0 b-one<one(1) b-two<two(1)"},
		"nobody knows": {map[string]string{
			"one/kustomization.yaml": "resources: [web.yaml]\nnamePrefix: x-", "one/web.yaml": deployments("web"), "two/kustomization.yaml": "resources: [web.yaml]\nnamePrefix: y-", "two/web.yaml": deployments("web"),
			"three/kustomization.yaml": "resources: [web.yaml]\nnamePrefix: z-", "three/web.yaml": deployments("web"),
			"a/kustomization.yaml": "resources: [../one, ../two]\n", "b/kustomization.yaml": "resources: [../three]\n",
		}, "same 0 ?z-web:after ?x-web:before ?y-web:before"},
		"a patch takes the mark": {map[string]string{
			"base/kustomization.yaml": "resources: [all.yaml]", "base/all.yaml": deployments("one", "two"),
			"a/kustomization.yaml": "resources: [../base]\n", "b/kustomization.yaml": "resources: [../base]\nnamePrefix: b-\npatches:\n- patch: |\n    apiVersion: apps/v1\n    kind: Deployment\n    metadata: {name: one, annotations: null}\n",
		}, "same 0 b-two<two(1) ?b-one:after ?one:before"},
	} {
		t.Run(name, func(t *testing.T) {
			if out, text := do(t, folderOf(t, c.files), request{Do: askCompare, Path: "a", To: "b"}); told(out.Change) != c.want {
				t.Errorf("%s\n%s", told(out.Change), text)
			}
		})
	}
}

func TestAnotherOrderIsNoOtherObject(t *testing.T) {
	out, _ := do(t, folderOf(t, map[string]string{"kustomization.yaml": "resources: [all.yaml]\nsortOptions: {order: fifo}\n", "all.yaml": deployments("web", "api")}), request{Do: askSteps, Path: "."})
	if len(out.Steps) != 2 || out.Steps[1].State != stepChanges || told(&out.Steps[1].Change) != "same 2 order" {
		t.Errorf("%+v", out)
	}
}

func TestANameThatLooksGeneratedIsItsOwn(t *testing.T) {
	const written = "kb2dtgh5mk"
	dir := folderOf(t, map[string]string{
		"kustomization.yaml": "resources: [all.yaml, a.yaml, b.yaml]\nconfigMapGenerator:\n- {name: page, literals: [a=b]}\n", "all.yaml": deployments("web", "web-"+written),
		"a.yaml": "apiVersion: v1\nkind: Secret\nmetadata: {name: login-" + written + "}\ndata: {one: YQ==}\n", "b.yaml": "apiVersion: v1\nkind: Secret\nmetadata: {name: login-2456789bcd}\ndata: {two: YQ==}\n",
	})
	out, text := do(t, dir, request{Do: askResult, Path: "."})
	want := "ConfigMap//page*@kustomization.yaml Secret//login-<hidden>@b.yaml Secret//login-<hidden>@a.yaml Deployment//web@all.yaml Deployment//web-" + written + "@all.yaml"
	if objectsOf(out.Objects) != want {
		t.Errorf("%s\n%s", objectsOf(out.Objects), text)
	}
	open := func(o Object) (string, string) {
		out, text := do(t, dir, request{Do: askObject, Path: ".", Object: o})
		if out.Object == nil {
			return "", string(out.Problems[0].Code)
		}
		return text, ""
	}
	if text, _ := open(Object{APIVersion: "apps/v1", Kind: "Deployment", Name: "web-" + written}); !strings.Contains(text, "nginx:2") {
		t.Error(text)
	}
	secret := Object{APIVersion: "v1", Kind: "Secret", Name: "login-<hidden>"}
	if _, why := open(secret); why != string(ambiguous) {
		t.Error(why)
	}
	secret.File = "b.yaml"
	if text, _ := open(secret); !strings.Contains(text, "two: ") {
		t.Error(text)
	}
}

func TestTwoOfOneHiddenNameInOneFileAreToldApart(t *testing.T) {
	const secrets = "apiVersion: v1\nkind: Secret\nmetadata: {name: login-2456789bcd}\ndata: {one: YQ==}\n---\napiVersion: v1\nkind: Secret\nmetadata: {name: login-kb2dtgh5mk}\ndata: {%s: YQ==}\n"
	dir := folderOf(t, map[string]string{
		"a/kustomization.yaml": "resources: [all.yaml]\n", "a/all.yaml": fmt.Sprintf(secrets, "two"),
		"b/kustomization.yaml": "resources: [../a]\nnamespace: b\npatches:\n- target: {kind: Secret, name: login-kb2dtgh5mk}\n  patch: '[{\"op\": \"add\", \"path\": \"/data/three\", \"value\": \"YQ==\"}]'\n",
	})
	out, _ := do(t, dir, request{Do: askResult, Path: "a"})
	if len(out.Objects) != 2 || out.Objects[0].At != 1 || out.Objects[1].At != 2 {
		t.Fatalf("%+v", out.Objects)
	}
	for i, want := range []string{"one: ", "two: "} {
		if one, text := do(t, dir, request{Do: askObject, Path: "a", Object: out.Objects[i]}); one.Object == nil || !strings.Contains(text, want) {
			t.Error(text)
		}
	}
	// Each side says which one it is there.
	compared, text := do(t, dir, request{Do: askCompare, Path: "a", To: "b"})
	if compared.Change == nil || len(compared.Change.Changed) != 2 {
		t.Fatal(text)
	}
	for _, c := range compared.Change.Changed {
		if c.Was == nil || c.At == 0 || c.Was.At != c.At {
			t.Errorf("%+v", c)
		}
	}
}

// A mark that a patch carries would say that its target is another object.
func TestAPatchCarriesNoMark(t *testing.T) {
	dir := folderOf(t, map[string]string{
		"kustomization.yaml": "resources: [one.yaml, two.yaml]\npatches:\n- {path: two.yaml, target: {name: one}}\n", "one.yaml": deployments("one"), "two.yaml": deployments("two"),
	})
	out, text := do(t, dir, request{Do: askResult, Path: "."})
	if objectsOf(out.Objects) != "Deployment//one@one.yaml Deployment//two@" {
		t.Errorf("%s\n%s", objectsOf(out.Objects), text)
	}
}

func TestAnEntryThatNeedsAnotherSaysSo(t *testing.T) {
	thing := "apiVersion: example.com/v1\nkind: Thing\nmetadata: {name: x}\nspec: {picture: 'nginx:1', host: $(HOST)}\n"
	dir := folderOf(t, map[string]string{
		"x.yaml": thing, "web.yaml": service, "c.yaml": "images: [{path: spec/picture, kind: Thing}]\nvarReference: [{path: spec/host, kind: Thing}]\n",
		"unused.yaml": "images: [{path: spec/other, kind: Thing}]\n",
		"kustomization.yaml": `resources: [x.yaml, web.yaml]
configurations: [unused.yaml, c.yaml]
images:
- {name: nginx, newTag: "2"}
- {name: gone, newTag: "2"}
vars:
- {name: HOST, objref: {apiVersion: v1, kind: Service, name: web}}
`,
	})
	want := `resources[0] x.yaml: changes +1 -0
resources[1] web.yaml: changes +1 -0
configurations[0] unused.yaml: nothing
configurations[1] c.yaml: with images[0]
images[0] nginx: changes Thing/x spec.picture:<nil>><nil>
images[1] gone: nothing
vars[0] HOST: changes Thing/x spec.host:<nil>><nil>`
	if got := stepsOf(t, dir, "."); got != want {
		t.Errorf("got\n%s", got)
	}
}

// The order is the one of kubectl apply -k: that a file says the same order changes nothing.
func TestTheOrderIsThatOfKubectl(t *testing.T) {
	dir := folderOf(t, map[string]string{
		"a/kustomization.yaml": "resources: [../x/web.yaml]", "x/web.yaml": service,
		"b/kustomization.yaml": "resources: [web.yaml, s.yaml, n.yaml]\nsortOptions: {order: legacy}\n", "b/web.yaml": deployment, "b/s.yaml": service, "b/n.yaml": "apiVersion: v1\nkind: Namespace\nmetadata: {name: n}\n",
	})
	out, _ := do(t, dir, request{Do: askResult, Path: "b"})
	if got := objectsOf(out.Objects); got != "Namespace//n@b/n.yaml Service//web@b/s.yaml Deployment//web@b/web.yaml" {
		t.Error(got)
	}
	if got := stepsOf(t, dir, "b"); !strings.HasSuffix(got, "sortOptions[0] : nothing") {
		t.Error(got)
	}
}

func TestOneEntryIsExplainedAlone(t *testing.T) {
	files := shop()
	files["late/kustomization.yaml"] = "resources: [../base]\nnamespace: x\nimages: [{name: gone, newTag: '1'}]\nreplicas: [{name: web, count: 3}]\n"
	dir := folderOf(t, files)
	listed, _ := do(t, dir, request{Do: askEntries, Path: "late"})
	all, _ := do(t, dir, request{Do: askSteps, Path: "late"})
	if len(listed.Entries) != 4 || len(all.Steps) != 4 || len(listed.Steps) != 0 {
		t.Fatalf("%+v %+v", listed, all)
	}
	for i, e := range listed.Entries {
		one, text := do(t, dir, request{Do: askSteps, Path: "late", Step: &e})
		if len(one.Steps) != 1 || !reflect.DeepEqual(one.Steps[0], all.Steps[i]) {
			t.Errorf("%+v\n%s", all.Steps[i], text)
		}
	}
	if gone, _ := do(t, dir, request{Do: askSteps, Path: "late", Step: &Entry{Field: "images", Index: 7}}); len(gone.Problems) != 1 || gone.Problems[0].Code != missing {
		t.Errorf("%+v", gone)
	}
}

// The library writes some texts in a list so that it cannot read them again.
func TestAScriptInAListKeepsItsMark(t *testing.T) {
	dir := folderOf(t, map[string]string{"kustomization.yaml": "resources: [job.yaml]\n", "job.yaml": "apiVersion: batch/v1\nkind: Job\nmetadata: {name: n}\nspec:\n  template:\n    spec:\n      containers:\n      - name: c\n        command:\n        - \"\\n  first\\nsecond: [\\n\"\n"})
	if out, text := do(t, dir, request{Do: askResult, Path: "."}); objectsOf(out.Objects) != "Job//n@job.yaml" {
		t.Error(text)
	}
}

func TestASuffixIsNoDigest(t *testing.T) {
	dir := folderOf(t, map[string]string{"web.yaml": deployment, "kustomization.yaml": "resources: [web.yaml]\nnameSuffix: -kb2dtgh5mk\nconfigMapGenerator:\n- {name: page, literals: [a=b]}\n"})
	if out, _ := do(t, dir, request{Do: askResult, Path: "."}); objectsOf(out.Objects) != "ConfigMap//page-kb2dtgh5mk*@kustomization.yaml Deployment//web-kb2dtgh5mk@web.yaml" {
		t.Error(objectsOf(out.Objects))
	}
}

func TestAFolderHasOneName(t *testing.T) {
	dir := folderOf(t, map[string]string{"base/web.yaml": deployment, "base/kustomization.yaml": "resources: [web.yaml]\n", "app/kustomization.yaml": "resources: [../BASE]\n"})
	if _, err := os.Stat(filepath.Join(dir, "BASE")); err != nil {
		t.Skip("two spellings are two names here")
	}
	if out, text := do(t, dir, request{Do: askScan}); len(out.Kustomizations) != 2 || out.Kustomizations[0].Uses[0].Path != "base" {
		t.Error(text)
	}
}

func TestALabelIsToldUnlessItSpeaksOfASecret(t *testing.T) {
	dir := folderOf(t, map[string]string{
		"a/kustomization.yaml": "resources: [all.yaml]\ncommonLabels: {team: checkout, api-token: hunter, pin: '839201', build: a1b2c3d4e5}\n", "a/all.yaml": deployments("web"),
		"b/kustomization.yaml": "resources: [../a]\ncommonLabels: {team: payments, api-token: other}\n",
	})
	_, text := do(t, dir, request{Do: askObject, Path: "a", Object: Object{APIVersion: "apps/v1", Kind: "Deployment", Name: "web"}})
	if !strings.Contains(text, "team: checkout") || strings.Contains(text, "hunter") || strings.Contains(text, "839201") || strings.Contains(text, "a1b2c3d4e5") {
		t.Error(text)
	}
	if _, text = do(t, dir, request{Do: askCompare, Path: "a", To: "b"}); !strings.Contains(text, `"from":"checkout"`) || !strings.Contains(text, `"to":"payments"`) || strings.Contains(text, "hunter") {
		t.Error(text)
	}
}
