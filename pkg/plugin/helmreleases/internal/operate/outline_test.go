package operate

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/confined"
)

func inWeb(chart string, files map[string]string) []byte {
	all := map[string]string{"web/Chart.yaml": "apiVersion: v2\nname: web\nversion: 1.0.0\n" + chart}
	for name, text := range files {
		all["web/"+name] = text
	}
	return packed(all)
}

func outlined(t *testing.T, chart string, files map[string]string, kube string) *Outline {
	t.Helper()
	out, err := OutlineChart(t.Context(), inWeb(chart, files), "web", "1.0.0", kube)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

const database = `apiVersion: apps/v1
kind: StatefulSet
metadata: {name: db}
spec:
  replicas: 3
  volumeClaimTemplates: [{metadata: {name: data}, spec: {resources: {requests: {storage: 8Gi}}}}]
  template:
    spec:
      initContainers:
        - {name: first, image: "busybox:1", resources: {requests: {cpu: "1"}}}
        - {name: side, image: "proxy:1", restartPolicy: Always, resources: {requests: {cpu: 50m}}}
      containers:
        - {name: db, image: "postgres:17", resources: {requests: {cpu: 250m, memory: 256Mi}}}
        - {name: metrics, image: "metrics:1", resources: {limits: {memory: 64Mi}}}
        - {name: bare, image: "postgres:17"}
      volumes: [{name: tmp, emptyDir: {}}]
`

func TestAnOutlineSaysWhatAChartMakes(t *testing.T) {
	out := outlined(t, "", map[string]string{
		"values.yaml":            "keep: true\n",
		"templates/db.yaml":      database,
		"templates/config.yaml":  "{{- range tuple \"a\" \"b\" }}\n---\napiVersion: v1\nkind: ConfigMap\nmetadata: {name: {{ . }}}\n{{- end }}\n",
		"templates/claim.yaml":   "apiVersion: v1\nkind: PersistentVolumeClaim\nmetadata: {name: own}\nspec: {resources: {requests: {storage: 1Gi}}}\n",
		"templates/agent.yaml":   "apiVersion: apps/v1\nkind: DaemonSet\nmetadata: {name: agent}\nspec: {template: {spec: {containers: [{name: a, image: agent, resources: {requests: {cpu: 10m}}}]}}}\n",
		"templates/role.yaml":    "apiVersion: rbac.authorization.k8s.io/v1\nkind: ClusterRole\nmetadata: {name: r}\nrules: [{apiGroups: [\"\"], resources: [secrets], verbs: [list]}]\n",
		"templates/job.yaml":     "apiVersion: batch/v1\nkind: Job\nmetadata: {name: j, annotations: {helm.sh/hook: pre-install}}\nspec: {template: {spec: {containers: [{name: a, image: \"migrate:1\", resources: {requests: {cpu: \"9\"}}}]}}}\n",
		"templates/tests/t.yaml": "apiVersion: v1\nkind: Pod\nmetadata: {name: t, annotations: {helm.sh/hook: test}}\nspec: {containers: [{name: a, image: \"tests:1\"}]}\n",
		"templates/look.yaml":    "{{- if not (lookup \"v1\" \"Secret\" \"default\" \"s\") }}\napiVersion: v1\nkind: Secret\nmetadata: {name: s}\n{{- end }}\n",
	}, "v1.35.0")
	expect(t, []any{out.State, out.Kube, out.Objects, out.Cluster}, []any{OutlineReady, "v1.35.0", 8, 1})
	expect(t, out.Kinds[0], OutlineKind{Kind: "ConfigMap", File: "templates/config.yaml", Count: 2})
	// The claims of a StatefulSet stay after an uninstall, and one of the release goes with it.
	expect(t, out.Data, OutlineData{Places: []string{"claims", "temporary"}, Claims: 4, Bytes: 25 << 30, Kept: 3})
	// The largest that runs before the others counts when it asks for more than all that run together.
	expect(t, out.Requests, OutlineRequests{CPU: 3000, Memory: 3 * 320 << 20, NodeCPU: 10, Containers: 4, Bare: 1, Jobs: true})
	expect(t, out.Images, []string{"agent", "busybox:1", "metrics:1", "migrate:1", "postgres:17", "proxy:1"})
	expect(t, out.Grants, []string{"secrets"})
}

func TestAnOutlineSaysWhereDataIs(t *testing.T) {
	pod := func(volumes string) string {
		return "apiVersion: v1\nkind: Pod\nmetadata: {name: p}\nspec: {containers: [{name: a, image: a, volumeMounts: [{name: v, mountPath: /v}, {name: r, mountPath: /r, readOnly: true}]}], volumes: [" + volumes + "]}\n"
	}
	object := func(version, kind string) string {
		return "apiVersion: " + version + "\nkind: " + kind + "\nmetadata: {name: d}\n"
	}
	for _, tc := range []struct{ name, text, places string }{
		{"no data", pod("{name: v, configMap: {name: c}}, {name: s, csi: {driver: secrets-store.csi.k8s.io}}"), ""},
		{"a scratch folder", pod("{name: v, emptyDir: {}}"), "temporary"},
		{"a claim that goes with the Pod", pod("{name: v, ephemeral: {}}"), "temporary"},
		{"a claim of somebody else", pod("{name: v, persistentVolumeClaim: {claimName: theirs}}"), "existing"},
		{"a folder of the node beside a scratch folder", pod("{name: v, hostPath: {path: /d}}, {name: t, emptyDir: {}}"), "node temporary"},
		{"a folder of the node that is only read", pod("{name: r, hostPath: {path: /proc}}"), ""},
		{"a server", pod("{name: v, nfs: {server: s, path: /d}}"), "server"},
		{"a volume of a driver", pod("{name: v, csi: {driver: x}}"), "unknown"},
		{"a volume that nobody knows", pod("{name: v, invented: {}}"), "unknown"},
		{"a kind that nobody knows", object("invented.test/v1", "Invented"), "unknown"},
		{"a kind that is known to have none", object("monitoring.coreos.com/v1", "ServiceMonitor"), ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			out := outlined(t, "", map[string]string{"templates/a.yaml": tc.text}, "")
			expect(t, []any{out.State, strings.Join(out.Data.Places, " ")}, []any{OutlineReady, tc.places})
		})
	}
}

func TestAnOutlineSaysHowFarObjectsReach(t *testing.T) {
	object := func(version, kind, namespace string) string {
		return "apiVersion: " + version + "\nkind: " + kind + "\nmetadata: {name: d, namespace: " + namespace + "}\n"
	}
	own := map[string]string{"crds/db.yaml": "apiVersion: apiextensions.k8s.io/v1\nkind: CustomResourceDefinition\nmetadata: {name: dbs.x.test}\nspec: {group: x.test, scope: Cluster, names: {kind: DB}, versions: [{name: v1, served: true}]}\n"}
	for _, tc := range []struct {
		name, text      string
		more            map[string]string
		cluster         int
		others, strange string
	}{
		{name: "its own namespace", text: object("v1", "ConfigMap", "{{ .Release.Namespace }}")},
		{name: "another one", text: object("v1", "ConfigMap", "kube-system"), others: "kube-system"},
		{name: "the one that is called default", text: object("v1", "ConfigMap", "default"), others: "default"},
		{name: "none", text: object("apiregistration.k8s.io/v1", "APIService", "''"), cluster: 1},
		{name: "one that the chart defines", text: object("x.test/v1", "DB", "''"), more: own, cluster: 2},
		{name: "one that nobody knows", text: object("invented.test/v1", "Invented", "''"), strange: "Invented"},
		{name: "one whose name is another kind's", text: object("invented.test/v1", "ConfigMap", "''"), strange: "ConfigMap"},
		{name: "one with signs that turn the text", text: object("v1", "\"Pod\\u202e safe\"", "''"), strange: "Pod safe"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			files := map[string]string{"templates/a.yaml": tc.text}
			for name, text := range tc.more {
				files[name] = text
			}
			out := outlined(t, "", files, "")
			others := ""
			for _, s := range out.Others {
				others += s.Name
			}
			expect(t, []any{out.State, out.Cluster, others, strings.Join(out.Strange, " ")}, []any{OutlineReady, tc.cluster, tc.others, tc.strange})
		})
	}
}

// A plan has a process of its own whatever the pages of charts do, and no chart is worked on for long that nobody asked for.
func TestOutlinesTakeTurns(t *testing.T) {
	outlineRoom <- struct{}{}
	defer func() { <-outlineRoom }()
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	_, err := OutlineChart(ctx, nil, "web", "1.0.0", "")
	expect(t, errors.Is(err, context.Canceled), true)
}

func TestAnOutlineSaysThatALimitWasReached(t *testing.T) {
	inProcesses(t)
	var ended *confined.Ended
	run := runConfined
	runConfined = func(ctx context.Context, limits confined.Limits, input []byte, answers func(context.Context, []byte) ([]byte, error)) ([]byte, error) {
		limits.Time = 2 * time.Minute // Memory ends it, however slow the machine is.
		out, err := run(ctx, limits, input, answers)
		errors.As(err, &ended)
		return out, err
	}
	out := outlined(t, "", map[string]string{"templates/a.yaml": `{{ repeat 2000000000 "a" }}`}, "")
	if ended == nil || ended.Why != confined.Memory {
		t.Fatalf("the process ended by %+v", ended)
	}
	expect(t, []any{out.State, out.Limit}, []any{OutlineFailed, limitSize})
}

// A machine that is busy says nothing about a chart, and neither does a process that broke.
func TestAnOutlineTellsTimeFromSize(t *testing.T) {
	was := runConfined
	defer func() { runConfined = was }()
	for why, limit := range map[string]string{confined.Time: limitTime, confined.Memory: limitSize, confined.Output: limitSize, "broke": ""} {
		runConfined = func(context.Context, confined.Limits, []byte, func(context.Context, []byte) ([]byte, error)) ([]byte, error) {
			return nil, &confined.Ended{Why: why}
		}
		out := outlined(t, "", nil, "")
		expect(t, []any{out.State, out.Limit}, []any{OutlineFailed, limit})
	}
}

func TestAnOutlineSaysWhatAChartNeeds(t *testing.T) {
	config := func(more string) string { return "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: a}\n" + more }
	for _, tc := range []struct {
		name, state, where, needs, kube string
		chart                           string
		files                           map[string]string
	}{
		{name: "a value that the template asks for", state: OutlineNeeds, where: "templates/a.yaml", needs: "auth.password", files: map[string]string{
			"values.yaml": "auth: {password: \"\"}\n", "templates/a.yaml": config("data: {a: {{ required \"Set .Values.auth.password to hunter2, see docs.example.com\" .Values.auth.password }}}\n"),
		}},
		{name: "a value that the schema asks for", state: OutlineNeeds, needs: "auth.password", files: map[string]string{
			"values.yaml": "auth: {}\n", "templates/a.yaml": config(""), "values.schema.json": `{"type":"object","properties":{"auth":{"type":"object","required":["password"],"properties":{"password":{"type":"string"}}}}}`,
		}},
		{name: "a value whose place the chart only begins", state: OutlineNeeds, where: "templates/a.yaml", needs: "store.main.buckets.chunks", files: map[string]string{
			"values.yaml": "store: {main: {kind: s3}}\nweb: {}\nname: a\n", "templates/a.yaml": config("data: {a: {{ fail \"Set store.main.buckets.chunks in web.yaml for web.Then see web.com, web.svc, web.local, web.internal, web.cluster, web.log, name.first or other.thing\" }}}\n"),
		}},
		{name: "a value that a subchart has no default for", state: OutlineNeeds, where: "templates/a.yaml", needs: "issuer.email", files: map[string]string{
			"charts/issuer/Chart.yaml": "apiVersion: v2\nname: issuer\nversion: 1.0.0\n", "charts/issuer/values.yaml": "server: a\n", "templates/a.yaml": config("data: {a: {{ fail \"Please set issuer.email\" }}}\n"),
		}},
		{name: "a template that is wrong", state: OutlineFailed, where: "templates/a.yaml", files: map[string]string{"templates/a.yaml": config("data: {{ index .Values.none 3 }}\n")}},
		{name: "no YAML", state: OutlineFailed, where: "templates/a.yaml", files: map[string]string{"templates/a.yaml": "kind: [\n"}},
		{name: "another Kubernetes", state: OutlineReady, kube: "v1.24.0", chart: "kubeVersion: '<1.25.0-0'\n", files: map[string]string{"templates/a.yaml": config("")}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			out := outlined(t, tc.chart, tc.files, "v1.35.0")
			expect(t, []any{out.State, out.Where, strings.Join(out.Needs, " ")}, []any{tc.state, tc.where, tc.needs})
			if tc.kube != "" {
				expect(t, out.Kube, tc.kube)
			}
		})
	}
}

// OMNIVIEW_CHARTS is a folder with packages of real charts.
func TestOutlinesOfRealCharts(t *testing.T) {
	files, _ := filepath.Glob(os.Getenv("OMNIVIEW_CHARTS") + "/*.tgz")
	if os.Getenv("OMNIVIEW_CHARTS") == "" {
		t.Skip("OMNIVIEW_CHARTS names no folder")
	}
	for _, file := range files {
		data, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		c, problem := load(data)
		if problem != "" {
			t.Fatal(file, problem)
		}
		began := time.Now()
		out, err := OutlineChart(t.Context(), data, c.Name(), c.Metadata.Version, "v1.35.0")
		if err != nil {
			t.Fatal(err)
		}
		body, _ := json.Marshal(out)
		t.Logf("%s %s: %s, %d bytes: %s", c.Name(), c.Metadata.Version, time.Since(began).Round(time.Millisecond), len(body), body)
	}
}
