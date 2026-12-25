package resource

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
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

// upgradeLab is a release of the chart web 1.0.0, and a repository that has 2.0.0 of it. HELM_UPGRADE_RECORDS names a
// directory that plans and runs are written to.
type upgradeLab struct {
	*rollbackLab
	charts string
}

func newUpgradeLab(t *testing.T, name string, values ...string) *upgradeLab {
	l := &upgradeLab{rollbackLab: newRollbackLab(t, "up-"+name)}
	l.source()
	l.upgrade("helm", values...)
	return l
}

// source makes the repository, as the Helm client knows it.
func (l *upgradeLab) source() {
	l.charts = filepath.Join(l.dir, "charts")
	l.t.Setenv("HELM_REPOSITORY_CONFIG", filepath.Join(l.dir, "repositories.yaml"))
	l.t.Setenv("HELM_REPOSITORY_CACHE", filepath.Join(l.dir, "cache"))
	l.t.Setenv("HELM_REGISTRY_CONFIG", filepath.Join(l.dir, "registry.json"))
	server := httptest.NewServer(http.FileServer(http.Dir(l.charts)))
	l.t.Cleanup(server.Close)
	require.NoError(l.t, os.MkdirAll(l.charts, 0o755))
	l.pack("2.0.0")
	l.repo("add", "lab", server.URL)
}

func (l *upgradeLab) pack(version string) {
	l.client("helm", "package", filepath.Join(l.dir, "chart"), "--version", version, "--destination", l.charts)
	l.client("helm", "repo", "index", l.charts)
}

func (l *upgradeLab) repo(arguments ...string) {
	l.t.Helper()
	l.client("helm", append(append([]string{"repo"}, arguments...), "--repository-config", os.Getenv("HELM_REPOSITORY_CONFIG"), "--repository-cache", os.Getenv("HELM_REPOSITORY_CACHE"))...)
}

func (l *upgradeLab) plan(values string, options map[string]any) map[string]any {
	l.t.Helper()
	input := map[string]any{"source": "repository", "repository": "lab", "chart": "web", "version": "2.0.0", "values": values, "timeoutSeconds": 60}
	for name, value := range options {
		if input[name] = value; value == nil {
			delete(input, name)
		}
	}
	plan, err := l.call(helm.ReleaseType, "helm.release.upgrade.plan", input)
	require.NoError(l.t, err)
	return plan
}

func (l *upgradeLab) keep(name string, what map[string]any) {
	l.t.Helper()
	if dir := os.Getenv("HELM_UPGRADE_RECORDS"); dir != "" {
		body, err := json.MarshalIndent(what, "", " ")
		require.NoError(l.t, err)
		require.NoError(l.t, os.WriteFile(filepath.Join(dir, name+".json"), append(body, '\n'), 0o600))
	}
}

func (l *upgradeLab) stop(run func() map[string]any) {
	l.t.Helper()
	_, err := l.call(helmreleases.RunType, "helm.run.stop", map[string]any{"run": run()["run"]})
	require.NoError(l.t, err)
}

func TestKindUpgradePlain(t *testing.T) {
	l := newUpgradeLab(t, "plain", "extra=old", "replicas=1")
	l.in("scale", "deployment", "web", "--replicas=3")
	plan := l.plan("color: blue\nextra: new\n", nil)
	l.keep("plan", plan)
	require.Equal(t, map[string]any{"create": int64(1), "change": int64(2), "same": int64(0), "delete": int64(1), "keep": int64(0), "notOurs": int64(0), "gone": int64(0), "unknown": int64(0)}, plan["counts"])
	require.Empty(t, l.in("get", "configmap", "web-new", "--ignore-not-found"), "a dry run changed something")
	run := l.follow()
	require.NoError(t, <-l.start(plan))
	l.keep("run-succeeded", l.ends(run, "succeeded", "deployed"))
	require.Equal(t, "superseded deployed", l.history())
	require.Equal(t, "blue", l.color())
	require.Contains(t, l.client("helm", "status", "web"), "STATUS: deployed")
	require.Contains(t, l.client("helm", "get", "manifest", "web"), "canary-blue")
	require.Contains(t, l.client("helm", "list"), "web-2.0.0")
	require.JSONEq(t, `{"color":"blue","extra":"new","replicas":"1"}`, l.client("helm", "get", "values", "web", "-o", "json"))
	l.client("helm", "upgrade", "web", filepath.Join(l.dir, "chart"), "--reuse-values", "--set", "color=green") // Helm 3 goes on from it.
	require.Equal(t, "green", l.color())
	l.client("helm", "rollback", "web", "2")
	require.Equal(t, "blue", l.color())
	require.Equal(t, "superseded superseded superseded deployed", l.history())
}

func TestKindUpgradeOfValuesOnly(t *testing.T) {
	l := newUpgradeLab(t, "values")
	plan := l.plan("color: blue\n", map[string]any{"source": "release", "repository": nil, "chart": nil, "version": nil})
	l.keep("plan-values-only", plan)
	run := l.follow()
	require.NoError(t, <-l.start(plan))
	l.ends(run, "succeeded", "deployed")
	require.Equal(t, "blue", l.color())
	require.Contains(t, l.client("helm", "list"), "web-1.0.0")
}

func TestKindUpgradeHooks(t *testing.T) {
	for name, c := range map[string]struct{ event, hook, failure, state, code, history, color string }{
		"pass":          {"pre-upgrade", "exit 0", "leave", "succeeded", "deployed", "superseded deployed", "blue"},
		"fail":          {"pre-upgrade", "echo canary; exit 1", "rollback", "failed", "hookFailed", "deployed failed", "red"},
		"hang":          {"pre-upgrade", "sleep 3600", "leave", "failed", "hookTimedOut", "deployed failed", "red"},
		"fail-after":    {"post-upgrade", "exit 1", "leave", "failed", "hookFailed", "deployed failed", "blue"},
		"fail-and-back": {"post-upgrade", "exit 1", "rollback", "failed", "hookFailed", "superseded failed deployed", "red"},
	} {
		t.Run(name, func(t *testing.T) {
			l := newUpgradeLab(t, "hook-"+name)
			run := l.follow()
			plan := l.plan(fmt.Sprintf("color: blue\nevent: %s\nhook: %q\n", c.event, c.hook), map[string]any{"onFailure": c.failure})
			err := <-l.start(plan)
			require.Equal(t, c.state == "succeeded", err == nil, "%v", err)
			l.keep("run-hook-"+name, l.ends(run, c.state, c.code))
			require.Equal(t, c.history, l.history())
			require.Equal(t, c.color, l.color())
			if c.failure == "rollback" {
				l.keep("plan-with-rollback", plan)
			}
			l.upgrade("helm", "color=green") // Nothing is pending, so Helm goes on.
		})
	}
}

func TestKindUpgradeThatNeverGetsReady(t *testing.T) {
	l := newUpgradeLab(t, "unready")
	run := l.follow()
	done := l.start(l.plan("color: blue\nextra: new\nimage: registry.k8s.io/pause:no-such-tag\n", map[string]any{"onFailure": "rollback"}))
	l.until("it waits", func() bool { return run()["phase"] == "wait" })
	l.keep("run-waiting", run())
	l.until("it goes back", func() bool { return run()["rollback"] != nil && run()["ended"] == "" })
	l.keep("run-rolling-back", run())
	require.Error(t, <-done)
	last := l.ends(run, "failed", "notReady")
	l.keep("run-rolled-back", last)
	require.Equal(t, "succeeded", last["outcome"].(map[string]any)["rolledBack"])
	require.Equal(t, "superseded failed deployed", l.history())
	require.Equal(t, "red", l.color())
	require.Empty(t, l.in("get", "configmap", "web-new", "--ignore-not-found"))
	require.NotEmpty(t, l.in("get", "configmap", "web-old", "-o", "name"))
}

// The rollback deletes the Pod that crashed. What it wrote last is there all the same, for the question of the page alone.
func TestKindUpgradeKeepsTheLogOfWhatItRollsBack(t *testing.T) {
	l := newUpgradeLab(t, "crash")
	template := filepath.Join(l.dir, "chart", "templates", "all.yaml")
	body, err := os.ReadFile(template)
	require.NoError(t, err)
	quiet := `{name: web, image: "{{ .Values.image }}",`
	require.Contains(t, string(body), quiet)
	crash := `{name: web, image: "docker.io/kindest/local-path-helper:v20241212-8ac705d0", command: [bash, -c, "echo starting; echo panic: no database; exit 3"],`
	require.NoError(t, os.WriteFile(template, []byte(strings.Replace(string(body), quiet, crash, 1)), 0o600))
	l.pack("2.1.0")
	l.repo("update")
	run := l.follow()
	require.Error(t, <-l.start(l.plan("color: blue\n", map[string]any{"version": "2.1.0", "onFailure": "rollback"})))
	last := l.ends(run, "failed", "notReady")
	require.Equal(t, "succeeded", last["outcome"].(map[string]any)["rolledBack"])
	require.NotContains(t, mustJSON(t, last), "no database")
	require.Contains(t, mustJSON(t, last["rollout"]), `"exitCode":3`)
	answer, err := l.call(helmreleases.RunType, "helm.run.logs", map[string]any{"run": last["run"]})
	require.NoError(t, err)
	l.keep("run-logs", answer)
	logs := answer["logs"].([]any)
	require.Len(t, logs, 1, "one cause")
	kept := logs[0].(map[string]any)
	require.Equal(t, "Crashed", kept["reason"])
	l.until("the Pod is gone", func() bool { return l.in("get", "pod", kept["pod"].(string), "--ignore-not-found") == "" })
	lines := kept["lines"].([]any)
	require.Len(t, lines, 2)
	require.Equal(t, "panic: no database", lines[1].(map[string]any)["text"])

	// Another opening of the connection can have another login. The run is still told, and its lines are gone.
	_, err = l.provider.StopConnection(t.Context(), "lab")
	require.NoError(t, err)
	_, err = l.provider.StartConnection(t.Context(), "lab")
	require.NoError(t, err)
	l.ctx = l.current()
	state, _ := l.waits(last["run"])
	require.Equal(t, "failed", state)
	answer, err = l.call(helmreleases.RunType, "helm.run.logs", map[string]any{"run": last["run"]})
	require.NoError(t, err)
	require.Empty(t, answer["logs"])
}

func TestKindUpgradeStops(t *testing.T) {
	t.Run("before the first change", func(t *testing.T) {
		l := newUpgradeLab(t, "stop-before", "many=150")
		run := l.follow()
		done := l.start(l.plan("color: blue", nil))
		l.until("it checks the plan", func() bool { return run()["phase"] == "check" })
		l.stop(run)
		require.Error(t, <-done)
		l.keep("run-stopped-before", l.ends(run, "stopped", "stoppedByPerson"))
		require.Equal(t, "deployed", l.history())
		require.Equal(t, "red", l.color())
	})
	t.Run("during a hook", func(t *testing.T) {
		l := newUpgradeLab(t, "stop-hook")
		run := l.follow()
		done := l.start(l.plan("color: blue\nevent: pre-upgrade\nhook: sleep 20\n", map[string]any{"onFailure": "rollback"}))
		l.until("the hook runs", func() bool { return run()["phase"] == "before" && run()["waiting"] != nil })
		l.keep("run-hook-active", run())
		l.stop(run)
		require.Error(t, <-done)
		l.ends(run, "stopped", "stoppedByPerson")
		require.Equal(t, "deployed failed", l.history())
		require.Equal(t, "red", l.color())
	})
	t.Run("while it applies", func(t *testing.T) {
		l := newUpgradeLab(t, "stop-apply", "many=150")
		run := l.follow()
		done := l.start(l.plan("color: blue", map[string]any{"onFailure": "rollback"}))
		blue := func() int {
			return strings.Count(l.in("get", "configmaps", "-o", "jsonpath={.items[*].data.color}"), "blue")
		}
		applied := func() (n int) {
			steps, _ := run()["steps"].([]any)
			for _, s := range steps {
				if s.(map[string]any)["result"] == "changed" {
					n++
				}
			}
			return n
		}
		l.until("some objects are applied", func() bool { return applied() > 20 })
		l.keep("run-applying", run())
		_, _ = l.call(helmreleases.RunType, "helm.run.stop", map[string]any{"run": run()["run"]})
		require.Error(t, <-done)
		last := l.ends(run, "stopped", "stoppedByPerson")
		l.keep("run-stopped-in-apply", last)
		require.Positive(t, last["outcome"].(map[string]any)["notApplied"])
		require.Equal(t, "no", last["outcome"].(map[string]any)["rolledBack"])
		n := blue()
		time.Sleep(2 * time.Second)
		require.Equal(t, n, blue())
		require.Equal(t, applied(), n)
		require.Equal(t, "deployed failed", l.history())
	})
	t.Run("while it waits", func(t *testing.T) {
		l := newUpgradeLab(t, "stop-wait")
		run := l.follow()
		done := l.start(l.plan("image: registry.k8s.io/pause:no-such-tag", map[string]any{"onFailure": "rollback"}))
		l.until("it waits", func() bool { return run()["phase"] == "wait" })
		l.stop(run)
		require.Error(t, <-done)
		l.ends(run, "stopped", "stoppedByPerson")
		require.Equal(t, "deployed failed", l.history())
	})
	t.Run("while it goes back", func(t *testing.T) {
		l := newUpgradeLab(t, "stop-back", "many=150")
		run := l.follow()
		done := l.start(l.plan("color: blue\nevent: post-upgrade\nhook: exit 1\n", map[string]any{"onFailure": "rollback"}))
		l.until("it goes back", func() bool {
			back, _ := run()["rollback"].(map[string]any)
			return back != nil && back["phase"] == "apply"
		})
		_, _ = l.call(helmreleases.RunType, "helm.run.stop", map[string]any{"run": run()["run"]})
		require.Error(t, <-done)
		last := l.ends(run, "failed", "hookFailed")
		l.keep("run-stopped-while-rolling-back", last)
		require.Equal(t, "stopped", last["outcome"].(map[string]any)["rolledBack"])
		require.Equal(t, "failed", l.history()[strings.LastIndex(l.history(), " ")+1:])
	})
	t.Run("because the connection is closed", func(t *testing.T) {
		l := newUpgradeLab(t, "stop-close")
		run := l.follow()
		done := l.start(l.plan("color: blue\nevent: pre-upgrade\nhook: sleep 20\n", nil))
		l.until("the hook runs", func() bool { return run()["phase"] == "before" })
		_, err := l.provider.StopConnection(t.Context(), "lab")
		require.NoError(t, err)
		require.Error(t, <-done)
		require.Equal(t, "deployed failed", l.history())
	})
}

func TestKindUpgradeIsRefused(t *testing.T) {
	l := newUpgradeLab(t, "refused")
	plan := l.plan("app: other", nil)
	l.keep("plan-immutable", plan)
	require.Equal(t, "fail: Deployment/web cannot be changed in place. It has to be deleted and made again.", checkOf(plan, "immutable"))
	plan = l.plan("a: b\nc: d: e\n", nil)
	l.keep("plan-bad-yaml", plan)
	require.Equal(t, "fail: The values are no valid YAML: look at line 2.", checkOf(plan, "values"))
	plan = l.plan("color: blue", nil)
	l.upgrade("helm", "color=green")
	require.Equal(t, "CONFLICT", resourcev2.ErrorCode(<-l.start(plan)))
	require.Equal(t, "green", l.color())
	require.Equal(t, "superseded deployed", l.history())
	plan = l.plan("color: blue", nil)
	l.in("patch", "configmap", "web-config", "--type=merge", "-p", `{"data":{"color":"hand"}}`)
	run := l.follow()
	require.Equal(t, "CONFLICT", resourcev2.ErrorCode(<-l.start(plan)))
	l.keep("run-refused", l.ends(run, "refused", "planDiffers"))
	require.Equal(t, "hand", l.color())
}

// Another client makes a revision while the objects are applied. Nothing more is written.
func TestKindUpgradeBelowANewerRevision(t *testing.T) {
	l := newUpgradeLab(t, "newer", "many=60")
	w := &way{}
	l.by(w)
	run := l.follow()
	plan := l.plan("color: blue", map[string]any{"onFailure": "rollback"})
	var patches, late atomic.Int32
	w.before = func(method, path string) {
		if method != http.MethodPatch || !strings.Contains(path, "/configmaps/") {
			return
		}
		if patches.Add(1) == 20 {
			l.client("helm", "rollback", "web", "1")
			late.Store(0)
		} else if patches.Load() > 20 {
			late.Add(1)
		}
	}
	require.Error(t, <-l.start(plan))
	last := l.ends(run, "stopped", "takenOver")
	l.keep("run-taken-over", last)
	require.Zero(t, late.Load(), "a write after the one that was on its way")
	require.Nil(t, last["rollback"])
	require.Equal(t, "deployed", l.history()[strings.LastIndex(l.history(), " ")+1:])
}

func TestKindUpgradeLosesTheLastAnswer(t *testing.T) {
	l := newUpgradeLab(t, "lost")
	w := &way{}
	l.by(w)
	run := l.follow()
	plan := l.plan("color: blue", nil)
	w.lose = first(http.MethodPost, "/secrets")
	require.NoError(t, <-l.start(plan))
	l.ends(run, "succeeded", "deployed")
	require.Equal(t, "superseded deployed", l.history())
}

func TestKindUpgradeInConfigMaps(t *testing.T) {
	l := &upgradeLab{rollbackLab: newRollbackLab(t, "up-configmaps")}
	l.store = "configmap"
	l.source()
	l.upgrade("helm")
	plan := l.plan("color: blue", nil)
	require.Equal(t, "configmap", plan["storage"])
	run := l.follow()
	require.NoError(t, <-l.start(plan))
	l.ends(run, "succeeded", "deployed")
	require.Equal(t, "superseded deployed", l.history())
	require.Empty(t, l.in("get", "secrets", "-l", "owner=helm", "-o", "name"))
}

func TestKindUpgradeOfADeadPlugin(t *testing.T) {
	if namespace := os.Getenv("HELM_UPGRADE_VICTIM"); namespace != "" {
		l := &upgradeLab{rollbackLab: &rollbackLab{t: t, config: os.Getenv("HELM_ROLLBACK_KUBECONFIG"), namespace: namespace, dir: t.TempDir()}}
		l.helmFixture = l.connect(l.config)
		t.Error("the plugin was not killed: ", <-l.start(l.plan("color: blue", nil)))
		return
	}
	l := newUpgradeLab(t, "dead", "many=150")
	run := l.follow()
	victim := exec.Command(os.Args[0], "-test.run=^TestKindUpgradeOfADeadPlugin$")
	victim.Env = append(os.Environ(), "HELM_UPGRADE_VICTIM="+l.namespace)
	require.NoError(t, victim.Start())
	blue := func() int {
		return strings.Count(l.in("get", "configmaps", "-o", "jsonpath={.items[*].data.color}"), "blue")
	}
	l.until("some objects are applied", func() bool { return blue() > 5 })
	require.NoError(t, victim.Process.Kill())
	_ = victim.Wait()
	t.Log(blue(), "of 151 were applied")
	require.Less(t, blue(), 151)
	l.until("the page is told", func() bool { return run()["state"] == "unknown" })
	l.keep("stored-pending", run())
	require.Contains(t, checkOf(l.plan("color: blue", nil), "pending"), "fail: Revision 2 is pending-upgrade")
	recovery, err := l.call(helm.ReleaseType, "helm.release.recovery.plan", map[string]any{})
	require.NoError(t, err)
	l.keep("recovery-plan", recovery)
	require.NoError(t, <-l.start(recovery))
	require.Equal(t, "deployed failed", l.history())
	require.NoError(t, <-l.start(l.plan("color: blue", nil)))
	require.Equal(t, 151, blue())
	require.Equal(t, "superseded failed deployed", l.history())
}

// A release of Helm 4 is applied on the server.
func TestKindUpgradeOfHelm4(t *testing.T) {
	client := os.Getenv("HELM_ROLLBACK_HELM4")
	if client == "" {
		t.Skip("set HELM_ROLLBACK_HELM4 to a Helm 4 client")
	}
	l := &upgradeLab{rollbackLab: newRollbackLab(t, "up-helm4")}
	l.source()
	l.upgrade(client)
	plan := l.plan("color: blue\nextra: new\n", nil)
	require.Equal(t, "server", plan["apply"])
	require.NoError(t, <-l.start(plan))
	require.Equal(t, "blue", l.color())
	l.upgrade(client, "color=green") // No conflict with what was written here.
	l.upgrade("helm", "color=grey")
	require.NoError(t, <-l.start(l.plan("color: black", nil)))
	require.Equal(t, "black", l.color())
	require.Equal(t, "superseded superseded superseded superseded deployed", l.history())
}

const restlessChart = `
{{- $old := lookup "v1" "ConfigMap" .Release.Namespace "web-config" }}
apiVersion: v1
kind: ConfigMap
metadata: {name: web-config}
data: {color: {{ .Values.color }}, token: canary-x}
---
apiVersion: v1
kind: Secret
metadata: {name: web-random}
stringData: {password: {{ randAlphaNum 24 | quote }}, at: {{ now | unixEpoch | quote }}, was: {{ dig "data" "color" "none" $old | quote }}}
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: web-data}
spec: {accessModes: [ReadWriteOnce], resources: {requests: {storage: 1Mi}}}
`

const restlessDefinition = `
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata: {name: things.upgrade-lab.test}
spec:
  group: upgrade-lab.test
  scope: Namespaced
  names: {kind: Thing, plural: things}
  versions: [{name: v1, served: true, storage: true, schema: {openAPIV3Schema: {type: object}}}]
`

// What is applied is what was reviewed, however the templates change their mind.
func TestKindUpgradeAppliesWhatWasReviewed(t *testing.T) {
	l := newUpgradeLab(t, "restless")
	require.NoError(t, os.WriteFile(filepath.Join(l.dir, "chart", "templates", "all.yaml"), []byte(restlessChart), 0o600))
	require.NoError(t, os.MkdirAll(filepath.Join(l.dir, "chart", "crds"), 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(l.dir, "chart", "crds", "thing.yaml"), []byte(restlessDefinition), 0o600))
	l.pack("2.0.0")
	l.repo("update")
	plan := l.plan("color: blue", map[string]any{"onFailure": "rollback"})
	l.keep("plan-deletes-data-on-rollback", plan)
	require.Equal(t, false, plan["ready"], "a rollback would delete the claim")
	require.Equal(t, []any{"/PersistentVolumeClaim//web-data"}, plan["rollback"].(map[string]any)["deletesData"])
	require.Equal(t, "missing", plan["crds"].([]any)[0].(map[string]any)["state"])
	plan = l.plan("color: blue", map[string]any{"wait": "hooks"})
	l.keep("plan-restless", plan)
	ids := make([]string, 0, 3)
	for _, w := range plan["warnings"].([]any) {
		ids = append(ids, w.(map[string]any)["id"].(string))
	}
	require.Subset(t, ids, []string{"renders", "crds"})
	time.Sleep(1100 * time.Millisecond) // Another second, so another text.
	again := l.plan("color: blue", map[string]any{"wait": "hooks"})
	require.NotEqual(t, plan["digest"], again["digest"])
	require.Equal(t, plan["basis"], again["basis"], "nobody changed anything")
	plan = again
	l.in("annotate", "configmap", "web-config", "upgrade-lab.test/x=y")
	require.NoError(t, <-l.start(plan))
	stored := l.client("helm", "get", "manifest", "web")
	random := l.in("get", "secret", "web-random", "-o", "go-template={{.data.password | base64decode}} {{.data.at | base64decode}} {{.data.was | base64decode}}")
	for _, text := range strings.Fields(random) {
		require.Contains(t, stored, text)
	}
	require.True(t, strings.HasSuffix(random, " red"), "it looked at the cluster when the plan was made")
	require.Empty(t, l.kubectl("get", "crd", "things.upgrade-lab.test", "--ignore-not-found"), "Helm does not make it")
}

// The sentence of a revision that did not get ready names what it waited for, whichever client wrote it.
func TestKindAFailureNamesWhatWasNotReady(t *testing.T) {
	l := newUpgradeLab(t, "late")
	says := func() string {
		record, err := l.provider.Get(l.ctx, resourcev2.GetRequest{Route: l.route, Representation: "helm.release.detail", Reference: resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{
			Provider: l.catalog.Provider, Authority: "host", Type: helm.ReleaseType, ID: "web", Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: l.namespace}},
		}}})
		require.NoError(t, err)
		return record.Body.Map["description"].String
	}
	require.Error(t, <-l.start(l.plan("image: registry.k8s.io/pause:no-such-tag", map[string]any{"onFailure": "leave"})))
	require.Equal(t, `Upgrade "web" failed: not ready in time: Deployment web`, says())
	for client, want := range map[string]string{"helm": `Upgrade "web" failed: timed out`, os.Getenv("HELM_ROLLBACK_HELM4"): `Upgrade "web" failed: not ready in time: Deployment web`} {
		if client == "" {
			continue
		}
		_, err := l.command(client, "-n", l.namespace, "upgrade", "web", filepath.Join(l.dir, "chart"), "--set", "image=registry.k8s.io/pause:no-such-tag", "--wait", "--timeout", "8s")
		require.Error(t, err)
		require.Equal(t, want, says(), client)
	}
}

// Real charts of the public, planned from one version to a newer one. HELM_UPGRADE_PUBLIC turns it on: it needs a
// network. The releases have no Pods.
func TestKindUpgradeOfPublicCharts(t *testing.T) {
	if os.Getenv("HELM_UPGRADE_PUBLIC") == "" {
		t.Skip("set HELM_UPGRADE_PUBLIC to plan upgrades of public charts")
	}
	for _, c := range []struct {
		name, repository, chart, from, to string
		values                            []string
		run                               bool
	}{
		{"podinfo", "https://stefanprodan.github.io/podinfo", "podinfo", "6.7.0", "6.9.0", []string{"replicaCount=0"}, true},
		{"podinfo-oci", "oci://ghcr.io/stefanprodan/charts/podinfo", "podinfo", "6.7.0", "6.9.0", []string{"replicaCount=0"}, true},
		{"metrics", "https://kubernetes-sigs.github.io/metrics-server", "metrics-server", "3.12.1", "3.12.2", []string{"replicas=0", "apiService.create=false", "rbac.create=false"}, false},
		{"postgresql", "oci://registry-1.docker.io/bitnamicharts/postgresql", "postgresql", "15.5.38", "16.0.6", []string{"primary.persistence.enabled=false"}, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			l := &upgradeLab{rollbackLab: newRollbackLab(t, "up-"+c.name)}
			l.source()
			reference, input := c.repository, map[string]any{"version": c.to, "chart": nil, "repository": nil, "source": "oci", "reference": c.repository, "wait": "hooks"}
			if !strings.HasPrefix(c.repository, "oci:") {
				l.repo("add", "public", c.repository)
				reference = "public/" + c.chart
				delete(input, "reference")
				input["source"], input["repository"], input["chart"] = "repository", "public", c.chart
			}
			arguments := []string{"install", "web", reference, "--version", c.from, "--repository-config", os.Getenv("HELM_REPOSITORY_CONFIG"), "--repository-cache", os.Getenv("HELM_REPOSITORY_CACHE")}
			for _, value := range c.values {
				arguments = append(arguments, "--set", value)
			}
			l.client("helm", arguments...)
			w := &way{}
			var reads, writes atomic.Int32
			w.read = func(string) { reads.Add(1) }
			w.asked = func(string, string) { writes.Add(1) }
			w.before = w.asked // Questions about permissions are no dry runs, and no write either.
			l.by(w)
			reads.Store(0)
			start := time.Now()
			plan := l.plan("", input)
			t.Logf("%s: %d objects, planned in %s with %d reads and %d dry runs and questions", c.name, len(plan["objects"].([]any)), time.Since(start).Round(time.Millisecond), reads.Load(), writes.Load())
			l.keep("plan-public-"+c.name, plan)
			for _, o := range plan["objects"].([]any) {
				o := o.(map[string]any)
				require.False(t, o["drift"].(bool), "%s", mustJSON(t, o))
			}
			t.Log(plan["summary"], checkOf(plan, "digest"), checkOf(plan, "signature"), checkOf(plan, "values"))
			require.Equal(t, true, plan["ready"], "%s", mustJSON(t, plan["checks"]))
			if c.run {
				require.NoError(t, <-l.start(plan))
				require.Contains(t, l.client("helm", "list"), c.chart+"-"+c.to)
			}
		})
	}
}

func TestKindUpgradeOfManyObjects(t *testing.T) {
	l := newUpgradeLab(t, "many", "many=200")
	w := &way{}
	var reads, asked atomic.Int32
	w.read, w.asked = func(string) { reads.Add(1) }, func(string, string) { asked.Add(1) }
	w.before = w.asked
	l.by(w)
	reads.Store(0)
	asked.Store(0)
	start := time.Now()
	plan := l.plan("color: blue", nil)
	t.Logf("planned 202 objects in %s with %d reads and %d dry runs and questions", time.Since(start).Round(time.Millisecond), reads.Load(), asked.Load())
	start = time.Now()
	require.NoError(t, <-l.start(plan))
	t.Logf("done in %s", time.Since(start).Round(time.Millisecond))
	require.Equal(t, 201, strings.Count(l.in("get", "configmaps", "-o", "jsonpath={.items[*].data.color}"), "blue"))
}

func TestKindUpgradeSays(t *testing.T) {
	l := newUpgradeLab(t, "says")
	require.NoError(t, os.WriteFile(filepath.Join(l.dir, "chart", "values.schema.json"), []byte(`{"properties":{"replicas":{"type":["integer","string"]},"color":{"type":"string","maxLength":5}}}`), 0o600))
	l.pack("2.0.0")
	l.repo("update")
	plan := l.plan("color: canary-long\n", nil)
	l.keep("plan-schema", plan)
	require.Contains(t, checkOf(plan, "values"), "fail: The schema of the chart refuses the values.")
	plan = l.plan("strange: 1\ncolor: blue\n", map[string]any{"strategy": "reset"})
	l.keep("plan-reset", plan)
	checks := plan["checks"].([]any)
	require.True(t, slices.ContainsFunc(checks, func(c any) bool { return c.(map[string]any)["id"] == "signature" }))
}
