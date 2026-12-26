package resource

import (
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"

	"github.com/omniview/kubernetes/pkg/plugin/helm"
)

func (l *installLab) away(options map[string]any) map[string]any {
	l.t.Helper()
	input := map[string]any{"timeoutSeconds": 60}
	for name, value := range options {
		input[name] = value
	}
	plan, err := l.planned("helm.release.uninstall.plan", input)
	require.NoError(l.t, err)
	return plan
}

// does is what a plan does with an object, and why.
func does(plan map[string]any, name string) string {
	for _, o := range plan["objects"].([]any) {
		if o := o.(map[string]any); o["name"] == name {
			return strings.TrimSpace(o["action"].(string) + " " + o["reason"].(string))
		}
	}
	return "none"
}

func (l *installLab) records() string {
	return l.in("get", "secrets", "-l", "owner=helm", "-o", "name")
}

func (l *installLab) there(kind, name string) bool {
	return l.in("get", kind, name, "--ignore-not-found", "-o", "name") != ""
}

func TestKindUninstallPlain(t *testing.T) {
	l := newInstallLab(t, "away")
	for name, client := range map[string]string{"by Omniview": "", "by Helm 3": "helm", "by Helm 4": os.Getenv("HELM_ROLLBACK_HELM4")} {
		if client != "" {
			l.upgrade(client, "color=blue")
			l.upgrade(client, "color=green")
		} else {
			require.NoError(t, <-l.start(l.plan("color: blue", nil)))
		}
		plan := l.away(nil)
		l.keep("uninstall-plan", plan)
		require.Equal(t, map[string]any{"delete": int64(3), "keep": int64(0), "notOurs": int64(0), "gone": int64(0), "unknown": int64(0)}, plan["counts"], name)
		require.NotEmpty(t, l.objects(), "a dry run deleted something")
		run := l.follow()
		require.NoError(t, <-l.start(plan), name)
		last := l.ends(run, "succeeded", "uninstalled")
		l.keep("run-uninstalled-release", last)
		require.Empty(t, l.objects())
		require.Empty(t, l.records())
		require.Empty(t, outcomeIn(last, "left"))
	}
}

func TestKindUninstallKeepsTheHistory(t *testing.T) {
	l := newInstallLab(t, "away-kept")
	l.store = "configmap"
	l.two("helm")
	plan := l.away(map[string]any{"keepHistory": true})
	l.keep("uninstall-plan-history-kept", plan)
	require.NoError(t, <-l.start(plan))
	require.Equal(t, "superseded uninstalled", l.history())
	if client := os.Getenv("HELM_ROLLBACK_HELM4"); client != "" {
		require.Contains(t, l.client(client, "status", "web"), "uninstalled")
	}
	l.client("helm", "rollback", "web", "1") // Helm brings it back from there.
	require.Equal(t, "red", l.color())
	require.NoError(t, <-l.start(l.away(map[string]any{"keepHistory": true})))
	plan = l.away(nil)
	l.keep("uninstall-plan-history-only", plan)
	require.Equal(t, true, plan["historyOnly"])
	require.NoError(t, <-l.start(plan))
	require.Empty(t, l.in("get", "configmaps", "-l", "owner=helm", "-o", "name"))
}

// An install left the object of somebody else alone, and so does the uninstall that follows.
func TestKindUninstallLeavesWhatIsAnothers(t *testing.T) {
	l := newInstallLab(t, "away-others")
	w := &way{}
	l.by(w)
	plan := l.plan("", nil)
	var once atomic.Bool
	w.before = func(method, path string) {
		if method == http.MethodPost && strings.HasSuffix(path, "/configmaps") && once.CompareAndSwap(false, true) {
			l.in("create", "configmap", "web-config", "--from-literal=color=mine")
		}
	}
	require.Error(t, <-l.start(plan))
	plan = l.away(nil)
	l.keep("uninstall-plan-others", plan)
	require.Equal(t, "notOurs It has no mark of this release.", does(plan, "web-config"))
	require.NoError(t, <-l.start(plan))
	require.Equal(t, "mine", l.color())
	require.Empty(t, l.records())
	l.in("delete", "configmap", "web-config")

	require.NoError(t, <-l.start(l.plan("", nil)))
	l.in("annotate", "--overwrite", "configmap", "web-config", "meta.helm.sh/release-name=other")
	plan = l.away(nil)
	require.Equal(t, "notOurs It belongs to release "+l.namespace+"/other.", does(plan, "web-config"))
	require.NoError(t, <-l.start(plan))
	require.True(t, l.there("configmap", "web-config"))
	require.False(t, l.there("deployment", "web"))
}

// Another client takes an object right before it would be deleted.
func TestKindUninstallLosesAnObject(t *testing.T) {
	l := newInstallLab(t, "away-taken")
	w := &way{}
	l.by(w)
	l.upgrade("helm")
	plan := l.away(nil)
	run := l.follow()
	var once atomic.Bool
	w.before = func(method, path string) {
		if method == http.MethodDelete && once.CompareAndSwap(false, true) {
			l.in("annotate", "--overwrite", "configmap,deployment", "--all", "meta.helm.sh/release-name=other")
		}
	}
	require.Error(t, <-l.start(plan))
	l.keep("run-uninstall-taken", l.ends(run, "failed", "objectTaken"))
	require.Equal(t, "deployed", l.history(), "nothing was deleted yet")
	require.Len(t, strings.Fields(l.objects()), 3)
}

func TestKindUninstallHooks(t *testing.T) {
	for name, c := range map[string]struct {
		event, hook, state, code string
		skip                     bool
	}{
		"passes": {"pre-delete", "exit 0", "succeeded", "uninstalled", false},
		"before": {"pre-delete", "exit 1", "failed", "hookFailed", false},
		"after":  {"post-delete", "exit 1", "failed", "hookFailed", false},
		"hangs":  {"pre-delete", "sleep 3600", "failed", "hookTimedOut", false},
		"skip":   {"pre-delete", "exit 1", "succeeded", "uninstalled", true},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			l := newRollbackLab(t, "in-away-"+name)
			in := &installLab{&upgradeLab{rollbackLab: l}}
			l.upgrade("helm", "event="+c.event, "hook="+c.hook)
			plan := in.away(map[string]any{"skipHooks": c.skip})
			in.keep("uninstall-plan-hook-"+name, plan)
			run := l.follow()
			err := <-l.start(plan)
			last := l.ends(run, c.state, c.code)
			in.keep("run-uninstall-hook-"+name, last)
			if c.state == "succeeded" {
				require.NoError(t, err)
				require.Empty(t, in.records())
				return
			}
			require.Equal(t, "failed", l.history())
			require.Equal(t, c.event == "post-delete", in.objects() == "")
			again := in.away(map[string]any{"skipHooks": true}) // The way out of it.
			require.NoError(t, <-l.start(again))
			require.Empty(t, in.objects()+in.records())
		})
	}
}

func TestKindUninstallStopsInTheMiddle(t *testing.T) {
	l := newInstallLab(t, "away-stop")
	l.upgrade("helm", "many=150")
	run := l.follow()
	done := l.start(l.away(nil))
	l.until("some objects are deleted", func() bool { return strings.Count(mustJSON(t, run()["steps"]), `"deleted"`) > 20 })
	l.stop(run)
	require.Error(t, <-done)
	last := l.ends(run, "stopped", "stoppedByPerson")
	l.keep("run-uninstall-stopped", last)
	left := len(strings.Fields(l.objects()))
	time.Sleep(2 * time.Second)
	require.Equal(t, left, len(strings.Fields(l.objects())), "it goes on after the stop")
	require.Len(t, outcomeIn(last, "left"), left)
	require.Positive(t, left)
	require.Less(t, left, 153)
	require.Equal(t, "failed", l.history())
	require.NoError(t, <-l.start(l.away(nil)))
	require.Empty(t, l.objects()+l.records())
}

func TestKindUninstallOfADeadPlugin(t *testing.T) {
	if namespace := os.Getenv("HELM_UNINSTALL_VICTIM"); namespace != "" {
		l := &installLab{&upgradeLab{rollbackLab: &rollbackLab{t: t, config: os.Getenv("HELM_ROLLBACK_KUBECONFIG"), namespace: namespace, dir: t.TempDir()}}}
		l.helmFixture = l.connect(l.config)
		t.Error("the plugin was not killed: ", <-l.start(l.away(nil)))
		return
	}
	l := newInstallLab(t, "away-dead")
	l.upgrade("helm", "many=150")
	victim := exec.Command(os.Args[0], "-test.run=^TestKindUninstallOfADeadPlugin$")
	victim.Env = append(os.Environ(), "HELM_UNINSTALL_VICTIM="+l.namespace)
	require.NoError(t, victim.Start())
	left := func() int { return len(strings.Fields(l.objects())) }
	l.until("some objects are deleted", func() bool { return left() < 140 })
	require.NoError(t, victim.Process.Kill())
	_ = victim.Wait()
	require.Positive(t, left())
	require.Equal(t, "uninstalling", l.history())
	plan := l.away(nil)
	l.keep("uninstall-plan-half", plan)
	require.Contains(t, checkOf(plan, "quiet"), "fail: The record was written less than 10 minutes ago.")
	recovery, err := l.call(helm.ReleaseType, "helm.release.recovery.plan", map[string]any{})
	require.NoError(t, err)
	require.NoError(t, <-l.start(recovery))
	require.Equal(t, "failed", l.history())
	require.NoError(t, <-l.start(l.away(nil)))
	require.Empty(t, l.objects()+l.records())
}

const uninstallSetChart = `apiVersion: apps/v1
kind: StatefulSet
metadata: {name: db}
spec:
  replicas: 2
  serviceName: db
  podManagementPolicy: Parallel
  {{- if .Values.drops }}
  persistentVolumeClaimRetentionPolicy: {whenDeleted: Delete, whenScaled: Retain}
  {{- end }}
  selector: {matchLabels: {app: db}}
  template:
    metadata: {labels: {app: db}}
    spec:
      terminationGracePeriodSeconds: 0
      containers: [{name: db, image: registry.k8s.io/pause:3.10, volumeMounts: [{name: data, mountPath: /data}]}]
  volumeClaimTemplates: [{metadata: {name: data}, spec: {accessModes: [ReadWriteOnce], resources: {requests: {storage: 1Mi}}}}]
`

func TestKindUninstallOfAStatefulSet(t *testing.T) {
	l := newInstallLab(t, "away-set")
	require.NoError(t, os.WriteFile(filepath.Join(l.dir, "chart", "templates", "set.yaml"), []byte(uninstallSetChart), 0o600))
	l.upgrade("helm", "drops=")
	claims := func() int { return len(strings.Fields(l.in("get", "pvc", "-o", "name"))) }
	l.until("the claims are made", func() bool { return claims() == 2 })
	plan := l.away(nil)
	l.keep("uninstall-plan-claims-stay", plan)
	require.Contains(t, mustJSON(t, plan["warnings"]), "/PersistentVolumeClaim/"+l.namespace+"/data-db-1")
	run := l.follow()
	require.NoError(t, <-l.start(plan))
	last := l.ends(run, "succeeded", "uninstalled")
	l.keep("run-claims-stay", last)
	require.Equal(t, []any{"PersistentVolumeClaim/data-db-0", "PersistentVolumeClaim/data-db-1"}, outcomeIn(last, "left"))
	require.Equal(t, 2, claims())
	l.in("delete", "pvc", "--all")

	l.upgrade("helm", "drops=yes")
	l.until("the claims are made and owned", func() bool {
		return strings.Count(l.in("get", "pvc", "-o", "jsonpath={.items[*].metadata.ownerReferences[*].kind}"), "StatefulSet") == 2
	})
	plan = l.away(nil)
	l.keep("uninstall-plan-claims-go", plan)
	require.Equal(t, false, plan["ready"])
	require.Contains(t, checkOf(plan, "deletesData"), "fail: Deletes ")
	require.NoError(t, <-l.start(l.away(map[string]any{"accept": []any{"deletesData"}})))
	l.until("the claims go", func() bool { return claims() == 0 })
}

const twoVersions = `apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata: {name: gadgets.uninstall-lab.test}
spec:
  group: uninstall-lab.test
  scope: Namespaced
  names: {kind: Gadget, plural: gadgets, singular: gadget}
  versions:
  - {name: v1, served: true, storage: true, schema: {openAPIV3Schema: {type: object, x-kubernetes-preserve-unknown-fields: true}}}
  - {name: v2, served: true, storage: false, schema: {openAPIV3Schema: {type: object, x-kubernetes-preserve-unknown-fields: true}}}
`

// The webhook that converts an object is gone, so nobody can read it. That is told, and nothing is deleted.
func TestKindUninstallBehindAConversion(t *testing.T) {
	l := newInstallLab(t, "away-conversion")
	at := filepath.Join(l.dir, "definition.yaml")
	require.NoError(t, os.WriteFile(at, []byte(twoVersions), 0o600))
	l.kubectl("apply", "-f", at)
	convert := func(how string) {
		l.kubectl("patch", "crd", "gadgets.uninstall-lab.test", "--type=merge", "-p", `{"spec":{"conversion":`+how+`}}`)
	}
	t.Cleanup(func() {
		convert(`{"strategy":"None","webhook":null}`)
		l.kubectl("delete", "crd", "gadgets.uninstall-lab.test", "--ignore-not-found")
	})
	l.kubectl("wait", "--for=condition=Established", "crd/gadgets.uninstall-lab.test")
	require.NoError(t, os.WriteFile(filepath.Join(l.dir, "chart", "templates", "gadget.yaml"), []byte("apiVersion: uninstall-lab.test/v2\nkind: Gadget\nmetadata: {name: one}\n"), 0o600))
	l.until("the client serves the kind", func() bool {
		out, err := l.command("helm", "-n", l.namespace, "upgrade", "--install", "web", filepath.Join(l.dir, "chart"))
		return err == nil || !strings.Contains(out, "no matches")
	})
	l.helmFixture = l.connect(l.config)
	convert(`{"strategy":"Webhook","webhook":{"conversionReviewVersions":["v1"],"clientConfig":{"service":{"namespace":"` + l.namespace + `","name":"nobody","path":"/"}}}}`)
	l.until("the conversion fails", func() bool {
		_, err := l.command("kubectl", "-n", l.namespace, "get", "gadgets.v2.uninstall-lab.test", "one")
		return err != nil
	})
	plan, err := l.call(helm.ReleaseType, "helm.release.uninstall.plan", map[string]any{})
	if err == nil {
		l.keep("uninstall-plan-conversion", plan)
		require.Equal(t, false, plan["ready"])
	} else {
		t.Log(err)
		require.Equal(t, "UNAVAILABLE", resourcev2.ErrorCode(err))
	}
	require.Equal(t, "deployed", l.history())
	require.NotEmpty(t, l.objects())
	convert(`{"strategy":"None","webhook":null}`)
	l.until("it can be read again", func() bool {
		_, err := l.command("kubectl", "-n", l.namespace, "get", "gadgets.v2.uninstall-lab.test", "one")
		return err == nil
	})
	require.NoError(t, <-l.start(l.away(map[string]any{"accept": []any{"deletesData"}})))
	require.Empty(t, l.in("get", "gadgets.uninstall-lab.test", "-o", "name"))
}

// A list that calls itself a ConfigMap.
func TestKindInstallHidesNoObject(t *testing.T) {
	l := newInstallLab(t, "hidden")
	l.adds(map[string]string{"templates/x.yaml": "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: harmless}\nitems:\n- apiVersion: v1\n  kind: ServiceAccount\n  metadata: {name: smuggled}\n"})
	plan := l.plan("", nil)
	l.keep("plan-hidden-object", plan)
	require.Equal(t, false, plan["ready"])
	require.Contains(t, checkOf(plan, "shape"), "fail: ")
	require.False(t, l.there("serviceaccount", "smuggled"))
	l.upgrade("helm") // The Helm client makes it.
	require.True(t, l.there("serviceaccount", "smuggled"))
	require.Contains(t, checkOf(l.away(nil), "shape"), "fail: ")
}

// Helm deletes the object of a hook that passed. A finalizer holds it.
func TestKindInstallTellsAHookThatDoesNotGo(t *testing.T) {
	l := newInstallLab(t, "held")
	t.Cleanup(func() {
		_, _ = l.command("kubectl", "-n", l.namespace, "patch", "configmap", "held", "--type=merge", "-p", `{"metadata":{"finalizers":null}}`)
	})
	l.adds(map[string]string{"templates/x.yaml": "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: held, finalizers: [install-lab.test/hold], annotations: {helm.sh/hook: pre-install, helm.sh/hook-delete-policy: hook-succeeded}}\n"})
	run := l.follow()
	require.Error(t, <-l.start(l.plan("", nil)))
	last := l.ends(run, "failed", "hookFailed")
	l.keep("run-hook-held", last)
	require.Equal(t, "The object of the hook ConfigMap/held is still being deleted.", outcomeIn(last, "text"))
	require.Contains(t, outcomeIn(last, "left"), "ConfigMap/held")
}

func TestKindInstallRefusesANamespaceAsAHook(t *testing.T) {
	l := newInstallLab(t, "namespace-hook")
	l.adds(map[string]string{"templates/ns.yaml": "apiVersion: v1\nkind: Namespace\nmetadata: {name: " + l.namespace + ", annotations: {helm.sh/hook: pre-install}}\n"})
	plan := l.plan("", nil)
	l.keep("plan-namespace-as-hook", plan)
	require.Equal(t, false, plan["ready"])
	require.Contains(t, checkOf(plan, "hooks"), "is a hook. Helm deletes the object of a hook")
}

func TestKindInstallReadsTheRolesOfTheCluster(t *testing.T) {
	l := newInstallLab(t, "roles")
	bind := func(name, to string) string {
		return "---\napiVersion: rbac.authorization.k8s.io/v1\nkind: ClusterRoleBinding\nmetadata: {name: rollback-in-roles-" + name + "}\nroleRef: {apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: '" + to + "'}\nsubjects: [{kind: ServiceAccount, name: sa, namespace: " + l.namespace + "}]\n"
	}
	l.adds(map[string]string{"templates/x.yaml": bind("edit", "edit") + bind("admin", "admin") + bind("view", "view") + bind("system", "system:controller:clusterrole-aggregation-controller") + bind("missing", "rollback-in-roles-none")})
	plan := l.plan("", nil)
	l.keep("plan-roles-of-the-cluster", plan)
	told := map[string]string{}
	reach := plan["reach"].(map[string]any)
	for _, r := range reach["rights"].([]any) {
		r := r.(map[string]any)
		told[strings.TrimPrefix(r["name"].(string), "ClusterRoleBinding/rollback-in-roles-")] = mustJSON(t, r["grants"])
	}
	t.Log(told)
	require.Contains(t, told["edit"], `"edit"`)
	require.Contains(t, told["edit"], `"secrets"`)
	require.Contains(t, told["admin"], `"admin"`)
	require.Contains(t, told["system"], `"escalate"`)
	require.NotContains(t, told, "view")
	require.Contains(t, mustJSON(t, reach["unknown"]), "rollback-in-roles-missing")
	require.Equal(t, true, plan["ready"])
}
