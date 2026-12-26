package resource

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/connid"
	"github.com/omniview/kubernetes/pkg/plugin/helm"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"k8s.io/client-go/tools/clientcmd"
)

// These tests roll releases back in a disposable kind cluster, through the whole plugin. Each has a namespace of its own
// and deletes it. HELM_ROLLBACK_KUBECONFIG names the cluster, and HELM_ROLLBACK_HELM4 a Helm 4 client beside the Helm 3
// one of the path.
type rollbackLab struct {
	*helmFixture
	t                      *testing.T
	config, namespace, dir string
	// store is the HELM_DRIVER of the client.
	store string
	// cancel is the stop of the host for what was started last.
	cancel func()
	// activity is the last run that the host was told of what was started last, once that ended.
	activity *resourcev2.ActivityRun
}

const rollbackChart = `
apiVersion: v1
kind: ConfigMap
metadata: {name: web-config}
data: {color: {{ .Values.color }}, token: canary-{{ .Values.color }}}
---
{{- if .Values.extra }}
apiVersion: v1
kind: ConfigMap
metadata: {name: web-{{ .Values.extra }}}
data: {kept: text}
{{- end }}
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: web}
spec:
  replicas: {{ .Values.replicas }}
  selector: {matchLabels: {app: {{ .Values.app }}}}
  template:
    metadata: {labels: {app: {{ .Values.app }}}, annotations: {color: {{ .Values.color }}}}
    spec:
      terminationGracePeriodSeconds: 0
      containers:
      - {name: web, image: "{{ .Values.image }}", resources: {limits: {cpu: 1000m}}}
{{- range until (int .Values.many) }}
---
apiVersion: v1
kind: ConfigMap
metadata: {name: "web-many-{{ . }}"}
data: {color: {{ $.Values.color }}}
{{- end }}
{{- if .Values.hook }}
---
apiVersion: batch/v1
kind: Job
metadata:
  name: web-hook
  annotations: {helm.sh/hook: {{ .Values.event }}}
spec:
  backoffLimit: 0
  template:
    spec:
      terminationGracePeriodSeconds: 0
      restartPolicy: Never
      containers: [{name: hook, image: "docker.io/kindest/local-path-helper:v20241212-8ac705d0", command: [bash, -c, {{ printf "sleep() { read -rt $1 <> <(:) || :; }; %s" .Values.hook | quote }}]}]
{{- end }}
`

func newRollbackLab(t *testing.T, name string) *rollbackLab {
	path := os.Getenv("HELM_ROLLBACK_KUBECONFIG")
	if path == "" {
		t.Skip("set HELM_ROLLBACK_KUBECONFIG to the kubeconfig of a disposable kind cluster")
	}
	raw, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)
	require.True(t, strings.HasPrefix(raw.CurrentContext, "kind-"), "expected a kind context")
	l := &rollbackLab{t: t, config: path, namespace: "rollback-" + name, dir: t.TempDir()}
	require.NoError(t, os.MkdirAll(filepath.Join(l.dir, "chart", "templates"), 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(l.dir, "chart", "Chart.yaml"), []byte("apiVersion: v2\nname: web\nversion: 1.0.0\n"), 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(l.dir, "chart", "values.yaml"), []byte("color: red\nreplicas: 1\napp: web\nextra: old\nimage: registry.k8s.io/pause:3.10\nhook: ''\nevent: pre-rollback\nmany: 0\n"), 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(l.dir, "chart", "templates", "all.yaml"), []byte(rollbackChart), 0o600))
	l.kubectl("create", "namespace", l.namespace)
	t.Cleanup(func() { l.kubectl("delete", "namespace", l.namespace, "--wait=false", "--ignore-not-found") })
	l.helmFixture = l.connect(path)
	return l
}

func (l *rollbackLab) connect(path string) *helmFixture {
	raw, err := clientcmd.LoadFromFile(path)
	require.NoError(l.t, err)
	provider, err := newKubernetesProvider(zap.NewNop().Sugar(), func(string) {})
	require.NoError(l.t, err)
	l.t.Cleanup(func() { _ = provider.Close() })
	connection := types.Connection{ID: "lab", Name: "lab", Data: map[string]any{"kubeconfig": path, connid.DataKeyContext: raw.CurrentContext}}
	require.NoError(l.t, provider.ApplyConnections(l.t.Context(), []types.Connection{connection}))
	_, err = provider.StartConnection(l.t.Context(), "lab")
	require.NoError(l.t, err)
	f := &helmFixture{provider: provider, route: resourcev2.AccessRoute{Connection: "lab"}}
	f.catalog, err = provider.Catalog(l.t.Context(), resourcev2.CatalogRequest{Route: f.route})
	require.NoError(l.t, err)
	f.ctx = resourcev2.WithCatalogRevisionForRoute(l.t.Context(), f.catalog.Provider, f.route, f.catalog.Revision)
	return f
}

func (l *rollbackLab) command(name string, arguments ...string) (string, error) {
	command := exec.Command(name, arguments...)
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + l.dir, "KUBECONFIG=" + l.config, "HELM_DRIVER=" + l.store}
	out, err := command.CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

func (l *rollbackLab) kubectl(arguments ...string) string {
	l.t.Helper()
	out, err := l.command("kubectl", arguments...)
	require.NoError(l.t, err, "%v: %s", arguments, out)
	return out
}

func (l *rollbackLab) in(arguments ...string) string {
	l.t.Helper()
	return l.kubectl(append([]string{"-n", l.namespace}, arguments...)...)
}

func (l *rollbackLab) client(name string, arguments ...string) string {
	l.t.Helper()
	out, err := l.command(name, append([]string{"-n", l.namespace}, arguments...)...)
	require.NoError(l.t, err, "%v: %s", arguments, out)
	return out
}

func (l *rollbackLab) upgrade(client string, values ...string) {
	l.t.Helper()
	arguments := []string{"upgrade", "--install", "web", filepath.Join(l.dir, "chart"), "--reset-values"}
	for _, value := range values {
		arguments = append(arguments, "--set-string", value)
	}
	l.client(client, arguments...)
}

// two makes the release: red with the object old, and then blue with the object new. The first has the hook.
func (l *rollbackLab) two(client string, hook ...string) {
	l.upgrade(client, hook...)
	l.upgrade(client, "color=blue", "extra=new", "replicas=2")
}

func (l *rollbackLab) request(typ, action string, input map[string]any) resourcev2.ActionRequest {
	l.t.Helper()
	given, err := resourcev2.ValueFromNative(input)
	require.NoError(l.t, err)
	request := resourcev2.ActionRequest{Route: l.route, Action: action, Input: given}
	if strings.HasPrefix(action, "helm.release.install") {
		request.TypeTarget = &resourcev2.TypeActionTarget{Provider: l.catalog.Provider, Authority: "host", Type: typ, Scope: resourcev2.QueryScope{{Dimension: "namespace", Match: resourcev2.ScopeOneOf, Values: &[]string{l.namespace}}, {Dimension: "name", Match: resourcev2.ScopeAny}}}
	} else {
		request.Reference.Address = resourcev2.ResourceAddress{Provider: l.catalog.Provider, Authority: "host", Type: typ, ID: "web", Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: l.namespace}}}
	}
	return request
}

func (l *rollbackLab) call(typ, action string, input map[string]any) (map[string]any, error) {
	l.t.Helper()
	value, err := l.provider.Action(l.ctx, l.request(typ, action, input))
	if err != nil && strings.Contains(err.Error(), "catalog revision") { // A definition was made or deleted. Nothing was asked yet.
		value, err = l.provider.Action(l.current(), l.request(typ, action, input))
	}
	if err != nil {
		return nil, err
	}
	native, err := resourcev2.NativeFromValue(value)
	require.NoError(l.t, err)
	require.NotContains(l.t, mustJSON(l.t, native), "canary")
	return native.(map[string]any), nil
}

// planned says yes to the checks that accept names, as a page does it: with what a plan without them asks for. A whole yes is
// sent as it is.
func (l *rollbackLab) planned(action string, input map[string]any) (map[string]any, error) {
	l.t.Helper()
	ids, _ := input["accept"].([]any)
	if len(ids) == 0 || strings.Contains(ids[0].(string), "@") {
		return l.call(helm.ReleaseType, action, input)
	}
	delete(input, "accept")
	plan, err := l.call(helm.ReleaseType, action, input)
	if err != nil {
		return nil, err
	}
	input["accept"] = yesesOf(plan, ids)
	return l.call(helm.ReleaseType, action, input)
}

func yesesOf(plan map[string]any, ids []any) []any {
	yes := []any{}
	for _, c := range plan["checks"].([]any) {
		if c := c.(map[string]any); slices.Contains(ids, c["id"]) && c["accept"] != nil {
			yes = append(yes, c["accept"])
		}
	}
	return yes
}

func (l *rollbackLab) plan(to int, options map[string]any) map[string]any {
	l.t.Helper()
	input := map[string]any{"to": to, "timeoutSeconds": 60}
	for name, value := range options {
		input[name] = value
	}
	plan, err := l.planned("helm.release.rollback.plan", input)
	require.NoError(l.t, err)
	return plan
}

func (l *rollbackLab) start(plan map[string]any) <-chan error {
	l.t.Helper()
	require.Equal(l.t, true, plan["ready"], "%s", mustJSON(l.t, plan["checks"]))
	execute := plan["execute"].(map[string]any)
	action, input := execute["action"].(string), execute["input"].(map[string]any)
	done := make(chan error, 1)
	if action == "helm.release.recover" {
		go func() { _, err := l.call(helm.ReleaseType, action, input); done <- err }()
		return done
	}
	events, told := l.streams(l.t.Context(), action, input)
	go func() {
		var last helmreleases.Event
		ready := false
		for last = range events {
			ready = ready || last.Type == sdkaction.EventReady
			if last.Activity != nil && last.Activity.Run != nil {
				l.activity = last.Activity.Run
			}
		}
		if err := <-told; !ready {
			done <- err
			return
		}
		state, err := l.waits(nil)
		// The record of the host ends as the run did.
		want := map[string]sdkaction.EventType{"succeeded": sdkaction.EventComplete, "stopped": sdkaction.EventCancelled, "unknown": sdkaction.EventUnknown}[state]
		if want == "" {
			want = sdkaction.EventError
		}
		if state == "" { // The connection was closed, and nobody can read the run.
			if last.Type == sdkaction.EventComplete {
				l.t.Error("the host is told a success, and the run cannot be read")
			}
			done <- fmt.Errorf("the host is told %q: %w", last.Type, err)
			return
		}
		if last.Type != want {
			err = fmt.Errorf("the host is told %q of a run that is %s", last.Type, state)
			l.t.Error(err)
		} else if last.Error != nil {
			err = last.Error
		}
		done <- err
	}()
	return done
}

// streams sends a change as the host does, over the wire of the SDK. The channel is closed at the end.
func (l *rollbackLab) streams(ctx context.Context, action string, input map[string]any) (<-chan helmreleases.Event, <-chan error) {
	l.t.Helper()
	client, request := nativeBoundaryGRPCClient(l.t, l.provider), l.request(helm.ReleaseType, action, input)
	client.Announce(resourcev2.FeatureActivityRun)
	request.OperationID = "one"
	catalog, err := client.Catalog(ctx, resourcev2.CatalogRequest{Route: l.route})
	require.NoError(l.t, err)
	events, told := make(chan helmreleases.Event, 100_000), make(chan error, 1)
	go func() {
		told <- client.StreamAction(resourcev2.WithCatalogRevisionForRoute(ctx, catalog.Provider, l.route, catalog.Revision), request, events)
		close(events)
	}()
	l.cancel = func() {
		found, err := client.CancelAction(l.t.Context(), "one")
		require.NoError(l.t, err)
		require.True(l.t, found)
	}
	return events, told
}

// begins starts what a plan says, and answers when it is ready.
func (l *rollbackLab) begins(plan map[string]any) <-chan helmreleases.Event {
	l.t.Helper()
	require.Equal(l.t, true, plan["ready"], "%s", mustJSON(l.t, plan["checks"]))
	execute := plan["execute"].(map[string]any)
	events, _ := l.streams(l.t.Context(), execute["action"].(string), execute["input"].(map[string]any))
	select {
	case first := <-events:
		require.Equal(l.t, sdkaction.EventReady, first.Type)
	case <-time.After(30 * time.Second):
		l.t.Fatal("it does not get ready")
	}
	return events
}

// waits answers how the last run ended, by reading it. With an id, it has to be that one.
func (l *rollbackLab) waits(id any) (string, error) {
	ctx := l.ctx
	for {
		record, err := l.provider.Get(ctx, resourcev2.GetRequest{Route: l.route, Representation: "helm.run", Reference: resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{
			Provider: l.catalog.Provider, Authority: "host", Type: helmreleases.RunType, ID: "web", Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: l.namespace}},
		}}})
		if resourcev2.ErrorCode(err) == "RESET_REQUIRED" { // The run made a definition, so the catalog is another one.
			ctx = l.current()
			continue
		}
		if err != nil {
			return "", err
		}
		run := record.Body.Map
		switch {
		case id != nil && run["run"].String != id:
			return "", fmt.Errorf("the run is %v", run["run"].String)
		case run["ended"].String == "":
			time.Sleep(50 * time.Millisecond)
		case run["state"].String == "succeeded":
			return "succeeded", nil
		default:
			return run["state"].String, fmt.Errorf("%s: %s", run["state"].String, run["outcome"].Map["text"].String)
		}
	}
}

// current is a context with the catalog as it is now.
func (l *rollbackLab) current() context.Context {
	catalog, err := l.provider.Catalog(l.t.Context(), resourcev2.CatalogRequest{Route: l.route})
	if err != nil {
		return l.ctx
	}
	return resourcev2.WithCatalogRevisionForRoute(l.t.Context(), catalog.Provider, l.route, catalog.Revision)
}

// follow opens the run as a page does, and answers what it says now.
func (l *rollbackLab) follow() func() map[string]any {
	l.t.Helper()
	view, _ := l.open(l.t, helmreleases.RunType, "", l.namespace+"/web")
	return func() map[string]any {
		native, err := resourcev2.NativeFromValue(resourcev2.Value{Kind: "map", Map: view.row(l.namespace + "/web")})
		require.NoError(l.t, err)
		require.NotContains(l.t, mustJSON(l.t, native), "canary")
		return native.(map[string]any)
	}
}

func (l *rollbackLab) until(what string, f func() bool) {
	l.t.Helper()
	require.Eventually(l.t, f, 90*time.Second, 50*time.Millisecond, what)
}

func (l *rollbackLab) ends(run func() map[string]any, state, code string) map[string]any {
	l.t.Helper()
	l.until("the run ends", func() bool { return run()["ended"] != "" && run()["ended"] != nil })
	last := run()
	l.t.Log(last["outcome"].(map[string]any)["text"])
	require.Equal(l.t, state, last["state"], "%s", mustJSON(l.t, last))
	require.Equal(l.t, code, last["outcome"].(map[string]any)["code"])
	return last
}

// history is what the Helm 3 client says of each revision, the oldest first.
func (l *rollbackLab) history() string {
	l.t.Helper()
	var out []string
	for i, line := range strings.Split(l.client("helm", "history", "web"), "\n") {
		if fields := strings.Split(line, "\t"); i > 0 {
			out = append(out, strings.TrimSpace(fields[2]))
		}
	}
	return strings.Join(out, " ")
}

func (l *rollbackLab) color() string {
	return l.in("get", "configmap", "web-config", "-o", "jsonpath={.data.color}")
}

func checkOf(plan map[string]any, id string) string {
	for _, c := range plan["checks"].([]any) {
		if c := c.(map[string]any); c["id"] == id {
			return fmt.Sprint(c["state"], ": ", c["text"])
		}
	}
	return "none"
}

func TestKindRollbackPlain(t *testing.T) {
	l := newRollbackLab(t, "plain")
	l.two("helm")
	l.in("scale", "deployment", "web", "--replicas=3")
	l.in("delete", "configmap", "web-new")
	plan := l.plan(1, nil)
	t.Log(mustJSON(t, plan))
	require.Equal(t, map[string]any{"create": int64(1), "change": int64(2), "same": int64(0), "delete": int64(0), "keep": int64(0), "notOurs": int64(0), "gone": int64(1), "unknown": int64(0)}, plan["counts"])
	require.Empty(t, l.in("get", "configmap", "web-old", "--ignore-not-found"), "a dry run changed something")
	run := l.follow()
	require.Equal(t, "recorded", run()["state"])
	require.NoError(t, <-l.start(plan))
	l.ends(run, "succeeded", "deployed")
	require.Equal(t, "superseded superseded deployed", l.history())
	require.Equal(t, "red", l.color())
	require.Contains(t, l.client("helm", "get", "manifest", "web"), "canary-red")
	require.Equal(t, l.client("helm", "get", "manifest", "web", "--revision", "1"), l.client("helm", "get", "manifest", "web"))
	require.Contains(t, l.client("helm", "status", "web"), "STATUS: deployed")
	l.upgrade("helm", "color=green") // Helm 3 goes on from what Helm 4 wrote.
	l.client("helm", "rollback", "web", "3")
	require.Equal(t, "red", l.color())
	require.Equal(t, "superseded superseded superseded superseded deployed", l.history())
}

func TestKindRollbackHooks(t *testing.T) {
	for name, c := range map[string]struct{ hook, state, code, history, color string }{
		"pass": {"exit 0", "succeeded", "deployed", "superseded superseded deployed", "red"},
		"fail": {"echo canary; exit 1", "failed", "hookFailed", "superseded deployed failed", "blue"},
		"hang": {"sleep 3600", "failed", "hookTimedOut", "superseded deployed failed", "blue"},
	} {
		t.Run(name, func(t *testing.T) {
			l := newRollbackLab(t, "hook-"+name)
			l.two("helm", "hook="+c.hook)
			run := l.follow()
			err := <-l.start(l.plan(1, nil))
			require.Equal(t, c.state == "succeeded", err == nil, "%v", err)
			l.ends(run, c.state, c.code)
			require.Equal(t, c.history, l.history())
			require.Equal(t, c.color, l.color())
			if c.state == "failed" { // Nothing is pending, so Helm goes on.
				l.upgrade("helm", "color=green")
			}
		})
	}
}

func TestKindRollbackIsRefused(t *testing.T) {
	l := newRollbackLab(t, "refused")
	l.upgrade("helm", "app=former")
	l.in("delete", "deployment", "web")
	l.upgrade("helm", "color=blue")
	plan := l.plan(1, nil)
	require.Equal(t, false, plan["ready"])
	require.Equal(t, "fail: Deployment/web cannot be changed in place. It has to be deleted and made again.", checkOf(plan, "immutable"))
	l.upgrade("helm", "color=green", "extra=old")
	plan = l.plan(2, nil)
	l.in("patch", "configmap", "web-config", "--type=merge", "-p", `{"data":{"color":"by hand"}}`)
	require.Equal(t, "CONFLICT", resourcev2.ErrorCode(<-l.start(plan)))
	require.Equal(t, "by hand", l.color())
	require.Equal(t, "superseded superseded deployed", l.history())
	plan = l.plan(2, nil)
	l.in("delete", "configmap", "web-config")
	require.Equal(t, "CONFLICT", resourcev2.ErrorCode(<-l.start(plan)), "it was deleted after the plan")
	require.Empty(t, l.in("get", "configmap", "web-config", "--ignore-not-found"))
	require.NoError(t, <-l.start(l.plan(2, nil)), "a new plan makes it again")
	require.Equal(t, "blue", l.color())
	require.Equal(t, "superseded superseded superseded deployed", l.history())
}

func TestKindRollbackTimesOut(t *testing.T) {
	l := newRollbackLab(t, "timeout")
	l.two("helm", "image=registry.k8s.io/pause:no-such-tag")
	run := l.follow()
	require.Error(t, <-l.start(l.plan(1, nil)))
	last := l.ends(run, "failed", "notReady")
	require.Equal(t, []any{"apps/Deployment//web"}, last["outcome"].(map[string]any)["notReady"])
	require.Equal(t, "red", l.color())
	t.Log(l.history())
}

func TestKindRollbackStops(t *testing.T) {
	stop := func(l *rollbackLab, run func() map[string]any) {
		l.t.Helper()
		_, err := l.call(helmreleases.RunType, "helm.run.stop", map[string]any{"run": run()["run"]})
		require.NoError(l.t, err)
	}
	t.Run("during a hook", func(t *testing.T) {
		l := newRollbackLab(t, "stop-hook")
		l.two("helm", "hook=sleep 20")
		run := l.follow()
		done := l.start(l.plan(1, nil))
		l.until("the hook runs", func() bool {
			return run()["phase"] == "before" && run()["waiting"] != nil && run()["waiting"].(map[string]any)["what"] == "hook"
		})
		stop(l, run)
		require.Error(t, <-done)
		last := l.ends(run, "stopped", "stoppedByPerson")
		require.Equal(t, []any{"batch/Job//web-hook"}, last["outcome"].(map[string]any)["stillRunning"])
		require.Equal(t, "superseded deployed failed", l.history())
		version := l.in("get", "configmap", "web-config", "-o", "jsonpath={.metadata.resourceVersion}")
		l.in("wait", "job/web-hook", "--for=condition=complete", "--timeout=60s") // The cluster ends it on its own.
		time.Sleep(3 * time.Second)
		require.Equal(t, version, l.in("get", "configmap", "web-config", "-o", "jsonpath={.metadata.resourceVersion}"))
		require.Equal(t, "superseded deployed failed", l.history())
	})
	t.Run("before the first change", func(t *testing.T) {
		l := newRollbackLab(t, "stop-before")
		l.upgrade("helm", "many=150")
		l.upgrade("helm", "many=150", "color=blue")
		run := l.follow()
		done := l.start(l.plan(1, nil))
		l.until("it checks the plan", func() bool { return run()["phase"] == "check" })
		stop(l, run)
		require.Error(t, <-done)
		l.ends(run, "stopped", "stoppedByPerson")
		require.Equal(t, "superseded deployed", l.history())
		require.Equal(t, "blue", l.color())
	})
	t.Run("while it waits", func(t *testing.T) {
		l := newRollbackLab(t, "stop-wait")
		l.two("helm", "image=registry.k8s.io/pause:no-such-tag")
		run := l.follow()
		done := l.start(l.plan(1, nil))
		l.until("it waits", func() bool { return run()["phase"] == "wait" })
		stop(l, run)
		require.Error(t, <-done)
		last := l.ends(run, "stopped", "stoppedByPerson")
		require.Equal(t, int64(0), last["outcome"].(map[string]any)["notApplied"])
		require.True(t, strings.HasSuffix(l.history(), "failed"), l.history())
	})
	t.Run("while it applies", func(t *testing.T) {
		l := newRollbackLab(t, "stop-apply")
		l.upgrade("helm", "many=150")
		l.upgrade("helm", "many=150", "color=blue")
		run := l.follow()
		plan := l.plan(1, nil)
		done := l.start(plan)
		objects := func() (n int) {
			steps, _ := run()["steps"].([]any)
			for _, s := range steps {
				if s.(map[string]any)["result"] == "changed" {
					n++
				}
			}
			return n
		}
		l.until("some objects are applied", func() bool { return objects() > 20 })
		_, _ = l.call(helmreleases.RunType, "helm.run.stop", map[string]any{"run": run()["run"]})
		require.Error(t, <-done)
		last := l.ends(run, "stopped", "stoppedByPerson")["outcome"].(map[string]any)
		red := strings.Count(l.in("get", "configmaps", "-o", "jsonpath={.items[*].data.color}"), "red")
		require.Positive(t, last["notApplied"])
		time.Sleep(2 * time.Second)
		require.Equal(t, red, strings.Count(l.in("get", "configmaps", "-o", "jsonpath={.items[*].data.color}"), "red"))
		require.EqualValues(t, objects(), red, "each object that was applied is a red one")
		require.Equal(t, "superseded superseded failed", l.history())
	})
	t.Run("because the connection is closed", func(t *testing.T) {
		l := newRollbackLab(t, "stop-close")
		l.two("helm", "hook=sleep 20")
		run := l.follow()
		done := l.start(l.plan(1, nil))
		l.until("the hook runs", func() bool { return run()["phase"] == "before" })
		_, err := l.provider.StopConnection(t.Context(), "lab")
		require.NoError(t, err)
		require.Error(t, <-done)
		require.Equal(t, "superseded deployed failed", l.history())
	})
}

func TestKindRollbackLosesAPermission(t *testing.T) {
	l := newRollbackLab(t, "access")
	l.two("helm", "hook=sleep 10")
	l.in("create", "serviceaccount", "person")
	l.in("create", "role", "all", "--verb=*", "--resource=*.apps,*.batch")
	l.in("create", "role", "core", "--verb=*", "--resource=*")
	l.in("create", "rolebinding", "all", "--role=all", "--serviceaccount="+l.namespace+":person")
	l.in("create", "rolebinding", "core", "--role=core", "--serviceaccount="+l.namespace+":person")
	raw, err := clientcmd.LoadFromFile(l.config)
	require.NoError(t, err)
	raw.AuthInfos[raw.Contexts[raw.CurrentContext].AuthInfo].ClientCertificateData = nil
	raw.AuthInfos[raw.Contexts[raw.CurrentContext].AuthInfo].ClientKeyData = nil
	raw.AuthInfos[raw.Contexts[raw.CurrentContext].AuthInfo].Token = l.in("create", "token", "person")
	person := filepath.Join(l.dir, "person")
	require.NoError(t, clientcmd.WriteToFile(*raw, person))
	l.helmFixture = l.connect(person)
	run := l.follow()
	done := l.start(l.plan(1, nil))
	l.until("the hook runs", func() bool { return run()["phase"] == "before" })
	l.in("patch", "role", "core", "--type=json", "-p", `[{"op":"replace","path":"/rules","value":[{"apiGroups":[""],"resources":["*"],"verbs":["get","list","watch"]},{"apiGroups":[""],"resources":["secrets"],"verbs":["*"]}]}]`)
	require.Error(t, <-done)
	last := l.ends(run, "failed", "denied")
	require.Equal(t, int64(0), last["outcome"].(map[string]any)["applied"])
	require.Equal(t, "superseded deployed failed", l.history())
	plan := l.plan(1, nil)
	require.Equal(t, false, plan["ready"])
	t.Log(checkOf(plan, "access"))
}

func TestKindRollbackTwoAtOnce(t *testing.T) {
	l := newRollbackLab(t, "two")
	l.two("helm", "hook=sleep 5")
	other := &rollbackLab{helmFixture: l.connect(l.config), t: t, config: l.config, namespace: l.namespace, dir: l.dir} // another process
	mine, same, theirs := l.plan(1, nil), l.plan(1, nil), other.plan(1, nil)
	run := l.follow()
	done := l.start(mine)
	l.until("the hook runs", func() bool { return run()["phase"] == "before" })
	require.Equal(t, "CONFLICT", resourcev2.ErrorCode(<-l.start(same)))
	require.Equal(t, "CONFLICT", resourcev2.ErrorCode(<-other.start(theirs)))
	require.Contains(t, checkOf(other.plan(1, nil), "pending"), "Revision 3 is pending-rollback")
	require.NoError(t, <-done)
	require.Equal(t, "superseded superseded deployed", l.history())
}

func TestKindRollbackInConfigMaps(t *testing.T) {
	l := newRollbackLab(t, "configmaps")
	l.store = "configmap"
	l.two("helm")
	plan := l.plan(1, nil)
	require.Equal(t, "configmap", plan["storage"])
	run := l.follow()
	require.NoError(t, <-l.start(plan))
	l.ends(run, "succeeded", "deployed")
	require.Equal(t, "superseded superseded deployed", l.history())
	require.Empty(t, l.in("get", "secrets", "-l", "owner=helm", "-o", "name"))
}

// The plugin dies in the middle of a hook. Another process reads what is left, and recovers it.
func TestKindRollbackOfADeadPlugin(t *testing.T) {
	if namespace := os.Getenv("HELM_ROLLBACK_VICTIM"); namespace != "" {
		l := &rollbackLab{t: t, config: os.Getenv("HELM_ROLLBACK_KUBECONFIG"), namespace: namespace, dir: t.TempDir()}
		l.helmFixture = l.connect(l.config)
		t.Error("the plugin was not killed: ", <-l.start(l.plan(1, nil)))
		return
	}
	l := newRollbackLab(t, "dead")
	l.two("helm", "hook=sleep 25")
	run := l.follow()
	victim := exec.Command(os.Args[0], "-test.run=^TestKindRollbackOfADeadPlugin$")
	victim.Env = append(os.Environ(), "HELM_ROLLBACK_VICTIM="+l.namespace)
	require.NoError(t, victim.Start())
	l.until("the hook runs", func() bool {
		return strings.Contains(l.in("get", "pods", "-l", "job-name=web-hook", "-o", "name"), "pod/")
	})
	require.NoError(t, victim.Process.Kill())
	_ = victim.Wait()
	l.until("the page is told", func() bool { return run()["state"] == "unknown" })
	t.Log(run()["text"])
	_, err := l.command("helm", "-n", l.namespace, "upgrade", "web", filepath.Join(l.dir, "chart"))
	require.Error(t, err, "Helm refuses an upgrade of a pending release")
	require.Contains(t, checkOf(l.plan(1, nil), "pending"), "fail")
	plan, err := l.call(helm.ReleaseType, "helm.release.recovery.plan", map[string]any{})
	require.NoError(t, err)
	t.Log(mustJSON(t, plan))
	require.Contains(t, checkOf(plan, "quiet"), "A hook of this operation still runs")
	require.NoError(t, <-l.start(plan))
	l.until("the page is told", func() bool { return run()["state"] == "recorded" })
	require.Equal(t, "superseded deployed failed", l.history())
	l.in("wait", "job/web-hook", "--for=condition=complete", "--timeout=60s")
	require.NoError(t, <-l.start(l.plan(2, nil)))
	require.Equal(t, "superseded superseded failed deployed", l.history())
	require.Equal(t, "blue", l.color())
}

// A release of the Helm 4 client is applied on the server, where each field has an owner.
func TestKindRollbackOfHelm4(t *testing.T) {
	client := os.Getenv("HELM_ROLLBACK_HELM4")
	l := newRollbackLab(t, "helm4")
	if client == "" {
		t.Skip("set HELM_ROLLBACK_HELM4 to a Helm 4 client")
	}
	l.two(client)
	l.in("scale", "deployment", "web", "--replicas=4")
	plan := l.plan(1, nil)
	require.Equal(t, "server", plan["apply"])
	require.Equal(t, false, plan["ready"], "kubectl owns the replicas now")
	index := slices.IndexFunc(plan["objects"].([]any), func(o any) bool { return o.(map[string]any)["kind"] == "Deployment" })
	t.Log(plan["objects"].([]any)[index].(map[string]any)["reason"])
	l.upgrade(client, "color=green", "replicas=4") // It says what kubectl says.
	plan = l.plan(2, map[string]any{"wait": "hooks"})
	t.Log(mustJSON(t, plan["checks"]))
	l.client(client, "upgrade", "web", filepath.Join(l.dir, "chart"), "--reset-values", "--force-conflicts", "--set-string", "color=black")
	require.NoError(t, <-l.start(l.plan(2, nil)))
	require.Equal(t, "blue", l.color())
	require.Equal(t, "superseded superseded superseded superseded deployed", l.history())
	l.upgrade(client, "color=white") // No conflict with what was written here.
	require.Equal(t, "white", l.color())
	l.upgrade("helm", "color=grey") // Helm 3 patches, so its fields have to be taken over first.
	plan = l.plan(2, nil)
	t.Log(mustJSON(t, plan["checks"]))
	for _, o := range plan["objects"].([]any) {
		t.Log(o.(map[string]any)["id"], o.(map[string]any)["reason"])
	}
	require.Equal(t, "server", plan["apply"])
	require.Equal(t, true, plan["ready"])
	require.NoError(t, <-l.start(plan))
	require.Equal(t, "blue", l.color())
}

// What a cluster makes of a manifest is no change of it.
const wholeChart = `
apiVersion: v1
kind: Service
metadata: {name: web}
spec: {selector: {app: web}, ports: [{name: http, port: 80}, {name: dns, port: 53, protocol: UDP}]}
---
apiVersion: v1
kind: Secret
metadata: {name: web}
stringData: {password: canary}
---
apiVersion: apps/v1
kind: StatefulSet
metadata: {name: db}
spec:
  serviceName: web
  replicas: 0
  selector: {matchLabels: {app: db}}
  template:
    metadata: {labels: {app: db}}
    spec:
      initContainers: [{name: init, image: "registry.k8s.io/pause:3.10"}]
      containers:
      - name: db
        image: registry.k8s.io/pause:3.10
        ports: [{containerPort: 80}, {containerPort: 53, protocol: UDP}]
        env: [{name: A, value: canary}, {name: B, valueFrom: {secretKeyRef: {name: web, key: password}}}]
        resources: {requests: {cpu: 0.5, memory: 1024Mi}, limits: {cpu: 1500m}}
        readinessProbe: {httpGet: {path: /, port: 80}}
        volumeMounts: [{name: data, mountPath: /data}, {name: config, mountPath: /config}]
      volumes: [{name: config, secret: {secretName: web}}, {name: tmp, emptyDir: {sizeLimit: 1024Mi}}]
  volumeClaimTemplates: [{metadata: {name: data}, spec: {accessModes: [ReadWriteOnce], resources: {requests: {storage: 1024Mi}}}}]
---
apiVersion: batch/v1
kind: CronJob
metadata: {name: web}
spec: {schedule: "0 0 1 1 *", jobTemplate: {spec: {template: {spec: {restartPolicy: Never, containers: [{name: x, image: "registry.k8s.io/pause:3.10"}]}}}}}
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata: {name: web}
spec: {rules: [{host: web.test, http: {paths: [{path: /, pathType: Prefix, backend: {service: {name: web, port: {number: 80}}}}]}}]}
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: web}
spec: {podSelector: {}, ingress: [{ports: [{port: 80}]}]}
---
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata: {name: web}
spec: {maxReplicas: 2, scaleTargetRef: {apiVersion: apps/v1, kind: StatefulSet, name: db}, metrics: [{type: Resource, resource: {name: cpu, target: {type: Utilization, averageUtilization: 80}}}]}
---
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata: {name: web}
spec: {maxUnavailable: 1, selector: {matchLabels: {app: web}}}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: web}
rules: [{apiGroups: [""], resources: [pods], verbs: [get]}]
---
apiVersion: v1
kind: ServiceAccount
metadata: {name: web}
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: web}
spec: {accessModes: [ReadWriteOnce], resources: {requests: {storage: 1024Mi}}}
`

func TestKindRollbackFindsNoFalseDrift(t *testing.T) {
	clients := []string{"helm"}
	if four := os.Getenv("HELM_ROLLBACK_HELM4"); four != "" {
		clients = append(clients, four)
	}
	for _, client := range clients {
		t.Run(filepath.Base(client), func(t *testing.T) {
			l := newRollbackLab(t, "drift-"+filepath.Base(client))
			require.NoError(t, os.WriteFile(filepath.Join(l.dir, "chart", "templates", "all.yaml"), []byte(wholeChart), 0o600))
			l.upgrade(client)
			l.upgrade(client)
			plan := l.plan(1, nil)
			for _, o := range plan["objects"].([]any) {
				o := o.(map[string]any)
				require.Equal(t, []any{"same", false, "dryRun"}, []any{o["action"], o["drift"], o["after"]}, "%s", mustJSON(t, o))
			}
			require.Len(t, plan["objects"], 11)
		})
	}
}
