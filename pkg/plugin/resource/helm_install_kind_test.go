package resource

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"

	"github.com/omniview/kubernetes/pkg/plugin/helm"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases"
)

// installLab is an empty namespace, and a repository that has the chart web 2.0.0.
type installLab struct{ *upgradeLab }

func newInstallLab(t *testing.T, name string) *installLab {
	l := &installLab{&upgradeLab{rollbackLab: newRollbackLab(t, "in-"+name)}}
	l.source()
	return l
}

// adds puts files into the chart.
func (l *installLab) adds(files map[string]string) {
	for name, text := range files {
		at := filepath.Join(l.dir, "chart", name)
		require.NoError(l.t, os.MkdirAll(filepath.Dir(at), 0o755))
		require.NoError(l.t, os.WriteFile(at, []byte(text), 0o600))
	}
	l.pack("2.0.0")
	l.repo("update")
}

func (l *installLab) plan(values string, options map[string]any) map[string]any {
	l.t.Helper()
	input := map[string]any{"name": "web", "source": "repository", "repository": "lab", "chart": "web", "version": "2.0.0", "values": values, "timeoutSeconds": 60}
	for name, value := range options {
		if input[name] = value; value == nil {
			delete(input, name)
		}
	}
	plan, err := l.call(helm.ReleaseType, "helm.release.install.plan", input)
	require.NoError(l.t, err)
	return plan
}

func (l *installLab) objects() string {
	return l.in("get", "configmaps,deployments,jobs", "-l", "app.kubernetes.io/managed-by=Helm", "-o", "name")
}

func outcomeIn(run map[string]any, name string) any {
	return run["outcome"].(map[string]any)[name]
}

func TestKindInstallPlain(t *testing.T) {
	l := newInstallLab(t, "plain")
	l.adds(map[string]string{"templates/NOTES.txt": "The color is {{ .Values.color }}.\nIt runs in the namespace of the release.\n"})
	plan := l.plan("color: blue\n", nil)
	l.keep("plan", plan)
	require.Equal(t, map[string]any{"create": int64(3), "exists": int64(0), "unknown": int64(0)}, plan["counts"])
	require.Empty(t, l.objects(), "a dry run changed something")
	run := l.follow()
	require.NoError(t, <-l.start(plan))
	l.keep("run-succeeded", l.ends(run, "succeeded", "deployed"))
	require.Equal(t, "deployed", l.history())
	require.Equal(t, "blue", l.color())
	require.Contains(t, l.client("helm", "status", "web"), "The color is blue.")
	require.JSONEq(t, `{"color":"blue"}`, l.client("helm", "get", "values", "web", "-o", "json"))
	taken := l.plan("", nil)
	l.keep("plan-name-taken", taken)
	require.Equal(t, "fail: A release has this name: r1 is deployed.", checkOf(taken, "name"))
	require.Equal(t, map[string]any{"storage": "secret", "revision": int64(1), "status": "deployed"}, taken["taken"])
	l.upgrade("helm", "color=green") // Helm 3 goes on from it, and Helm 4 after it.
	require.Equal(t, "green", l.color())
	if client := os.Getenv("HELM_ROLLBACK_HELM4"); client != "" {
		require.Contains(t, l.client(client, "get", "manifest", "web", "--revision", "1"), "canary-blue")
		l.upgrade(client, "color=grey")
		require.Equal(t, "grey", l.color())
		l.client(client, "uninstall", "web", "--keep-history")
	} else {
		l.client("helm", "uninstall", "web", "--keep-history")
	}
	kept := l.plan("", nil)
	l.keep("plan-history-kept", kept)
	require.Equal(t, "fail: The history of an uninstalled release has this name.", checkOf(kept, "name"))
}

func TestKindInstallInConfigMaps(t *testing.T) {
	l := newInstallLab(t, "configmaps")
	l.store = "configmap"
	require.NoError(t, <-l.start(l.plan("color: blue", map[string]any{"storage": "configmap"})))
	require.Equal(t, "deployed", l.history())
	require.Empty(t, l.in("get", "secrets", "-l", "owner=helm", "-o", "name"))
	require.Contains(t, checkOf(l.plan("", nil), "name"), "fail: ", "a name in the other store is taken as well")
}

func TestKindInstallIntoANewNamespace(t *testing.T) {
	l := newInstallLab(t, "namespace")
	l.kubectl("delete", "namespace", l.namespace)
	plan := l.plan("", nil)
	l.keep("plan-no-namespace", plan)
	require.Contains(t, checkOf(plan, "namespace"), "fail: The namespace does not exist.")
	plan = l.plan("color: blue\nevent: pre-install\nhook: exit 0\n", map[string]any{"createNamespace": true})
	l.keep("plan-new-namespace", plan)
	require.Equal(t, []string{"unknown", "unknown", "unknown"}, []string{strings.Split(checkOf(plan, "dryRun"), ":")[0], strings.Split(checkOf(plan, "hooks"), ":")[0], strings.Split(checkOf(plan, "storage"), ":")[0]})
	run := l.follow()
	require.NoError(t, <-l.start(plan))
	l.keep("run-new-namespace", l.ends(run, "succeeded", "deployed"))
	require.Equal(t, l.namespace, l.kubectl("get", "namespace", l.namespace, "-o", "jsonpath={.metadata.labels.name}"), "as Helm labels it")
}

func TestKindInstallTakesNothingOver(t *testing.T) {
	l := newInstallLab(t, "exists")
	l.in("create", "configmap", "web-config", "--from-literal=color=mine")
	plan := l.plan("", nil)
	l.keep("plan-object-exists", plan)
	require.Equal(t, "fail: ConfigMap/web-config exists. No release owns it.", checkOf(plan, "exists"))
	l.in("annotate", "configmap", "web-config", "meta.helm.sh/release-name=web", "meta.helm.sh/release-namespace="+l.namespace)
	l.in("label", "configmap", "web-config", "app.kubernetes.io/managed-by=Helm")
	require.Equal(t, "fail: ConfigMap/web-config exists. An earlier release of this name left it.", checkOf(l.plan("", nil), "exists"))
	l.in("delete", "configmap", "web-config")

	plan = l.plan("", nil)
	l.in("create", "configmap", "web-config", "--from-literal=color=mine")
	require.Equal(t, "CONFLICT", resourcev2.ErrorCode(<-l.start(plan)))
	require.Equal(t, "mine", l.color())
	l.in("delete", "configmap", "web-config")

	w := &way{} // It appears after the last look, while the run is at work.
	l.by(w)
	run := l.follow()
	plan = l.plan("", nil)
	var once atomic.Bool
	w.before = func(method, path string) {
		if method == http.MethodPost && strings.HasSuffix(path, "/configmaps") && once.CompareAndSwap(false, true) {
			l.in("create", "configmap", "web-config", "--from-literal=color=mine")
		}
	}
	require.Error(t, <-l.start(plan))
	last := l.ends(run, "failed", "objectTaken")
	l.keep("run-object-taken", last)
	require.Equal(t, "mine", l.color())
	require.Equal(t, "failed", l.history())
	require.NotContains(t, outcomeIn(last, "left"), "ConfigMap/web-config")
}

func TestKindInstallIsRefusedByTheCluster(t *testing.T) {
	l := newInstallLab(t, "quota")
	l.in("create", "quota", "few", "--hard=configmaps=1")
	l.until("the quota counts", func() bool { return l.in("get", "quota", "few", "-o", "jsonpath={.status.used.configmaps}") == "1" })
	plan := l.plan("", nil)
	l.keep("plan-quota", plan)
	require.Contains(t, checkOf(plan, "dryRun"), "fail: The API server refuses")
	require.Contains(t, mustJSON(t, plan["objects"]), "It is more than the quota of the namespace allows.")
}

func TestKindInstallHooks(t *testing.T) {
	for name, c := range map[string]struct{ event, hook, failure, state, code, uninstalled, history string }{
		"pass":           {"pre-install", "exit 0", "leave", "succeeded", "deployed", "no", "deployed"},
		"fail":           {"pre-install", "echo canary; exit 1", "leave", "failed", "hookFailed", "no", "failed"},
		"fail-and-undo":  {"pre-install", "exit 1", "uninstall", "failed", "hookFailed", "succeeded", ""},
		"hang":           {"pre-install", "sleep 3600", "uninstall", "failed", "hookTimedOut", "succeeded", ""},
		"fail-after":     {"post-install", "exit 1", "leave", "failed", "hookFailed", "no", "failed"},
		"after-and-undo": {"post-install", "exit 1", "uninstall", "failed", "hookFailed", "succeeded", ""},
	} {
		t.Run(name, func(t *testing.T) {
			l := newInstallLab(t, "hook-"+name)
			run := l.follow()
			plan := l.plan(fmt.Sprintf("color: blue\nevent: %s\nhook: %q\n", c.event, c.hook), map[string]any{"onFailure": c.failure})
			err := <-l.start(plan)
			require.Equal(t, c.state == "succeeded", err == nil, "%v", err)
			last := l.ends(run, c.state, c.code)
			l.keep("run-hook-"+name, last)
			require.Equal(t, c.uninstalled, outcomeIn(last, "uninstalled"))
			if c.history != "" {
				require.Equal(t, c.history, l.history())
				return
			}
			l.keep("plan-hook-"+name, plan)
			require.Nil(t, last["record"])
			require.Empty(t, outcomeIn(last, "left"))
			require.Empty(t, l.objects())
			require.Empty(t, l.in("get", "secrets", "-l", "owner=helm", "-o", "name"))
			l.upgrade("helm", "color=green") // The name is free again.
		})
	}
}

func (l *installLab) definition(group string) map[string]string {
	return map[string]string{
		"crds/thing.yaml": strings.ReplaceAll(restlessDefinition, "upgrade-lab.test", group),
		"templates/thing.yaml": `{{ if .Capabilities.APIVersions.Has "` + group + `/v1/Thing" }}
apiVersion: ` + group + `/v1
kind: Thing
metadata: {name: one}
{{ end }}`,
	}
}

func TestKindInstallDefinitions(t *testing.T) {
	const group = "install-lab.test"
	l := newInstallLab(t, "definitions")
	t.Cleanup(func() { l.kubectl("delete", "crd", "things."+group, "--ignore-not-found") })
	l.adds(l.definition(group))
	require.Contains(t, checkOf(l.plan("", map[string]any{"skipCrds": true}), "render"), "3 objects")

	plan := l.plan("event: post-install\nhook: exit 1\n", map[string]any{"onFailure": "uninstall"})
	l.keep("plan-definitions", plan)
	require.Equal(t, false, plan["ready"], "nobody knows what goes with a custom object")
	require.Contains(t, checkOf(plan, "dryRun"), "unknown: Not tried yet: Thing/one.")
	plan = l.plan("event: post-install\nhook: exit 1\n", map[string]any{"onFailure": "uninstall", "deletesData": true})
	run := l.follow()
	require.Error(t, <-l.start(plan))
	last := l.ends(run, "failed", "hookFailed")
	l.keep("run-uninstalled", last)
	require.Equal(t, []any{"succeeded", []any{"CustomResourceDefinition/things." + group}}, []any{outcomeIn(last, "uninstalled"), outcomeIn(last, "left")})
	require.NotEmpty(t, l.kubectl("get", "crd", "things."+group, "-o", "name"))
	require.Empty(t, l.in("get", "things."+group, "-o", "name"))

	plan = l.plan("", nil)
	l.keep("plan-definitions-exist", plan)
	require.Equal(t, "leave", plan["crds"].([]any)[0].(map[string]any)["action"])
	require.Contains(t, checkOf(plan, "dryRun"), "pass: ")
	require.NoError(t, <-l.start(plan))
	require.NotEmpty(t, l.in("get", "things."+group, "one", "-o", "name"))
}

func TestKindInstallStops(t *testing.T) {
	stopping := func(l *installLab, run func() map[string]any) {
		_, _ = l.call(helmreleases.RunType, "helm.run.stop", map[string]any{"run": run()["run"]})
	}
	t.Run("before the first change", func(t *testing.T) {
		l := newInstallLab(t, "stop-before")
		run := l.follow()
		done := l.start(l.plan("many: 150", nil))
		l.until("it checks the plan", func() bool { return run()["phase"] == "check" })
		stopping(l, run)
		require.Error(t, <-done)
		l.keep("run-stopped-before", l.ends(run, "stopped", "stoppedByPerson"))
		require.Empty(t, l.in("get", "secrets", "-l", "owner=helm", "-o", "name"))
		require.Empty(t, l.objects())
	})
	t.Run("during the definitions", func(t *testing.T) {
		const group = "install-stop.test"
		l := newInstallLab(t, "stop-crds")
		t.Cleanup(func() { l.kubectl("delete", "crd", "things."+group, "--ignore-not-found") })
		l.adds(l.definition(group))
		w := &way{}
		l.by(w)
		run := l.follow()
		w.before = func(method, path string) {
			if method == http.MethodPost && strings.HasSuffix(path, "/customresourcedefinitions") {
				l.until("the run is told", func() bool { return run()["phase"] == "crds" })
				stopping(l, run)
			}
		}
		require.Error(t, <-l.start(l.plan("", nil)))
		last := l.ends(run, "stopped", "stoppedByPerson")
		l.keep("run-stopped-in-definitions", last)
		require.Equal(t, "failed", l.history())
		require.Empty(t, l.objects())
	})
	t.Run("during a hook", func(t *testing.T) {
		l := newInstallLab(t, "stop-hook")
		run := l.follow()
		done := l.start(l.plan("event: pre-install\nhook: sleep 20\n", map[string]any{"onFailure": "uninstall"}))
		l.until("the hook runs", func() bool { return run()["phase"] == "before" && run()["waiting"] != nil })
		stopping(l, run)
		require.Error(t, <-done)
		last := l.ends(run, "stopped", "stoppedByPerson")
		l.keep("run-stopped-in-hook", last)
		require.Equal(t, []any{"no", []any{"Job/web-hook"}}, []any{outcomeIn(last, "uninstalled"), outcomeIn(last, "left")})
		require.Equal(t, "failed", l.history())
	})
	t.Run("while it applies", func(t *testing.T) {
		l := newInstallLab(t, "stop-apply")
		run := l.follow()
		done := l.start(l.plan("many: 150", map[string]any{"onFailure": "uninstall"}))
		made := func() int {
			return len(strings.Fields(l.in("get", "configmaps", "-l", "app.kubernetes.io/managed-by=Helm", "-o", "name")))
		}
		l.until("some objects are made", func() bool { return strings.Count(mustJSON(t, run()["steps"]), `"created"`) > 20 })
		stopping(l, run)
		require.Error(t, <-done)
		last := l.ends(run, "stopped", "stoppedByPerson")
		l.keep("run-stopped-in-apply", last)
		n := made()
		time.Sleep(2 * time.Second)
		require.Equal(t, n, made())
		require.Len(t, outcomeIn(last, "left"), n)
		require.Less(t, n, 152)
		require.Equal(t, "failed", l.history())
	})
	t.Run("while it waits", func(t *testing.T) {
		l := newInstallLab(t, "stop-wait")
		run := l.follow()
		done := l.start(l.plan("image: registry.k8s.io/pause:no-such-tag", nil))
		l.until("it waits", func() bool { return run()["phase"] == "wait" })
		l.keep("run-waiting", run())
		stopping(l, run)
		require.Error(t, <-done)
		l.ends(run, "stopped", "stoppedByPerson")
		require.Equal(t, "failed", l.history())
	})
	t.Run("while it uninstalls", func(t *testing.T) {
		l := newInstallLab(t, "stop-undo")
		run := l.follow()
		done := l.start(l.plan("many: 150\nevent: post-install\nhook: exit 1\n", map[string]any{"onFailure": "uninstall"}))
		l.until("it uninstalls", func() bool { return run()["phase"] == "uninstall" })
		l.keep("run-uninstalling", run())
		stopping(l, run)
		require.Error(t, <-done)
		last := l.ends(run, "failed", "hookFailed")
		l.keep("run-stopped-in-uninstall", last)
		if outcomeIn(last, "uninstalled") != "succeeded" { // It can be faster than the stop.
			require.Equal(t, "stopped", outcomeIn(last, "uninstalled"))
			require.Equal(t, "failed", l.history())
			hooks := l.in("get", "jobs", "-o", "name") // Helm gives them no label.
			require.Len(t, outcomeIn(last, "left"), len(strings.Fields(l.objects()))+len(strings.Fields(hooks)))
		}
	})
	t.Run("because the connection is closed", func(t *testing.T) {
		l := newInstallLab(t, "stop-close")
		run := l.follow()
		done := l.start(l.plan("event: pre-install\nhook: sleep 20\n", nil))
		l.until("the hook runs", func() bool { return run()["phase"] == "before" })
		_, err := l.provider.StopConnection(t.Context(), "lab")
		require.NoError(t, err)
		require.Error(t, <-done)
		require.Equal(t, "failed", l.history())
	})
}

func TestKindInstallThatNeverGetsReady(t *testing.T) {
	l := newInstallLab(t, "unready")
	run := l.follow()
	require.Error(t, <-l.start(l.plan("image: registry.k8s.io/pause:no-such-tag\n", map[string]any{"onFailure": "uninstall"})))
	last := l.ends(run, "failed", "notReady")
	l.keep("run-never-ready", last)
	require.Equal(t, "succeeded", outcomeIn(last, "uninstalled"))
	require.Empty(t, l.objects())
}

func TestKindInstallLosesAnAnswer(t *testing.T) {
	for _, path := range []string{"/secrets", "/configmaps"} {
		l := newInstallLab(t, "lost-"+path[1:])
		w := &way{}
		l.by(w)
		run := l.follow()
		plan := l.plan("", nil)
		w.lose = first(http.MethodPost, path)
		err := <-l.start(plan)
		if path == "/secrets" {
			require.NoError(t, err)
			l.ends(run, "succeeded", "deployed")
			require.Equal(t, "deployed", l.history())
			continue
		}
		require.Error(t, err)
		last := l.ends(run, "failed", "clusterLost")
		l.keep("run-lost-answer", last)
		require.Len(t, outcomeIn(last, "left"), len(strings.Fields(l.objects())))
		require.Equal(t, "failed", l.history())
	}
}

func TestKindInstallOfADeadPlugin(t *testing.T) {
	const values = "many: 150"
	if namespace := os.Getenv("HELM_INSTALL_VICTIM"); namespace != "" {
		l := &installLab{&upgradeLab{rollbackLab: &rollbackLab{t: t, config: os.Getenv("HELM_ROLLBACK_KUBECONFIG"), namespace: namespace, dir: t.TempDir()}}}
		l.helmFixture = l.connect(l.config)
		t.Error("the plugin was not killed: ", <-l.start(l.plan(values, nil)))
		return
	}
	l := newInstallLab(t, "dead")
	victim := exec.Command(os.Args[0], "-test.run=^TestKindInstallOfADeadPlugin$")
	victim.Env = append(os.Environ(), "HELM_INSTALL_VICTIM="+l.namespace)
	require.NoError(t, victim.Start())
	made := func() int { return len(strings.Fields(l.objects())) }
	l.until("some objects are made", func() bool { return made() > 5 })
	require.NoError(t, victim.Process.Kill())
	_ = victim.Wait()
	t.Log(made(), "of 153 were made")
	require.Less(t, made(), 153)
	run := l.follow()
	l.until("the page is told", func() bool { return run()["state"] == "unknown" })
	l.keep("stored-pending", run())
	require.Equal(t, "fail: A release has this name: r1 is pending-install.", checkOf(l.plan(values, nil), "name"))
	recovery, err := l.call(helm.ReleaseType, "helm.release.recovery.plan", map[string]any{})
	require.NoError(t, err)
	l.keep("recovery-plan", recovery)
	require.NoError(t, <-l.start(recovery))
	require.Equal(t, "failed", l.history())
	l.client("helm", "uninstall", "web")
	require.Zero(t, made())
	require.NoError(t, <-l.start(l.plan(values, nil)))
}

// recordIn is what Helm stored, as JSON.
func (l *installLab) recordIn() map[string]any {
	l.t.Helper()
	text := l.in("get", "secret", "sh.helm.release.v1.web.v1", "-o", "go-template={{.data.release | base64decode}}")
	packed, err := base64.StdEncoding.DecodeString(text)
	require.NoError(l.t, err)
	zip, err := gzip.NewReader(bytes.NewReader(packed))
	require.NoError(l.t, err)
	body, err := io.ReadAll(zip)
	require.NoError(l.t, err)
	var out map[string]any
	require.NoError(l.t, json.Unmarshal(body, &out))
	return out
}

// live is every object of the manifest as the cluster has it, without what no two objects share.
func (l *installLab) live() map[string]any {
	l.t.Helper()
	at := filepath.Join(l.dir, "manifest.yaml")
	require.NoError(l.t, os.WriteFile(at, []byte(l.client("helm", "get", "manifest", "web")), 0o600))
	// An object can name another namespace, so this one is only the default.
	config := filepath.Join(l.dir, "config")
	require.NoError(l.t, os.WriteFile(config, []byte(l.kubectl("config", "view", "--raw")), 0o600))
	l.kubectl("--kubeconfig", config, "config", "set-context", "--current", "--namespace", l.namespace)
	var list struct{ Items []map[string]any }
	require.NoError(l.t, json.Unmarshal([]byte(l.kubectl("--kubeconfig", config, "get", "-f", at, "-o", "json", "--show-managed-fields")), &list))
	out := make(map[string]any)
	for _, object := range list.Items {
		metadata := object["metadata"].(map[string]any)
		var managers []string
		for _, m := range metadata["managedFields"].([]any) {
			if name := m.(map[string]any)["manager"].(string); name == "helm" {
				managers = append(managers, name+" "+m.(map[string]any)["operation"].(string))
			}
		}
		for _, name := range []string{"uid", "resourceVersion", "creationTimestamp", "generation", "managedFields", "selfLink"} {
			delete(metadata, name)
		}
		if notes, ok := metadata["annotations"].(map[string]any); ok {
			delete(notes, "deployment.kubernetes.io/revision")
		}
		if spec, ok := object["spec"].(map[string]any); ok && object["kind"] == "Service" {
			delete(spec, "clusterIP")
			delete(spec, "clusterIPs")
			delete(spec, "healthCheckNodePort")
			for _, port := range spec["ports"].([]any) {
				delete(port.(map[string]any), "nodePort")
			}
		}
		if object["kind"] == "ServiceAccount" {
			delete(object, "secrets")
		}
		if object["kind"] == "PersistentVolumeClaim" {
			delete(object["spec"].(map[string]any), "volumeName")
			delete(metadata, "annotations")
		}
		delete(object, "status")
		out[fmt.Sprint(object["apiVersion"], "/", object["kind"], "/", metadata["namespace"], "/", metadata["name"])] = map[string]any{"object": object, "managers": managers}
	}
	return out
}

// differing answers the paths at which two values differ.
func differing(a, b any, at string) []string {
	x, xMap := a.(map[string]any)
	y, yMap := b.(map[string]any)
	if xMap && yMap {
		var out []string
		all := maps.Clone(x)
		maps.Copy(all, y)
		for _, name := range slices.Sorted(maps.Keys(all)) {
			out = append(out, differing(x[name], y[name], at+"."+name)...)
		}
		return out
	}
	if s, ok := a.([]any); ok {
		if r, ok := b.([]any); ok && len(s) == len(r) {
			var out []string
			for i := range s {
				out = append(out, differing(s[i], r[i], fmt.Sprint(at, "[", i, "]"))...)
			}
			return out
		}
	}
	one, _ := json.Marshal(a)
	two, _ := json.Marshal(b)
	if bytes.Equal(one, two) {
		return nil
	}
	return []string{at}
}

// withoutTimes drops the times of the files of a chart, which only Helm 4 stores.
func withoutTimes(value any) {
	switch v := value.(type) {
	case map[string]any:
		delete(v, "modtime")
		delete(v, "schemamodtime")
		for _, inner := range v {
			withoutTimes(inner)
		}
	case []any:
		for _, inner := range v {
			withoutTimes(inner)
		}
	}
}

// Real charts of the public, installed with the Helm client and then here, into the same namespace: the objects and the
// record have to be the same. HELM_UPGRADE_PUBLIC turns it on: it needs a network.
func TestKindInstallAsTheHelmClient(t *testing.T) {
	if os.Getenv("HELM_UPGRADE_PUBLIC") == "" {
		t.Skip("set HELM_UPGRADE_PUBLIC to install public charts")
	}
	for _, c := range []struct {
		name, repository, chart, version, values string
		// random names the parts of paths that differ with each rendering.
		random []string
		four   bool // with the client of Helm 4
	}{
		{name: "podinfo-helm4", repository: "https://stefanprodan.github.io/podinfo", chart: "podinfo", version: "6.9.0", values: "replicaCount: 0\n", random: []string{".hooks["}, four: true}, // Its tests have random names.
		{name: "traefik-helm4", repository: "https://traefik.github.io/charts", chart: "traefik", version: "34.4.1", values: "deployment: {replicas: 0}\n", four: true},
		{name: "podinfo", repository: "https://stefanprodan.github.io/podinfo", chart: "podinfo", version: "6.9.0", values: "replicaCount: 0\n", random: []string{".hooks["}},
		{name: "metrics-server", repository: "https://kubernetes-sigs.github.io/metrics-server", chart: "metrics-server", version: "3.12.2", values: "replicas: 0\napiService: {create: false}\n"},
		{name: "ingress-nginx", repository: "https://kubernetes.github.io/ingress-nginx", chart: "ingress-nginx", version: "4.12.1", values: "controller: {replicaCount: 0, admissionWebhooks: {enabled: false}}\n"},
		{name: "cert-manager", repository: "https://charts.jetstack.io", chart: "cert-manager", version: "v1.17.1", values: "replicaCount: 0\nwebhook: {replicaCount: 0}\ncainjector: {replicaCount: 0}\nstartupapicheck: {enabled: false}\ncrds: {enabled: false}\n"},
		{name: "external-secrets", repository: "https://charts.external-secrets.io", chart: "external-secrets", version: "0.14.4", values: "replicaCount: 0\ninstallCRDs: false\nwebhook: {create: false}\ncertController: {create: false}\n"},
		{name: "traefik", repository: "https://traefik.github.io/charts", chart: "traefik", version: "34.4.1", values: "deployment: {replicas: 0}\n"},
		{name: "grafana", repository: "https://grafana.github.io/helm-charts", chart: "grafana", version: "8.10.4", values: "replicas: 0\n", random: []string{"admin-password", "checksum/secret", ".manifest"}},
		{name: "vault", repository: "https://helm.releases.hashicorp.com", chart: "vault", version: "0.29.1", values: "server: {standalone: {enabled: false}, enabled: false}\ninjector: {replicas: 0}\n"},
		{name: "argo-cd", repository: "https://argoproj.github.io/argo-helm", chart: "argo-cd", version: "7.8.13", values: "crds: {install: false}\nredisSecretInit: {enabled: false}\ncontroller: {replicas: 0}\nserver: {replicas: 0}\nrepoServer: {replicas: 0}\nredis: {enabled: false}\nexternalRedis: {host: none}\napplicationSet: {replicas: 0}\ndex: {enabled: false}\nnotifications: {enabled: false}\n"},
		{name: "kube-prometheus-stack", repository: "https://prometheus-community.github.io/helm-charts", chart: "kube-prometheus-stack", version: "70.4.2", values: "grafana: {enabled: false}\nkube-state-metrics: {replicas: 0}\nprometheus-node-exporter: {enabled: false}\nnodeExporter: {enabled: false}\nprometheusOperator: {admissionWebhooks: {enabled: false}, tls: {enabled: false}, kubeletService: {enabled: false}}\nprometheus: {prometheusSpec: {replicas: 0}}\nalertmanager: {alertmanagerSpec: {replicas: 0}}\n"},
		{name: "postgresql", repository: "oci://registry-1.docker.io/bitnamicharts/postgresql", chart: "postgresql", version: "16.0.6", values: "primary: {persistence: {enabled: false}}\n", random: []string{"postgres-password", ".manifest"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			l := newInstallLab(t, "as-"+c.name)
			before := strings.Fields(l.kubectl("get", "crds", "-o", "name"))
			drop := func() {
				for _, name := range strings.Fields(l.kubectl("get", "crds", "-o", "name")) {
					if !slices.Contains(before, name) {
						l.kubectl("delete", name)
					}
				}
			}
			t.Cleanup(func() { _, _ = l.command("helm", "-n", l.namespace, "uninstall", "web"); drop() })
			reference, input := c.repository, map[string]any{"version": c.version, "chart": nil, "repository": nil, "source": "oci", "reference": c.repository, "wait": "hooks"}
			if !strings.HasPrefix(c.repository, "oci:") {
				l.repo("add", "public", c.repository)
				reference = "public/" + c.chart
				delete(input, "reference")
				input["source"], input["repository"], input["chart"] = "repository", "public", c.chart
			}
			file := filepath.Join(l.dir, "values.yaml")
			require.NoError(t, os.WriteFile(file, []byte(c.values), 0o600))
			client, arguments := "helm", []string{"install", "web", reference, "--version", c.version, "-f", file, "--repository-config", os.Getenv("HELM_REPOSITORY_CONFIG"), "--repository-cache", os.Getenv("HELM_REPOSITORY_CACHE")}
			if c.four {
				client, arguments = os.Getenv("HELM_ROLLBACK_HELM4"), append(arguments, "--server-side=false")
			}
			l.client(client, arguments...)
			theirs, stored := l.live(), l.recordIn()
			l.client("helm", "uninstall", "web", "--wait")
			drop()
			l.helmFixture = l.connect(l.config) // The catalog has no kinds of the client's definitions any more.

			start := time.Now()
			plan := l.plan(c.values, input)
			took := time.Since(start).Round(time.Millisecond)
			l.keep("plan-public-"+c.name, plan)
			require.Equal(t, true, plan["ready"], "%s", mustJSON(t, plan["checks"]))
			require.NoError(t, <-l.start(plan))
			ours, record := l.live(), l.recordIn()
			allowed := func(path string) bool {
				return slices.ContainsFunc(c.random, func(part string) bool { return strings.Contains(path, part) })
			}
			var other []string
			for _, path := range differing(theirs, ours, "") {
				if !allowed(path) {
					other = append(other, path)
				}
			}
			require.Empty(t, other, "objects that differ from those of the client")
			require.Equal(t, "csa", record["apply_method"])
			if !c.four {
				delete(record, "apply_method")
				withoutTimes(record)
			}
			for _, r := range []map[string]any{stored, record} {
				// Helm 3 also writes documents of comments alone, other empty lines, and the defaults that are null.
				packed := func(of map[string]any) {
					if !c.four {
						of["manifest"] = strings.Join(slices.DeleteFunc(strings.Split(of["manifest"].(string), "\n"), func(line string) bool {
							line = strings.TrimSpace(line)
							return line == "" || line == "---" || strings.HasPrefix(line, "#") || strings.HasSuffix(line, ": null")
						}), "\n")
					}
				}
				packed(r)
				info := r["info"].(map[string]any)
				delete(info, "first_deployed")
				delete(info, "last_deployed")
				delete(info, "deleted")
				hooks, _ := r["hooks"].([]any)
				for _, h := range hooks {
					packed(h.(map[string]any))
					delete(h.(map[string]any), "last_run")
				}
			}
			told := slices.DeleteFunc(differing(stored, record, ""), allowed)
			require.Empty(t, told, "parts of the record that differ from that of the client")
			t.Logf("%s %s: %d objects, planned in %s, %s", c.chart, c.version, len(ours), took, plan["summary"])
		})
	}
}
