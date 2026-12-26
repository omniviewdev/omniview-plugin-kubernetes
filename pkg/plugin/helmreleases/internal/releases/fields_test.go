package releases

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"runtime"
	"strings"
	"testing"
	"time"

	v1 "k8s.io/api/core/v1"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

func compared(t *testing.T, older, newer map[string]any) Comparison {
	t.Helper()
	got, err := serve(t, stored(t, 1, older), stored(t, 2, newer)).Compare(t.Context(), "payments", "checkout", 1, 2)
	if err != nil {
		t.Fatal(err)
	}
	return got
}

func fieldWords(l manifests.FieldList) string {
	var out []string
	for _, f := range l.Fields {
		word := f.Path + " " + f.Change
		if f.Hidden {
			word += " hidden"
		} else {
			word += " " + f.From + ">" + f.To
		}
		out = append(out, word)
	}
	return strings.Join(out, "\n")
}

const deploymentText = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  labels: {app.kubernetes.io/version: "%[1]s"}
  annotations: {example.com/note: "note %[2]s"}
spec:
  replicas: %[3]d
  strategy: {type: RollingUpdate, rollingUpdate: {maxSurge: 25%%, maxUnavailable: %[3]d}}
  template:
    spec:
      containers:
      %[4]s- name: web
        image: registry.example.com:5000/shop/web:%[1]s
        args: ["--password=%[2]s"]
        env:
        - {name: LOG_LEVEL, value: "%[2]s"}
        ports: [{containerPort: 80%[3]d}]
        resources: {limits: {memory: %[3]dGi}}
`

func TestCompareTellsTypedFieldsAndHidesText(t *testing.T) {
	sidecar := "- name: proxy\n        image: envoy:1.30\n      "
	service := "apiVersion: v1\nkind: Service\nmetadata: {name: web}\nspec: {type: %s, externalName: %s, ports: [{port: 80, targetPort: http}, {port: %d, targetPort: 9090}]}"
	got := compared(t,
		map[string]any{
			"manifest": manifestOf(fmt.Sprintf(deploymentText, "1.4.0", "quiet", 1, ""), fmt.Sprintf(service, "ClusterIP", "a", 81), configMap("same", "1"), configMap("old", "1")),
			"config":   map[string]any{"replicaCount": 1, "image": map[string]any{"tag": "1.4.0"}, "message": "quiet", "auth": map[string]any{"enabled": false}, "extra": map[string]any{"alice": 1}, "tolerations": []any{1}},
		},
		map[string]any{
			"manifest": manifestOf(configMap("same", "1"), configMap("new", "1"), fmt.Sprintf(service, "NodePort", "b", 82), fmt.Sprintf(deploymentText, "1.5.0", "loud", 2, sidecar)),
			"config":   map[string]any{"replicaCount": 2, "image": map[string]any{"tag": "1.5.0"}, "message": "loud", "auth": map[string]any{"enabled": true}, "extra": map[string]any{"bob": 1}, "tolerations": []any{2}, "resources": map[string]any{"limits": map[string]any{"cpu": "100m"}}},
			"info":     map[string]any{"status": "deployed", "notes": "Welcome"},
		})
	if got.Added != 1 || got.Removed != 1 || got.Differs != 2 || !got.NotesDiffer || got.Unidentified {
		t.Fatalf("%+v", got)
	}
	for _, o := range got.Objects {
		want := map[string]string{
			"ConfigMap/new": "", "ConfigMap/old": "",
			"Deployment/web": `metadata.annotations[example.com/note] differs hidden
metadata.labels[app.kubernetes.io/version] differs 1.4.0>1.5.0
spec.replicas differs 1>2
spec.strategy.rollingUpdate.maxUnavailable differs 1>2
spec.template.spec.containers[proxy].image added >envoy:1.30
spec.template.spec.containers[proxy].name added >proxy
spec.template.spec.containers[web].args differs hidden
spec.template.spec.containers[web].env[LOG_LEVEL].value differs hidden
spec.template.spec.containers[web].image differs registry.example.com:5000/shop/web:1.4.0>registry.example.com:5000/shop/web:1.5.0
spec.template.spec.containers[web].ports[802].containerPort added >802
spec.template.spec.containers[web].ports[801].containerPort removed 801>
spec.template.spec.containers[web].resources.limits.memory differs 1Gi>2Gi`,
			"Service/web": `spec.externalName differs hidden
spec.ports[82].port added >82
spec.ports[82].targetPort added >9090
spec.ports[81].port removed 81>
spec.ports[81].targetPort removed 9090>
spec.type differs ClusterIP>NodePort`,
		}[o.Kind+"/"+o.Name]
		if words := fieldWords(o.FieldList); words != want {
			t.Errorf("%s:\n%s", o.Name, words)
		}
	}
	if words := fieldWords(got.Values); words != `auth.enabled differs hidden
extra.* removed hidden
extra.* added hidden
image.tag differs hidden
message differs hidden
replicaCount differs hidden
resources.limits.cpu added hidden
tolerations differs hidden` {
		t.Errorf("%s", words)
	}
}

// Every place without a type that a chart can put a password into.
func hostile(password string) map[string]any {
	encoded := base64.StdEncoding.EncodeToString([]byte(password))
	inner := base64.StdEncoding.EncodeToString([]byte("user: admin\npassword: " + password + "\n"))
	return map[string]any{
		"manifest": manifestOf(
			fmt.Sprintf("# a comment with %s\napiVersion: v1\nkind: Secret\nmetadata: {name: keys, annotations: {last-applied: '%s'}}\ntype: %s\ndata: {password: %s, file: %s, %s: eA==}\nstringData: {plain: %s}", password, password, password, encoded, inner, password, password),
			fmt.Sprintf("apiVersion: v1\nkind: ConfigMap\nmetadata: {name: conf, labels: {x: %s}}\ndata: {app.ini: 'password=%s', key-%s: a}\nbinaryData: {b: %s}", password, password, password, encoded),
			fmt.Sprintf(`apiVersion: apps/v1
kind: Deployment
metadata: {name: web, annotations: {"note": %[1]s, helm.sh/hook: %[1]s, "%[1]s": x}}
spec:
  replicas: "%[1]s"
  strategy: {type: %[1]s}
  template:
    metadata: {annotations: {checksum/config: %[2]s}}
    spec:
      nodeSelector: {pool: %[1]s}
      volumes: [{name: v, hostPath: {path: /data/%[1]s}}]
      containers:
      - name: web
        image: "user:%[1]s@registry/web:1"
        command: [sh, -c, "login %[1]s"]
        args: ["--token", %[1]s]
        env: [{name: DB_PASSWORD, value: %[1]s}, {name: DATABASE_URL, value: "postgres://u:%[1]s@db/x"}, {name: %[1]s, value: x}]
        volumeMounts: [{name: v, mountPath: /etc/%[1]s}]
        livenessProbe: {httpGet: {path: "/h?k=%[1]s", port: 80, httpHeaders: [{name: Authorization, value: %[1]s}]}}
        resources: {limits: {memory: %[1]s, %[1]s: 1}}`, password, encoded),
			fmt.Sprintf("apiVersion: example.com/v1\nkind: Database\nmetadata: {name: db, labels: {app.kubernetes.io/name: %[1]s}}\nspec: {replicas: 1, image: %[1]s, login: {%[1]s: 5}, list: [%[1]s], codes: [{name: %[1]s}]}", password),
			fmt.Sprintf("apiVersion: networking.k8s.io/v1\nkind: Ingress\nmetadata: {name: in}\nspec: {rules: [{host: %[1]s.example.com, http: {paths: [{path: /hook/%[1]s}]}}]}", password),
			fmt.Sprintf("apiVersion: batch/v1\nkind: CronJob\nmetadata: {name: cron}\nspec: {schedule: '%[1]s', concurrencyPolicy: %[1]s}", password),
		),
		"hooks": []any{map[string]any{"name": "hooked", "kind": "Secret", "manifest": fmt.Sprintf("apiVersion: v1\nkind: Secret\nmetadata: {name: hooked}\nstringData: {a: %s}", password)}},
		"config": map[string]any{
			"auth": map[string]any{"password": password, "users": map[string]any{password: "admin"}}, "image": map[string]any{"tag": password, "repository": "r/" + password}, "service": map[string]any{"type": password, "port": password},
			"env": []any{password}, password: 1, "resources": map[string]any{password: password}, "message": password, "replicaCount": password, "secrets": map[string]any{"database": password},
		},
		"info": map[string]any{"status": "failed", "notes": "Log in with " + password, "description": "Upgrade \"checkout\" failed: admission webhook refused " + password},
	}
}

func TestAPasswordNeverLeavesFromAPlaceWithoutAType(t *testing.T) {
	older, newer := hostile("hunter2"), hostile("s3cretPa55")
	leaks := []string{"hunter2", "s3cretPa55"}
	for _, text := range []string{"hunter2", "s3cretPa55"} {
		leaks = append(leaks, strings.TrimRight(base64.StdEncoding.EncodeToString([]byte(text)), "="), base64.StdEncoding.EncodeToString([]byte("password: " + text))[:12])
	}
	reader := serve(t, stored(t, 1, older), stored(t, 2, newer))
	check := func(what string, answer map[string]any) {
		t.Helper()
		raw, err := json.Marshal(answer)
		if err != nil {
			t.Fatal(err)
		}
		for _, leak := range leaks {
			if at := strings.Index(string(raw), leak); at >= 0 {
				t.Errorf("%s: %q left the reader: …%s", what, leak, raw[max(0, at-120):min(len(raw), at+40)])
			}
		}
	}
	got, err := reader.Compare(t.Context(), "payments", "checkout", 1, 2)
	if err != nil {
		t.Fatal(err)
	}
	check("compare", got.Object())
	if got.Differs != 7 || len(got.Values.Fields) == 0 || got.ManifestProblem != "" || !got.NotesDiffer || got.Withheld != "" {
		t.Fatalf("the hostile record was not compared: %+v", got)
	}
	for _, o := range got.Objects {
		answer, err := reader.Manifest(t.Context(), "payments", "checkout", 2, o.Object, o.Hook)
		if err != nil {
			t.Fatal(err)
		}
		check(o.Kind, answer.Fields())
		if answer.Hidden == 0 || !strings.Contains(answer.Text, "name: "+o.Name) {
			t.Errorf("%s: %+v", o.Kind, answer)
		}
	}
	detail, err := reader.Describe(t.Context(), "payments", "checkout")
	if err != nil {
		t.Fatal(err)
	}
	check("detail", detail.Object())
	rows, err := reader.List(t.Context(), Scope{})
	if err != nil {
		t.Fatal(err)
	}
	check("row", rows[0].Object())
	if rows[0].Description != `Upgrade "checkout" failed: admission webhook. Details withheld.` {
		t.Error(rows[0].Description)
	}
}

const webText = "apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: %s}\nspec: {replicas: 1, template: {spec: {containers: [{name: web, image: '%s'}]}}}"

// The image of a Pod is public. An answer that hides it exactly when a Secret holds the same text would confirm a guess.
func TestNoAnswerDependsOnWhatASecretHolds(t *testing.T) {
	answers := func(secret string) string {
		t.Helper()
		fields := map[string]any{
			"manifest": manifestOf(
				fmt.Sprintf(webText, "postgres-web", "postgres:hunter2x"),
				fmt.Sprintf("apiVersion: v1\nkind: Secret\nmetadata: {name: keys}\nstringData: {user: %s}", secret),
				fmt.Sprintf("apiVersion: v1\nkind: List\nitems: [{apiVersion: v1, kind: Secret, metadata: {name: more}, stringData: {p: %s}}]", secret),
			),
			"config": map[string]any{"password": secret, "image": map[string]any{"tag": "hunter2x"}},
			"info":   map[string]any{"status": "failed", "description": "denied: " + secret + " is weak"},
		}
		reader := serve(t, stored(t, 1, map[string]any{"manifest": manifestOf(fmt.Sprintf(webText, "postgres-web", "postgres:1"))}), stored(t, 2, fields))
		compared, err := reader.Compare(t.Context(), "payments", "checkout", 1, 2)
		if err != nil {
			t.Fatal(err)
		}
		manifest, err := reader.Manifest(t.Context(), "payments", "checkout", 2, manifests.Object{APIVersion: "apps/v1", Kind: "Deployment", Name: "postgres-web", Namespace: ""}, false)
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := json.Marshal([]any{compared.Object(), manifest.Fields()})
		return string(raw)
	}
	want := answers("other")
	for _, secret := range []string{"postgres", "hunter2x", "postgres-web", "correcthorse"} {
		if got := answers(secret); got != want {
			t.Errorf("a Secret that holds %q changes the answer:\n%s\nvs\n%s", secret, got, want)
		}
	}
	if !strings.Contains(want, "postgres:hunter2x") {
		t.Error("the typed field is not told")
	}
}

func TestARecordThatWasNotJudgedWholeTellsNoValue(t *testing.T) {
	t.Parallel()
	secret := "apiVersion: v1\nkind: Secret\nmetadata: {name: k}\nstringData: {p: hunter2x}"
	web := fmt.Sprintf(webText, "web", "r/app:hunter2x")
	for name, documents := range map[string][]string{
		"after the cut":    {web, "# " + strings.Repeat("a", manifests.MaxManifest), secret},
		"without a name":   {web, "apiVersion: v1\nkind: Secret\nmetadata: {generateName: k-}\nstringData: {p: hunter2x}"},
		"in a List":        {web, "apiVersion: v1\nkind: List\nitems: [{apiVersion: v1, kind: Secret, metadata: {generateName: k-}}]"},
		"does not parse":   {web, "{p: [hunter2x"},
		"too large":        {web, "apiVersion: v1\nkind: Secret\nmetadata: {name: k}\nx: " + strings.Repeat("a", manifests.MaxDocument)},
		"too many aliases": {web, aliased(20_000, 10_000)},
	} {
		fields := map[string]any{"manifest": manifestOf(documents...), "config": map[string]any{"image": map[string]any{"tag": "hunter2x"}}}
		got := compared(t, nil, fields)
		answer, err := serve(t, stored(t, 1, fields)).Manifest(t.Context(), "payments", "checkout", 1, manifests.Object{APIVersion: "apps/v1", Kind: "Deployment", Name: "web", Namespace: ""}, false)
		if err != nil {
			t.Fatal(name, err)
		}
		raw, _ := json.Marshal([]any{got.Object(), answer.Fields()})
		if strings.Contains(string(raw), "hunter2x") || got.Withheld == "" || answer.Withheld == "" || !strings.Contains(answer.Text, "name: web") || strings.Contains(answer.Text, "replicas: 1") {
			t.Errorf("%s: %s", name, raw)
		}
	}
}

func aliased(size, count int) string {
	return "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: a}\nx: &a " + strings.Repeat("a", size) + "\ny: [" + strings.TrimSuffix(strings.Repeat("*a,", count), ",") + "]"
}

func TestAliasesCannotGrowARead(t *testing.T) {
	nested := "a: &a [x,x,x,x,x,x,x,x,x,x]\n"
	for i := range 12 {
		name := string(rune('a' + i))
		nested += fmt.Sprintf("%c: &%c [%s]\n", 'b'+i, 'b'+i, strings.TrimSuffix(strings.Repeat("*"+name+",", 10), ","))
	}
	for name, document := range map[string]string{"wide": aliased(20_000, 10_000), "deep": nested, "endless": "a: &a [*a]"} {
		reader := serve(t, stored(t, 1, map[string]any{"manifest": manifestOf(document, configMap("same", "1"))}))
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		got, err := reader.Describe(t.Context(), "payments", "checkout")
		if err != nil || got.Skipped != 1 || len(got.Objects) != 1 {
			t.Fatalf("%s: %d skipped, %v", name, got.Skipped, err)
		}
		_, _ = reader.Manifest(t.Context(), "payments", "checkout", 1, manifests.Object{APIVersion: "v1", Kind: "ConfigMap", Name: "same", Namespace: ""}, false)
		runtime.ReadMemStats(&after)
		if grown := (after.TotalAlloc - before.TotalAlloc) >> 20; grown > 50 {
			t.Errorf("%s: a read allocated %d MB", name, grown)
		}
	}
	// Ordinary use of an anchor is not refused, and the documents of a read share the limit.
	texts := manifests.NewDocuments()
	small := aliased(1000, 1000)
	for i := range 40 {
		if found, _, _ := texts.Read([]byte(small)); (len(found) == 1) != (i < 16) {
			t.Fatalf("document %d: %d objects", i, len(found))
		}
	}
}

func TestReadsOfManifestsStopWithTheirReader(t *testing.T) {
	reader := serve(t, stored(t, 1, map[string]any{"manifest": manifestOf(configMap("a", "1"))}))
	for range maxActions {
		reader.actions <- struct{}{}
	}
	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	if _, err := reader.Manifest(ctx, "payments", "checkout", 1, manifests.Object{APIVersion: "v1", Kind: "ConfigMap", Name: "a", Namespace: ""}, false); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("a third read started: %v", err)
	}
}

// Nothing here says that the text is secret: no Secret holds it and no name hints at it.
func TestTextInAnUntypedPlaceIsHiddenWithoutAnyHint(t *testing.T) {
	pod := "apiVersion: v1\nkind: Pod\nmetadata: {name: p%s}\nspec: {containers: [{name: a%s}]%s}"
	for place, document := range map[string]string{
		"ConfigMap":        configMap("a", "TEXT"),
		"ConfigMap number": configMap("a", "4711"),
		"annotation":       fmt.Sprintf(pod, ", annotations: {a: TEXT}", "", ""),
		"label":            fmt.Sprintf(pod, ", labels: {a: TEXT}", "", ""),
		"variable":         fmt.Sprintf(pod, "", ", env: [{name: A, value: TEXT}]", ""),
		"argument":         fmt.Sprintf(pod, "", ", args: [TEXT]", ""),
		"command":          fmt.Sprintf(pod, "", ", command: [sh, TEXT]", ""),
		"probe":            fmt.Sprintf(pod, "", ", livenessProbe: {exec: {command: [TEXT]}}", ""),
		"selector":         fmt.Sprintf(pod, "", "", ", nodeSelector: {a: TEXT}"),
		"host alias":       fmt.Sprintf(pod, "", "", ", hostAliases: [{ip: 1.1.1.1, hostnames: [TEXT]}]"),
		"custom resource":  "apiVersion: example.com/v1\nkind: Deployment\nmetadata: {name: a}\nspec: {replicas: TEXT, image: TEXT, on: true, pin: 4711}",
		"unknown field":    "apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: a}\nspec: {surprise: TEXT, number: 4711}",
	} {
		reader := serve(t, stored(t, 1, map[string]any{"manifest": manifestOf(document)}))
		found, _, _ := new(manifests.Parser).Read([]byte(document))
		object := found[0].Object
		got, err := reader.Manifest(t.Context(), "payments", "checkout", 1, object, false)
		if err != nil || strings.Contains(got.Text, "TEXT") || strings.Contains(got.Text, "4711") || got.Hidden == 0 {
			t.Errorf("%s: %v\n%s", place, err, got.Text)
		}
	}
}

func TestATypedFieldIsToldWhateverASecretHolds(t *testing.T) {
	document := func(image string) string {
		return "apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: db}\nspec: {template: {spec: {containers: [{name: db, image: 'postgres:" + image + "', ports: [{containerPort: 5432}], env: [{name: postgres, value: x" + image + "}]}]}}}"
	}
	secret := "apiVersion: v1\nkind: Secret\nmetadata: {name: keys}\nstringData: {user: postgres, port: '5432'}"
	got := compared(t, map[string]any{"manifest": manifestOf(document("16"), secret)}, map[string]any{"manifest": manifestOf(document("17"), secret)})
	if words := fieldWords(got.Objects[0].FieldList); words != "spec.template.spec.containers[db].env[postgres].value differs hidden\nspec.template.spec.containers[db].image differs postgres:16>postgres:17" {
		t.Fatal(words)
	}
}

func TestManifestKeepsItsShape(t *testing.T) {
	reader := serve(t, stored(t, 1, map[string]any{"manifest": manifestOf(fmt.Sprintf(deploymentText, "1.4.0", "quiet", 2, ""))}))
	object := manifests.Object{APIVersion: "apps/v1", Kind: "Deployment", Name: "web", Namespace: ""}
	got, err := reader.Manifest(t.Context(), "payments", "checkout", 1, object, false)
	if err != nil {
		t.Fatal(err)
	}
	if want := `apiVersion: apps/v1
kind: Deployment
metadata:
  annotations:
    example.com/note: <hidden>
  labels:
    app.kubernetes.io/version: 1.4.0
  name: web
spec:
  replicas: 2
  strategy:
    rollingUpdate:
      maxSurge: 25%
      maxUnavailable: 2
    type: RollingUpdate
  template:
    spec:
      containers:
      - args: <hidden>
        env:
        - name: LOG_LEVEL
          value: <hidden>
        image: registry.example.com:5000/shop/web:1.4.0
        name: web
        ports:
        - containerPort: 802
        resources:
          limits:
            memory: 2Gi
`; got.Text != want || got.Hidden != 3 {
		t.Errorf("%d hidden:\n%s", got.Hidden, got.Text)
	}
	if _, err := reader.Manifest(t.Context(), "payments", "checkout", 1, object, true); !errors.Is(err, ErrMissing) {
		t.Errorf("a hook and an object were confused: %v", err)
	}
	if _, err := reader.Manifest(t.Context(), "payments", "checkout", 7, object, false); !errors.Is(err, ErrMissing) {
		t.Errorf("%v", err)
	}
}

func TestCompareIsBoundedAndSaysWhatItCouldNotRead(t *testing.T) {
	many := func(v string) map[string]any {
		var documents []string
		for i := range 60 {
			data := make([]string, 120)
			for j := range data {
				data[j] = fmt.Sprintf("k%d: %s", j, v)
			}
			documents = append(documents, fmt.Sprintf("apiVersion: v1\nkind: ConfigMap\nmetadata: {name: c%d}\ndata: {%s}", i, strings.Join(data, ", ")))
		}
		return map[string]any{"manifest": manifestOf(documents...)}
	}
	got := compared(t, many("a"), many("b"))
	total := 0
	for _, o := range got.Objects {
		total += len(o.Fields)
		if len(o.Fields) > maxObjectFields || len(o.Fields)+o.More != 120 {
			t.Fatalf("%d fields, %d more", len(o.Fields), o.More)
		}
	}
	if total != maxCompareFields || got.Differs != 60 {
		t.Fatalf("%d fields of %d objects", total, got.Differs)
	}
	broken := stored(t, 1, nil)
	broken.Data["release"] = []byte("bad")
	got, err := serve(t, broken, stored(t, 2, nil)).Compare(t.Context(), "payments", "checkout", 1, 2)
	if err != nil || got.ManifestProblem != "Revision 1 could not be read." || got.ValuesProblem == "" || got.From.Status != "unreadable" {
		t.Fatalf("%+v %v", got, err)
	}
	if _, err := serve(t, []v1.Secret{stored(t, 2, nil)}...).Compare(t.Context(), "payments", "checkout", 1, 2); !errors.Is(err, ErrMissing) {
		t.Fatalf("%v", err)
	}
}

func TestReorderedItemsAreAnOrderAndNotAChangeOfFields(t *testing.T) {
	document := func(a, b string) string {
		return "apiVersion: v1\nkind: Pod\nmetadata: {name: p}\nspec: {containers: [{name: " + a + "}, {name: " + b + "}]}"
	}
	got := compared(t, map[string]any{"manifest": manifestOf(document("a", "b"))}, map[string]any{"manifest": manifestOf(document("b", "a"))})
	if words := fieldWords(got.Objects[0].FieldList); words != "spec.containers order >" {
		t.Fatal(words)
	}
}

func TestACustomResourceSaysWhatChangedAndNoSecret(t *testing.T) {
	document := func(level int) string {
		return fmt.Sprintf("apiVersion: example.com/v1\nkind: Door\nmetadata: {name: d}\nspec: {size: %d, password: p%d, parts: [{name: dbPassword, text: t%d}]}", level, level, level)
	}
	got := compared(t, map[string]any{"manifest": manifestOf(document(1))}, map[string]any{"manifest": manifestOf(document(2))})
	if words := fieldWords(got.Objects[0].FieldList); words != "spec.parts[*].text differs hidden\nspec.password differs hidden\nspec.size differs 1>2" {
		t.Error(words)
	}
}

func TestHelmsOwnSentenceIsToldAndNothingElse(t *testing.T) {
	for text, want := range map[string]string{
		"Upgrade complete": "Upgrade complete",
		"Rollback to 41":   "Rollback to 41",
		`Upgrade "checkout" failed: context deadline exceeded`:                                                                                                `Upgrade "checkout" failed: timed out`,
		`Upgrade "checkout" failed: timed out waiting for the condition`:                                                                                      `Upgrade "checkout" failed: timed out`,
		`Upgrade "checkout" failed: hunter2: context deadline exceeded`:                                                                                       `Upgrade "checkout" failed: timed out. Details withheld.`,
		"Upgrade \"checkout\" failed: resource Deployment/shop/web not ready. status: InProgress, message: hunter2 Available: 0/1\ncontext deadline exceeded": `Upgrade "checkout" failed: not ready in time: Deployment web`,
		"Upgrade \"checkout\" failed: resource Deployment/shop/web not ready. status: InProgress, message: x\nresource StatefulSet/shop/db not ready. status: InProgress, message: x\ncontext deadline exceeded": `Upgrade "checkout" failed: not ready in time: Deployment web, StatefulSet db`,
		"Upgrade \"checkout\" failed: pre-upgrade hooks failed: resource Job/shop/load not ready. status: Failed, message: Job Failed. failed: 1/1 hunter2":                                                      `Upgrade "checkout" failed: Job load failed`,
		"Upgrade \"checkout\" failed: resource Job/shop/load not ready. status: InProgress, message: Job in progress\ncontext canceled":                                                                          `Upgrade "checkout" failed: stopped before it was ready: Job load`,
		"Upgrade \"checkout\" failed: resource Deployment/shop/HUNTER2 not ready. status: InProgress\ncontext deadline exceeded":                                                                                 `Upgrade "checkout" failed: timed out. Details withheld.`,
		`Release "checkout" failed: bad value "hunter2"`:                  `Release "checkout" failed: Details withheld.`,
		`Release "hunter2" failed: x`:                                     `Release failed: Details withheld.`,
		"Upgrade \"checkout\" failed: secrets \"hunter2\" already exists": `Upgrade "checkout" failed: already exists. Details withheld.`,
		"Roll out hunter2":                   "Details withheld.",
		"Upgrade complete, password hunter2": "Details withheld.",
		"":                                   "",
	} {
		if got := sentence(text, "checkout"); got != want {
			t.Errorf("%q: %q", text, got)
		}
	}
}

func TestOnlyANoteThatWasWrittenHereIsTold(t *testing.T) {
	for _, c := range []struct{ text, marked, note, said string }{
		{"Fix the rounding", "Fix the rounding", "Fix the rounding", ""},
		{"Rollback to 3: Fix the rounding", "Rollback to 3: Fix the rounding", "Fix the rounding", "Rollback to 3"},
		{"Deployed with https://ci:hunter2@git.test/x", "", "", manifests.Withheld},
		{"--set db.password=hunter2", "Fix the rounding", "", manifests.Withheld}, // Helm copied the label of the revision before.
		{"Upgrade complete", "Fix the rounding", "", "Upgrade complete"},
		{"superseded by new release", "", "", manifests.Withheld},
	} {
		mark := ""
		if c.marked != "" {
			mark = NoteMark(c.marked)
		}
		if note, said := noteIn(c.text, mark, "checkout"); note != c.note || said != c.said {
			t.Errorf("%q: %q, %q", c.text, note, said)
		}
	}
}

func TestNotesTellOnlyTheTextOfTheChart(t *testing.T) {
	template := "{{- if .Values.on }}\nThank you for installing {{ .Chart.Name }}.\n{{- end }}\n\n  Password: {{ .Values.password }}\nOpen http://{{ .Values.host }}/login now\nDone.\n{{ include \"more\" . }}\n"
	body, err := json.Marshal(map[string]any{"chart": map[string]any{"templates": []any{
		map[string]any{"name": "templates/web.yaml", "data": "eA=="},
		map[string]any{"name": "templates/NOTES.txt", "data": base64.StdEncoding.EncodeToString([]byte(template))},
	}}})
	if err != nil {
		t.Fatal(err)
	}
	got, hidden := notes("\nThank you for installing web.\n\n  Password: hunter2\nOpen http://a.b/login now\nDone.\nhunter2 again\n", body)
	if got != "Thank you for installing <hidden>.\n\nPassword: <hidden>\nOpen http://<hidden>/login now\nDone.\n<hidden>" || hidden != 4 {
		t.Errorf("%d hidden: %q", hidden, got)
	}
	if got, _ := notes("Done.\nhunter2", []byte("{}")); got != manifests.Withheld {
		t.Errorf("notes without their template: %q", got)
	}
	if got, hidden := notes("", body); got != "" || hidden != 0 {
		t.Errorf("no notes: %q", got)
	}
}
