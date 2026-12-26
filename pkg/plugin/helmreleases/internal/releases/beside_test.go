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
	ownNames = got.OwnNames
	// Whatever a person reads in a column stands word for word in the manifest of its release.
	texts := func(body map[string]any) string { text, _ := body["manifest"].(string); return text }
	for _, o := range got.Objects {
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
		"apiVersion: v1\nkind: Service\nmetadata: {name: p}\nspec: {selector: {app: %[1]s}}\n":                false,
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
