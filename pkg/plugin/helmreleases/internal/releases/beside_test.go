package releases

import (
	"fmt"
	"maps"
	"slices"
	"strings"
	"testing"

	v1 "k8s.io/api/core/v1"
)

// appOf is a release as most charts make one: names with that of the release in them, and references from one object to another.
func appOf(name, namespace, more string) map[string]any {
	return map[string]any{"manifest": fmt.Sprintf(`apiVersion: v1
kind: ServiceAccount
metadata: {name: %[1]s-web, namespace: %[2]s}
---
apiVersion: v1
kind: ConfigMap
metadata: {name: %[1]s-web-conf}
data: {name: x}
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: %[1]s-web, labels: {app.kubernetes.io/instance: %[1]s}}
spec:
  replicas: 2
  selector: {matchLabels: {app.kubernetes.io/instance: %[1]s}}
  template:
    metadata: {labels: {app.kubernetes.io/instance: %[1]s}}
    spec:
      serviceAccountName: %[1]s-web
      containers: [{name: web, image: "web:1", envFrom: [{configMapRef: {name: %[1]s-web-conf}}]}]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: %[1]s-web}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: reader}
subjects: [{kind: ServiceAccount, name: %[1]s-web, namespace: %[2]s}]
%[3]s`, name, namespace, more)}
}

// ownNames is how many the last comparison counted.
var ownNames int

// valuesBeside are the values that differ.
func valuesBeside(t *testing.T, one, other Key, left, right map[string]any) (out []string) {
	t.Helper()
	for _, field := range beside(t, one, other, left, right).Values.Fields {
		out = append(out, field.Path)
	}
	return out
}

func beside(t *testing.T, one, other Key, left, right map[string]any) Comparison {
	t.Helper()
	at := func(k Key, body map[string]any) One {
		body = maps.Clone(body)
		body["name"], body["namespace"] = k.Name, k.Namespace
		secret := stored(t, 1, body)
		secret.Name, secret.Namespace = "sh.helm.release.v1."+k.Name+".v1", k.Namespace
		secret.Labels["name"] = k.Name
		return One{In: &Stores{Reader: serve(t, secret), second: serve(t, []v1.Secret{}...)}, Key: k, Revision: 1}
	}
	got, err := Beside(t.Context(), t.Context(), at(one, left), at(other, right))
	if err != nil {
		t.Fatal(err)
	}
	if got.ManifestProblem != "" || got.ValuesProblem != "" || got.From.Name != one.Name || got.To.Name != other.Name {
		t.Fatalf("not read whole: %+v", got)
	}
	return got
}

func besides(t *testing.T, one, other Key, left, right map[string]any) string {
	t.Helper()
	got := beside(t, one, other, left, right)
	ownNames = got.Own.Count
	// Whatever a person reads in a column stands word for word in the manifest of its release, also of what is only a name.
	texts := func(body map[string]any) string { text, _ := body["manifest"].(string); return text }
	for _, o := range slices.Concat(got.Objects, got.Own.Objects) {
		if o.Was != "" && !strings.Contains(texts(left), o.Was) {
			t.Errorf("%s was not called %s", o.Name, o.Was)
		}
		for _, f := range o.Fields {
			if !f.Hidden && (!strings.Contains(texts(left), f.From) || !strings.Contains(texts(right), f.To)) {
				t.Errorf("%s %s: %q and %q are not what the releases say", o.Name, f.Path, f.From, f.To)
			}
		}
	}
	var out []string
	for _, o := range got.Objects {
		line := o.Change + " " + o.Kind + "/" + o.Name
		if words := fieldWords(o.FieldList); words != "" {
			line += ": " + strings.ReplaceAll(words, "\n", ", ")
		}
		out = append(out, line)
	}
	slices.Sort(out)
	return strings.Join(out, "; ")
}

func TestTheOwnNamesOfTwoReleasesAreNoDifference(t *testing.T) {
	stg, prod := Key{Namespace: "pay", Name: "stg"}, Key{Namespace: "shop", Name: "prod"}
	const extra = "---\napiVersion: v1\nkind: ConfigMap\nmetadata: {name: extra}\ndata: {owner: %s}\n"
	account := func(name string) string {
		return "---\napiVersion: v1\nkind: Pod\nmetadata: {name: p}\nspec: {serviceAccountName: " + name + ", nodeName: n}\n"
	}
	for name, c := range map[string]struct {
		one, other  Key
		left, right map[string]any
		want        string
	}{
		"other names, other namespace":   {stg, prod, appOf("stg", "pay", ""), appOf("prod", "shop", ""), ""},
		"the same names in two clusters": {prod, prod, appOf("prod", "shop", ""), appOf("prod", "shop", ""), ""},
		// Most charts leave out their own name where the release has it already.
		"a release that is named as its chart": {Key{Namespace: "pay", Name: "edge"}, prod, map[string]any{"manifest": strings.ReplaceAll(appOf("edge", "pay", "")["manifest"].(string), "edge-web", "edge")}, map[string]any{"manifest": strings.ReplaceAll(appOf("prod", "shop", "")["manifest"].(string), "prod-web", "prod-edge")}, ""},
		// A program reads the text of a ConfigMap. Nobody knows whether a name in it is that of the release.
		"a name in a text stays a difference": {stg, prod, appOf("stg", "pay", fmt.Sprintf(extra, "stg")), appOf("prod", "shop", fmt.Sprintf(extra, "prod")), "differs ConfigMap/extra: data.owner differs hidden"},
		"only here":                           {stg, prod, appOf("stg", "pay", fmt.Sprintf(extra, "x")), appOf("prod", "shop", ""), "removed ConfigMap/extra"},
		// What one says and the other does not is told as it is stored, and not under the name that it would have there.
		"another reference is told as it stands": {stg, prod, appOf("stg", "pay", account("stg-web")), appOf("prod", "shop", account("other")), "differs Pod/p: spec.serviceAccountName differs stg-web>other"},
	} {
		t.Run(name, func(t *testing.T) {
			if got := besides(t, c.one, c.other, c.left, c.right); got != c.want {
				t.Errorf("got  %s\nwant %s", got, c.want)
			}
		})
	}
}

// The name of an object in one release can be that of an unlike one in the other. Neither may be lost.
func TestNoObjectIsLostWhereNamesCross(t *testing.T) {
	object := func(name string) string {
		return "---\napiVersion: v1\nkind: ConfigMap\nmetadata: {name: " + name + "}\ndata: {a: b}\n"
	}
	left := map[string]any{"manifest": object("web") + object("shop") + object("shop-x")}
	right := map[string]any{"manifest": object("shop") + object("shop-x") + object("only")}
	got := besides(t, Key{Namespace: "a", Name: "web"}, Key{Namespace: "b", Name: "shop"}, left, right)
	if n := strings.Count(got, "removed ") - strings.Count(got, "added "); n != 0 {
		t.Errorf("one side has %d more: %s", n, got)
	}
	if !strings.Contains(got, "added ConfigMap/only") {
		t.Error(got)
	}
}

// The name of a namespace is often that of a storage class, a node pool or a stage too. It is no own name there.
func TestOnlyThePlacesOfAnOwnNameAreNoDifference(t *testing.T) {
	blue, green := Key{Namespace: "staging", Name: "blue"}, Key{Namespace: "production", Name: "green"}
	const pod = "apiVersion: v1\nkind: Pod\nmetadata: {name: p}\nspec: {%s}\n"
	for text, own := range map[string]bool{
		fmt.Sprintf(pod, "volumes: [{name: v, secret: {secretName: %[1]s}}]"):                                 false,
		fmt.Sprintf(pod, "nodeSelector: {pool: %[1]s}"):                                                       false,
		fmt.Sprintf(pod, "priorityClassName: %[1]s"):                                                          false,
		fmt.Sprintf(pod, "containers: [{name: c, image: %[1]s}]"):                                             false,
		fmt.Sprintf(pod, "containers: [{name: c, env: [{name: STAGE, value: %[1]s}]}]"):                       false,
		fmt.Sprintf(pod, "serviceAccountName: %[1]s"):                                                         false,
		"apiVersion: v1\nkind: PersistentVolumeClaim\nmetadata: {name: p}\nspec: {storageClassName: %[1]s}\n": false,
		"apiVersion: v1\nkind: Service\nmetadata: {name: p}\nspec: {selector: {app: %[1]s}}\n":                true, // A label, and only by the name of the release.
		// Nobody knows this kind, or this field of a kind that is known.
		"apiVersion: lab.test/v1\nkind: Invented\nmetadata: {name: p}\nspec: {instance: %[1]s, serviceAccountName: %[1]s}\n":                   false,
		"apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: p}\nspec: {invented: %[1]s}\n":                                                false,
		"apiVersion: lab.test/v1\nkind: Invented\nmetadata: {name: %[1]s, labels: {app.kubernetes.io/instance: %[1]s}}\n":                      true,
		"apiVersion: v1\nkind: Secret\nmetadata: {name: %[1]s}\n---\n" + fmt.Sprintf(pod, "volumes: [{name: v, secret: {secretName: %[1]s}}]"): true,
		// Another kind has the name.
		"apiVersion: v1\nkind: ConfigMap\nmetadata: {name: %[1]s}\n---\n" + fmt.Sprintf(pod, "volumes: [{name: v, secret: {secretName: %[1]s}}]"): false,
	} {
		for _, names := range [][2]string{{"staging", "production"}, {"blue", "green"}} {
			if own && names[0] != "blue" {
				continue
			}
			left, right := map[string]any{"manifest": fmt.Sprintf(text, names[0])}, map[string]any{"manifest": fmt.Sprintf(text, names[1])}
			if got := besides(t, blue, green, left, right); (got == "") != own || own != (ownNames > 0) && own {
				t.Errorf("%s and %s in\n%s%q, %d own names", names[0], names[1], text, got, ownNames)
			}
		}
	}
	if got := besides(t, Key{Namespace: "pay", Name: "stg"}, Key{Namespace: "shop", Name: "prod"}, appOf("stg", "pay", ""), appOf("prod", "shop", "")); got != "" || ownNames != 12 {
		t.Errorf("%d own names, and %q", ownNames, got)
	}
}

// A value that a person sets to what the chart has anyway changes nothing.
func TestAValueOfTheChartIsNoDifferenceToOneThatNobodySet(t *testing.T) {
	a, b := Key{Namespace: "pay", Name: "web"}, Key{Namespace: "shop", Name: "web"}
	of := func(defaults, values map[string]any) map[string]any {
		return map[string]any{"chart": map[string]any{"metadata": map[string]any{"name": "web", "version": "1.0.0"}, "values": defaults}, "config": values}
	}
	defaults := map[string]any{"replicas": 2, "image": map[string]any{"tag": "7", "pull": "Always"}, "hosts": []any{"a"}}
	for name, test := range map[string]struct {
		one, other map[string]any
		want       []string
	}{
		"set to the default":          {map[string]any{"replicas": 2, "image": map[string]any{"tag": "7"}, "hosts": []any{"a"}}, nil, nil},
		"set to something else":       {map[string]any{"replicas": 3, "image": map[string]any{"tag": "8", "pull": "Always"}}, nil, []string{"image.tag", "replicas"}},
		"the other one set another":   {map[string]any{"replicas": 2}, map[string]any{"replicas": 5}, []string{"replicas"}},
		"the other one took it away":  {map[string]any{"image": map[string]any{"tag": "7"}}, map[string]any{"image": nil}, []string{"image"}},
		"the chart has no such value": {map[string]any{"extra": 1}, nil, []string{"extra"}},
	} {
		for _, turned := range []bool{false, true} {
			if turned {
				test.one, test.other = test.other, test.one
			}
			got := valuesBeside(t, a, b, of(defaults, test.one), of(defaults, test.other))
			if !slices.Equal(got, test.want) {
				t.Errorf("%s: %q", name, got)
			}
		}
	}
	// Another version of the chart has another default.
	if got := valuesBeside(t, a, b, of(defaults, map[string]any{"replicas": 2}), of(map[string]any{"replicas": 1}, nil)); !slices.Equal(got, []string{"replicas"}) {
		t.Errorf("%q", got)
	}
}

// Most charts of one app name a container by the release, and the Secret that it reads too.
func TestEachColumnSaysWhatItsReleaseSays(t *testing.T) {
	app := func(name, container, image, secret string) map[string]any {
		return map[string]any{"manifest": fmt.Sprintf(`apiVersion: v1
kind: Secret
metadata: {name: %[1]s-sec}
---
apiVersion: v1
kind: Secret
metadata: {name: %[1]s-more}
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: %[1]s}
spec:
  template:
    spec:
      imagePullSecrets: [{name: %[4]s}]
      volumes: [{name: v, secret: {secretName: %[4]s}}, {name: %[1]s-own, configMap: {name: x}}]
      containers:
        - {name: %[2]s, image: "%[3]s", envFrom: [{secretRef: {name: %[4]s}}], env: [{name: A, valueFrom: {secretKeyRef: {name: %[4]s, key: k}}}]}
`, name, container, image, secret)}
	}
	a, b := Key{Namespace: "pay", Name: "production"}, Key{Namespace: "shop", Name: "staging"}
	// The container is one, by its own name. Only its image differs.
	got := besides(t, a, b, app("production", "production", "web:1", "production-sec"), app("staging", "staging", "web:2", "staging-sec"))
	if got != "differs Deployment/staging: spec.template.spec.containers[staging].image differs web:1>web:2" {
		t.Errorf("%q", got)
	}
	// A name that only begins like it is another one.
	got = besides(t, a, b, app("production", "production-a", "web:1", "production-sec"), app("staging", "staging-b", "web:1", "staging-sec"))
	if !strings.Contains(got, "containers[production-a]") || !strings.Contains(got, "containers[staging-b]") {
		t.Errorf("%q", got)
	}
	// One of them reads another Secret, and each column says its own.
	got = besides(t, a, b, app("production", "production", "web:1", "production-sec"), app("staging", "staging", "web:1", "staging-more"))
	if !strings.Contains(got, "production-sec>staging-more") {
		t.Errorf("%q", got)
	}
	// These containers are two, and nothing of one is told as of the other.
	got = besides(t, a, b, app("production", "one", "web:1", "production-sec"), app("staging", "two", "web:1", "staging-sec"))
	if !strings.Contains(got, "production-sec") || !strings.Contains(got, "staging-sec") {
		t.Errorf("%q", got)
	}
}

// Two releases of one chart have labels with their own names. These rows are told apart from what really differs, and lost nowhere.
func TestALabelThatDiffersByTheNameOfItsReleaseAloneIsNoDifference(t *testing.T) {
	app := func(name, namespace, version, tier string) map[string]any {
		return map[string]any{
			"manifest": fmt.Sprintf(`apiVersion: apps/v1
kind: Deployment
metadata: {name: %[1]s-podinfo, labels: {app.kubernetes.io/name: %[1]s-podinfo, app.kubernetes.io/version: "%[3]s", place: %[2]s, tier: %[4]s}}
spec:
  selector: {matchLabels: {app.kubernetes.io/name: %[1]s-podinfo}}
  template: {metadata: {labels: {app.kubernetes.io/name: %[1]s-podinfo}}, spec: {containers: [{name: podinfo, image: "podinfo:%[3]s", envFrom: [{secretRef: {name: %[1]s-sec}}]}]}}
`, name, namespace, version, tier),
			"hooks": []any{map[string]any{"name": name + "-test", "kind": "Pod", "events": []any{"test"}, "manifest": "apiVersion: v1\nkind: Pod\nmetadata: {name: " + name + "-test, annotations: {helm.sh/hook: test}}\nspec: {containers: [{name: x, image: 'x:1'}]}\n"}},
		}
	}
	a, b := Key{Namespace: "pay", Name: "ocitwo"}, Key{Namespace: "shop", Name: "ocithree"}
	got := beside(t, a, b, app("ocitwo", "pay", "6.9.0", "ocitwosome"), app("ocithree", "shop", "7.1.0", "ocithreesome"))
	if len(got.Objects) != 1 || got.Objects[0].Was != "ocitwo-podinfo" || got.Objects[0].Name != "ocithree-podinfo" {
		t.Fatalf("%+v", got.Objects)
	}
	// The namespace of a label, a word that only begins like the name, and the Secret that no release makes are differences.
	want := []string{"containers[podinfo].envFrom[0].secretRef.name", "containers[podinfo].image", "labels[app.kubernetes.io/version]", "labels.place", "labels.tier"}
	words := fieldWords(got.Objects[0].FieldList)
	for _, field := range want {
		if !strings.Contains(words, field) {
			t.Errorf("%s is missing in\n%s", field, words)
		}
	}
	if len(got.Objects[0].Fields) != len(want) || strings.Contains(words, "kubernetes.io/name") {
		t.Errorf("%s", words)
	}
	own := ""
	for _, o := range got.Own.Objects {
		own += o.Was + ">" + o.Name + "\n" + fieldWords(o.FieldList) + "\n"
	}
	for _, line := range []string{"ocitwo-podinfo>ocithree-podinfo", "matchLabels[app.kubernetes.io/name] differs ocitwo-podinfo>ocithree-podinfo", "template.metadata.labels[app.kubernetes.io/name] differs", "ocitwo-test>ocithree-test"} {
		if !strings.Contains(own, line) {
			t.Errorf("%s is missing in\n%s", line, own)
		}
	}
	if got.Own.Count != 5 {
		t.Errorf("%d own names:\n%s", got.Own.Count, own)
	}
	// Nothing of it is hidden: whoever opens the list reads both names.
	for _, o := range got.Own.Objects {
		for _, f := range o.Fields {
			if f.Hidden || f.From == "" || f.To == "" {
				t.Errorf("%s %+v", o.Name, f)
			}
		}
	}
	// The own names of one namespace are the texts of another one, and that is a difference in a label.
	if words := besides(t, Key{Namespace: "staging", Name: "x"}, Key{Namespace: "production", Name: "x"}, app("x", "staging", "1", "x"), app("x", "production", "1", "x")); !strings.Contains(words, "labels.place") {
		t.Errorf("%q", words)
	}
}

// A label is a setting unless its name says that it is a name. `Same` must not hide one.
func TestALabelThatChoosesSomethingIsADifference(t *testing.T) {
	const object = `apiVersion: apps/v1
kind: Deployment
metadata: {name: x, labels: {%[2]s: %[1]s}}
spec: {selector: {matchLabels: {a: b}}, template: {metadata: {labels: {a: b}}}}
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: other}
spec: {selector: {matchLabels: {%[2]s: %[1]s}}, template: {metadata: {labels: {%[2]s: %[1]s}}}}
---
apiVersion: v1
kind: Service
metadata: {name: x}
spec: {selector: {%[2]s: %[1]s}}
`
	of := func(name, label string) map[string]any {
		return map[string]any{"manifest": fmt.Sprintf(object, name, label)}
	}
	for _, names := range [][2]string{{"blue", "green"}, {"staging", "production"}} {
		a, b := Key{Namespace: "one", Name: names[0]}, Key{Namespace: "one", Name: names[1]}
		for _, label := range []string{"color", "tier", "environment", "istio.io/rev", "frobnicate", "topology.kubernetes.io/zone", "app.kubernetes.io/component", "app.kubernetes.io/version", "apps", "Name"} {
			if got := beside(t, a, b, of(names[0], label), of(names[1], label)); got.Differs != 3 || got.Own.Count != 0 {
				t.Errorf("%s of %v: %d objects differ, %d own names", label, names, got.Differs, got.Own.Count)
			}
		}
		for _, label := range []string{"app", "name", "instance", "release", "app.kubernetes.io/name", "app.kubernetes.io/instance"} {
			if got := beside(t, a, b, of(names[0], label), of(names[1], label)); got.Differs != 0 || got.Own.Count != 4 {
				t.Errorf("%s of %v: %d objects differ, %d own names", label, names, got.Differs, got.Own.Count)
			}
		}
	}
}

// Some templates draw the name of a hook each time. It is one hook all the same, and has the name of its own release.
func TestAHookWithADrawnNameKeepsItInItsColumn(t *testing.T) {
	of := func(name, image string) map[string]any {
		return map[string]any{"hooks": []any{map[string]any{"name": name, "kind": "Pod", "path": "web/templates/test.yaml", "events": []any{"test"},
			"manifest": "apiVersion: v1\nkind: Pod\nmetadata: {name: " + name + ", annotations: {helm.sh/hook: test}}\nspec: {containers: [{name: x, image: '" + image + "'}]}\n"}}}
	}
	got := beside(t, Key{Namespace: "pay", Name: "web"}, Key{Namespace: "shop", Name: "web"}, of("web-test-bbbbb", "x:1"), of("web-test-ccccc", "x:2"))
	if len(got.Objects) != 1 || got.Objects[0].Was != "web-test-bbbbb" || got.Objects[0].Name != "web-test-ccccc" || got.Hooks.Differs != 1 || got.Differs != 0 {
		t.Errorf("%+v", got.Objects)
	}
}

// What the API server of Kubernetes 1.34 makes of each: a field with null is one that is not there. An entry of a map with null is
// there, as "" or 0, and "", 0 and {} are what they are.
func TestAFieldWithNullIsNone(t *testing.T) {
	const (
		deployment = "apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: web}\nspec: {%s template: {spec: {%s containers: [{name: x, image: 'x:1', %s}]}}}\n"
		plain      = "apiVersion: %s\nkind: %s\nmetadata: {name: web}\n%s"
	)
	in := func(spec, pod, container string) string { return fmt.Sprintf(deployment, spec, pod, container) }
	of := func(api, kind, more string) string { return fmt.Sprintf(plain, api, kind, more) }
	for name, it := range map[string]struct {
		one, other string
		differs    int
	}{
		"limits":            {in("", "", "resources: {limits: null}"), in("", "", "resources: {}"), 0},
		"resources":         {in("", "", "resources: null"), in("", "", ""), 0},
		"replicas":          {in("replicas: null,", "", ""), in("", "", ""), 0},
		"node selector":     {in("", "nodeSelector: null,", ""), in("", "", ""), 0},
		"in a second item":  {in("", "volumes: [{name: a, emptyDir: {}}, {name: b, emptyDir: {}, secret: null}],", ""), in("", "volumes: [{name: a, emptyDir: {}}, {name: b, emptyDir: {}}],", ""), 0},
		"both sides":        {in("replicas: null,", "", ""), in("", "nodeSelector: null,", ""), 0},
		"spec of a claim":   {of("v1", "PersistentVolumeClaim", "spec: {storageClassName: null}"), of("v1", "PersistentVolumeClaim", "spec: {}"), 0},
		"null and a value":  {in("replicas: null,", "", ""), in("replicas: 2,", "", ""), 1},
		"nothing and zero":  {in("", "", ""), in("replicas: 0,", "", ""), 1},
		"null and zero":     {in("replicas: null,", "", ""), in("replicas: 0,", "", ""), 1},
		"nothing and text":  {of("v1", "PersistentVolumeClaim", "spec: {}"), of("v1", "PersistentVolumeClaim", "spec: {storageClassName: ''}"), 1},
		"nothing and a map": {in("", "volumes: [{name: a}],", ""), in("", "volumes: [{name: a, emptyDir: {}}],", ""), 1},
		"entry of a map":    {of("v1", "ConfigMap", "data: {a: b, k: null}"), of("v1", "ConfigMap", "data: {a: b}"), 1},
		"entry of limits":   {in("", "", "resources: {limits: {cpu: null}}"), in("", "", "resources: {limits: {}}"), 1},
		"entry of selector": {in("", "nodeSelector: {a: null},", ""), in("", "nodeSelector: {},", ""), 1},
		"item of a list":    {in("", "", "args: [a, null]"), in("", "", "args: [a]"), 1},
		"kind of its own":   {of("example.com/v1", "Thing", "spec: {a: null}"), of("example.com/v1", "Thing", "spec: {}"), 1},
		"unknown field":     {in("canary: null,", "", ""), in("", "", ""), 1},
	} {
		for _, names := range [][2]string{{"web", "web"}, {"one", "two"}} {
			a, b := Key{Namespace: "a", Name: names[0]}, Key{Namespace: "b", Name: names[1]}
			for _, sides := range [][2]string{{it.one, it.other}, {it.other, it.one}} {
				if got := beside(t, a, b, map[string]any{"manifest": sides[0]}, map[string]any{"manifest": sides[1]}); got.Differs != it.differs {
					t.Errorf("%s of %v: %d differ, want %d: %+v", name, names, got.Differs, it.differs, got.Objects)
				}
			}
		}
	}
}

// A hook with a drawn name says the name of its release in its labels as any other object does.
func TestOwnNamesOfAHookWithADrawnName(t *testing.T) {
	of := func(release, drawn, image string) map[string]any {
		hook := func(name, path string) map[string]any {
			return map[string]any{"name": name, "kind": "Pod", "path": path, "events": []any{"test"}, "manifest": "apiVersion: v1\nkind: Pod\nmetadata: {name: " + name + ", labels: {app.kubernetes.io/name: " + release + "-podinfo, color: " + release + "}, annotations: {helm.sh/hook: test}}\nspec: {containers: [{name: x, image: '" + image + "'}]}\n"}
		}
		return map[string]any{"hooks": []any{hook(release+"-podinfo-grpc-test-"+drawn, "podinfo/templates/tests/grpc.yaml"), hook(release+"-podinfo-check", "podinfo/templates/tests/check.yaml")}}
	}
	got := beside(t, Key{Namespace: "a", Name: "ocipod"}, Key{Namespace: "a", Name: "ocitwo"}, of("ocipod", "33j2c", "x:1"), of("ocitwo", "g9bza", "x:1"))
	var differ, own []string
	for _, o := range got.Objects {
		differ = append(differ, o.Was+" "+o.Name+"\n"+fieldWords(o.FieldList))
	}
	for _, o := range got.Own.Objects {
		for _, f := range o.Fields {
			own = append(own, o.Was+" "+f.Path+" "+f.From+" "+f.To)
		}
	}
	slices.Sort(own)
	if len(differ) != 2 || strings.Contains(strings.Join(differ, "\n"), "kubernetes.io/name") || strings.Count(strings.Join(differ, "\n"), "metadata.labels.color") != 2 ||
		!strings.Contains(strings.Join(differ, "\n"), "ocipod-podinfo-grpc-test-33j2c ocitwo-podinfo-grpc-test-g9bza") || !strings.Contains(strings.Join(differ, "\n"), "ocipod-podinfo-check ocitwo-podinfo-check") {
		t.Errorf("%s", strings.Join(differ, "\n"))
	}
	if want := []string{
		"ocipod-podinfo-check metadata.labels[app.kubernetes.io/name] ocipod-podinfo ocitwo-podinfo", "ocipod-podinfo-check metadata.name ocipod-podinfo-check ocitwo-podinfo-check",
		"ocipod-podinfo-grpc-test-33j2c metadata.labels[app.kubernetes.io/name] ocipod-podinfo ocitwo-podinfo", "ocipod-podinfo-grpc-test-33j2c metadata.name ocipod-podinfo-grpc-test-33j2c ocitwo-podinfo-grpc-test-g9bza",
	}; !slices.Equal(own, want) {
		t.Errorf("%s", strings.Join(own, "\n"))
	}
}

// One template makes a hook with a fixed name and one with a drawn name, and their order is another one in each release.
func TestHooksOfOneTemplateInAnotherOrder(t *testing.T) {
	of := func(names ...string) map[string]any {
		var hooks []any
		for _, name := range names {
			name, image, _ := strings.Cut(name, " ")
			hooks = append(hooks, map[string]any{"name": name, "kind": "Pod", "path": "web/templates/test.yaml", "events": []any{"test"}, "manifest": "apiVersion: v1\nkind: Pod\nmetadata: {name: " + name + "}\nspec: {containers: [{name: x, image: '" + image + "'}]}\n"})
		}
		return map[string]any{"hooks": hooks}
	}
	one, two := Key{Namespace: "a", Name: "one"}, Key{Namespace: "a", Name: "two"}
	if got := beside(t, one, two, of("one-fixed x:1", "one-zzz x:2"), of("two-aaa x:2", "two-fixed x:1")); len(got.Objects) != 0 || got.Own.Count != 2 {
		t.Errorf("equal: %+v", got.Objects)
	}
	got := beside(t, one, two, of("one-fixed x:1", "one-zzz x:2"), of("two-aaa x:1", "two-fixed x:2"))
	var pairs []string
	for _, o := range got.Objects {
		pairs = append(pairs, o.Was+" "+o.Name)
	}
	if slices.Sort(pairs); !slices.Equal(pairs, []string{"one-fixed two-fixed", "one-zzz two-aaa"}) {
		t.Errorf("crossed: %q", pairs)
	}
}
