package helmreleases

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"maps"
	"slices"
	"strings"
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/helmtest"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
)

func packageOf(t *testing.T, files map[string]string) host.Package {
	t.Helper()
	var out bytes.Buffer
	zip := gzip.NewWriter(&out)
	archive := tar.NewWriter(zip)
	for name, body := range files {
		if err := archive.WriteHeader(&tar.Header{Name: name, Mode: 0o600, Size: int64(len(body)), Typeflag: tar.TypeReg}); err != nil {
			t.Fatal(err)
		}
		if _, err := archive.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	_, _ = archive.Close(), zip.Close()
	sum := sha256.Sum256(out.Bytes())
	return host.Package{Data: out.Bytes(), Origin: "lab", Digest: "sha256:" + hex.EncodeToString(sum[:])}
}

// toCopy is a release of a cluster with values of each kind, and the chart that a new one is made of.
func toCopy(t *testing.T) *lent {
	config := map[string]any{
		"replicas": 3, "password": "canary-1", "greeting": "canary-22-in-a-secret", "host": "shop.canary.example", "canaryname": "x",
		"db": map[string]any{"password": "canary-3", "size": 1234567890}, "extraEnv": []any{map[string]any{"name": "canaryname", "value": "canary-4"}},
	}
	l := lending(t, helmtest.Release("pay", "web", 4, "deployed", map[string]any{
		"config":   config,
		"manifest": "apiVersion: v1\nkind: Secret\nmetadata: {name: s}\ndata: {x: " + base64.StdEncoding.EncodeToString([]byte("canary-22-in-a-secret")) + "}\n",
	}))
	made := packageOf(t, map[string]string{
		"web/Chart.yaml":              "apiVersion: v2\nname: web\nversion: 1.0.0\ndependencies: [{name: store, version: 1.0.0, alias: db}]\n",
		"web/values.yaml":             "replicas: 1\npassword: ''\ngreeting: ''\nhost: ''\nextraEnv: []\n",
		"web/charts/store/Chart.yaml": "apiVersion: v2\nname: store\nversion: 1.0.0\n", "web/charts/store/values.yaml": "password: ''\nsize: 1\n",
	})
	l.charts = func(host.ChartRef) (host.Package, error) { return made, nil }
	return l
}

func (l *lent) copyPlan(action string, more map[string]any) (map[string]any, error) {
	l.t.Helper()
	answer, err := l.ask("stg-eu", "pay", "web", lendAction, map[string]any{"connection": "prod-us"})
	if err != nil {
		l.t.Fatal(err)
	}
	input := map[string]any{"copy": answer.Map["ticket"].String, "source": "repository", "repository": "lab", "chart": "web", "version": "1.0.0"}
	for name, value := range more {
		input[name] = value
	}
	got, err := l.ask("prod-us", "shop", "", action, input)
	if err != nil {
		return nil, err
	}
	native, err := resource.NativeFromValue(got)
	if err != nil {
		l.t.Fatal(err)
	}
	body, _ := json.Marshal(native)
	if strings.Contains(string(body), "canary") {
		l.t.Errorf("the answer tells what it must not: %s", body)
	}
	out, _ := native.(map[string]any)
	return out, nil
}

func pathsIn(answer map[string]any, list string) (out []string) {
	all, _ := answer[list].([]any)
	for _, it := range all {
		v := it.(map[string]any)
		out = append(out, strings.TrimSpace(v["path"].(string)+" "+v["why"].(string)+" "+v["decided"].(string)))
	}
	slices.Sort(out)
	return out
}

func TestACopyLeavesOutWhatBelongsToItsPlace(t *testing.T) {
	l := toCopy(t)
	got, err := l.copyPlan(copyAction, nil)
	if err != nil {
		t.Fatal(err)
	}
	if left := pathsIn(got, "left"); !slices.Equal(left, []string{"db.password secret", "extraEnv unknown", "greeting unknown", "host address", "password secret"}) {
		t.Errorf("%q", left)
	}
	if over := pathsIn(got, "copied"); !slices.Equal(over, []string{"db.size", "replicas"}) {
		t.Errorf("%q", over)
	}
	if got["unnamed"] != int64(1) || got["open"] != int64(6) {
		t.Errorf("%v", got)
	}
	// A person decides: one is typed, the others take the default. A value that would go over can stay too.
	got, err = l.copyPlan(copyAction, map[string]any{"values": "password: canary-9\n", "leave": []any{"db.password", "extraEnv", "greeting", "host", "replicas"}, "leaveUnnamed": true})
	if err != nil {
		t.Fatal(err)
	}
	if left := pathsIn(got, "left"); got["open"] != int64(0) || !slices.Contains(left, "password secret typed") || !slices.Contains(left, "host address default") || !slices.Contains(pathsIn(got, "copied"), "replicas  default") {
		t.Errorf("%v", got)
	}
}

// A place that a person emptied is decided, and it is no value of theirs. The plan says what comes of it, by its name alone.
func TestACopySaysWhichValuesWereLeftEmpty(t *testing.T) {
	l := toCopy(t)
	typed := map[string]any{"name": "web", "values": "password:\nreplicas:\ndb: {password: null, size: null}\n", "leave": []any{"extraEnv", "greeting", "host"}, "leaveUnnamed": true, "createNamespace": true}
	plan, err := l.copyPlan(planInstall, typed)
	if err != nil {
		t.Fatal(err)
	}
	table := plan["copy"].(map[string]any)
	if left := pathsIn(table, "left"); table["open"] != int64(0) || !slices.Contains(left, "password secret empty") || !slices.Contains(left, "db.password secret empty") {
		t.Errorf("%q", left)
	}
	if over := pathsIn(table, "copied"); !slices.Equal(over, []string{"db.size  empty", "replicas  empty"}) {
		t.Errorf("%q", over)
	}
	var said []string
	for _, it := range plan["values"].(map[string]any)["issues"].([]any) {
		if issue := it.(map[string]any); issue["id"] == "empty" {
			said = append(said, issue["path"].(string)+" "+issue["becomes"].(string))
		}
	}
	slices.Sort(said)
	if !slices.Equal(said, []string{"db.password nothing", "db.size nothing", "password nothing", "replicas nothing"}) {
		t.Errorf("%q %v", said, slices.DeleteFunc(plan["checks"].([]any), func(it any) bool { return it.(map[string]any)["state"] == "pass" }))
	}
	if text, _ := json.Marshal(plan); strings.Contains(string(text), "canary") {
		t.Errorf("the plan tells a value: %s", text)
	}
}

func TestNothingIsPlannedWhileAValueWaits(t *testing.T) {
	l := toCopy(t)
	_, err := l.copyPlan(planInstall, map[string]any{"name": "web", "leave": []any{"db.password", "extraEnv", "greeting"}, "values": "password: a\n"})
	if resource.ErrorCode(err) != "INVALID_INPUT" || !strings.Contains(err.Error(), "2 values are open.") {
		t.Error(err)
	}
}

func TestATicketForACopyIsForNothingElse(t *testing.T) {
	l := toCopy(t)
	answer, err := l.ask("stg-eu", "pay", "web", lendAction, map[string]any{"connection": "prod-us"})
	if err != nil {
		t.Fatal(err)
	}
	l.refused("comparing with it", l.compare(answer.Map["ticket"].String))
	compare := l.ticket()
	_, err = l.copyPlan(copyAction, map[string]any{"copy": compare})
	l.refused("copying with that of a comparison", err)
	if _, err := l.StopConnection(t.Context(), "stg-eu"); err != nil {
		t.Fatal(err)
	}
	_, err = l.ask("prod-us", "shop", "", copyAction, map[string]any{"copy": answer.Map["ticket"].String, "source": "repository", "repository": "lab", "chart": "web", "version": "1.0.0"})
	l.refused("after its connection was closed", err)
}

// Without a ticket it would be an install with the defaults of the chart, and nobody would say so.
func TestACopyWithoutItsReleaseIsRefused(t *testing.T) {
	for _, action := range []string{copyAction, planInstall} {
		for _, more := range []map[string]any{{"copy": ""}, {"leave": []any{"host"}}, {"leaveUnnamed": true}, {"leaveUnnamed": false}} {
			input := map[string]any{"source": "repository", "repository": "lab", "chart": "web", "version": "1.0.0"}
			if action == planInstall {
				input["name"] = "web"
			} else if _, given := more["copy"]; !given {
				continue // The schema asks for it.
			}
			maps.Copy(input, more)
			if _, err := toCopy(t).ask("prod-us", "shop", "", action, input); resource.ErrorCode(err) != "INVALID_INPUT" || !strings.Contains(err.Error(), "Choose the release to copy.") {
				t.Errorf("%s with %v: %v", action, more, err)
			}
		}
	}
}

func TestACopySaysHowItsReleaseStands(t *testing.T) {
	for _, status := range []string{"deployed", "failed", "pending-install", "uninstalled"} {
		l := lending(t, helmtest.Release("pay", "web", 4, status, map[string]any{"config": map[string]any{"replicas": 3}}))
		made := packageOf(t, map[string]string{"web/Chart.yaml": "apiVersion: v2\nname: web\nversion: 1.0.0\n", "web/values.yaml": "replicas: 1\n"})
		l.charts = func(host.ChartRef) (host.Package, error) { return made, nil }
		got, err := l.copyPlan(copyAction, nil)
		if err != nil {
			t.Fatal(err)
		}
		if from := got["from"].(map[string]any); from["status"] != status || from["uid"] == "" {
			t.Errorf("%s: %v", status, from)
		}
	}
}
