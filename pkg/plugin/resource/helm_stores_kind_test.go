package resource

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/stretchr/testify/require"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"

	"github.com/omniview/kubernetes/pkg/plugin/helm"
)

type sentRequest struct{ Method, Path, Query, Body string }

// writes says that the API server would keep what this request does.
func (r sentRequest) writes() bool {
	question := strings.HasSuffix(r.Path, "/selfsubjectaccessreviews") || strings.HasSuffix(r.Path, "/selfsubjectreviews")
	if r.Method == http.MethodGet || r.Method == http.MethodHead || r.Method == http.MethodPost && question {
		return false
	}
	query, _ := url.ParseQuery(r.Query)
	if r.Method == http.MethodDelete && len(r.Body) != 0 { // The options of the body count alone.
		var options struct{ DryRun []string }
		return json.Unmarshal([]byte(r.Body), &options) != nil || !slices.Equal(options.DryRun, []string{"All"})
	}
	return !slices.Equal(query["dryRun"], []string{"All"})
}

type tape struct {
	mu   sync.Mutex
	sent []sentRequest
}

func (p *tape) take() []sentRequest {
	p.mu.Lock()
	defer p.mu.Unlock()
	out := p.sent
	p.sent = nil
	return out
}

// taped connects by way of a server that writes down every request.
func (l *rollbackLab) taped() *tape {
	p := &tape{}
	raw, err := clientcmd.LoadFromFile(l.config)
	require.NoError(l.t, err)
	config, err := clientcmd.NewDefaultClientConfig(*raw, &clientcmd.ConfigOverrides{}).ClientConfig()
	require.NoError(l.t, err)
	transport, err := rest.TransportFor(config)
	require.NoError(l.t, err)
	to, err := url.Parse(config.Host)
	require.NoError(l.t, err)
	proxy := httputil.NewSingleHostReverseProxy(to)
	proxy.Transport, proxy.FlushInterval = transport, -1
	server := httptest.NewServer(http.HandlerFunc(func(out http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		r.Body = io.NopCloser(bytes.NewReader(body))
		p.mu.Lock()
		p.sent = append(p.sent, sentRequest{r.Method, r.URL.Path, r.URL.RawQuery, string(body)})
		p.mu.Unlock()
		proxy.ServeHTTP(out, r)
	}))
	l.t.Cleanup(func() { server.CloseClientConnections(); server.Close() })
	at := clientcmdapi.NewConfig()
	at.Clusters["c"], at.AuthInfos["u"] = &clientcmdapi.Cluster{Server: server.URL}, &clientcmdapi.AuthInfo{}
	at.Contexts["by"], at.CurrentContext = &clientcmdapi.Context{Cluster: "c", AuthInfo: "u"}, "by"
	file := filepath.Join(l.dir, "taped")
	require.NoError(l.t, clientcmd.WriteToFile(*at, file))
	l.helmFixture = l.connect(file)
	return p
}

// onlyAsks makes a plan, and fails when one of its requests would be kept or something is another thing after it.
func (l *installLab) onlyAsks(p *tape, what string, ask func() map[string]any) map[string]any {
	l.t.Helper()
	state := func() string {
		return l.in("get", "secrets,configmaps,deployments,statefulsets,jobs,pvc,serviceaccounts", "-o", "custom-columns=K:.kind,N:.metadata.name,U:.metadata.uid,D:.metadata.deletionTimestamp,G:.metadata.generation,V:.data", "--no-headers")
	}
	before := state()
	p.take()
	plan := ask()
	sent := p.take()
	require.NotEmpty(l.t, sent, "nothing was taped")
	for _, r := range sent {
		if r.writes() {
			l.t.Errorf("%s writes: %s %s?%s", what, r.Method, r.Path, r.Query)
		}
	}
	require.Equal(l.t, before, state(), what)
	return plan
}

const mixedChart = `apiVersion: v1
kind: ServiceAccount
metadata: {name: sa}
---
apiVersion: apps/v1
kind: StatefulSet
metadata: {name: db}
spec:
  replicas: 0
  serviceName: db
  selector: {matchLabels: {app: db}}
  template: {metadata: {labels: {app: db}}, spec: {containers: [{name: x, image: registry.k8s.io/pause:3.10}]}}
  volumeClaimTemplates: [{metadata: {name: data}, spec: {accessModes: [ReadWriteOnce], resources: {requests: {storage: 1Mi}}}}]
---
apiVersion: v1
kind: ConfigMap
metadata: {name: hooked, annotations: {helm.sh/hook: "pre-install,pre-upgrade,pre-rollback,pre-delete,post-delete", helm.sh/hook-delete-policy: "before-hook-creation,hook-succeeded"}}
`

func TestKindNoPlanWrites(t *testing.T) {
	const group = "rollback-tape.test"
	l := newInstallLab(t, "tape")
	t.Cleanup(func() { l.kubectl("delete", "crd", "things."+group, "--ignore-not-found") })
	files := l.definition(group)
	files["templates/more.yaml"] = mixedChart
	l.adds(files)
	p := l.taped()
	plan := l.onlyAsks(p, "install", func() map[string]any {
		return l.plan("color: red", map[string]any{"onFailure": "uninstall", "accept": []any{"deletesData"}})
	})
	require.Empty(t, l.kubectl("get", "crd", "things."+group, "--ignore-not-found", "-o", "name"))
	require.NoError(t, <-l.start(plan))
	l.onlyAsks(p, "install of a taken name", func() map[string]any { return l.plan("", nil) })
	require.NoError(t, <-l.start(l.onlyAsks(p, "upgrade", func() map[string]any {
		return l.upgradeLab.plan("color: blue", map[string]any{"onFailure": "rollback", "accept": []any{"deletesData"}})
	})))
	l.onlyAsks(p, "rollback", func() map[string]any { return l.rollbackLab.plan(1, nil) })
	for name, o := range map[string]map[string]any{"uninstall": nil, "uninstall, history": {"keepHistory": true}, "uninstall, no hooks": {"skipHooks": true}, "uninstall, data": {"accept": []any{"deletesData"}}} {
		l.onlyAsks(p, name, func() map[string]any { return l.away(o) })
	}
	l.in("label", "--overwrite", "secret", "sh.helm.release.v1.web.v2", "status=pending-upgrade")
	l.onlyAsks(p, "recovery", func() map[string]any {
		answer, err := l.call(helm.ReleaseType, "helm.release.recovery.plan", map[string]any{})
		require.NoError(t, err)
		return answer
	})
	l.in("label", "--overwrite", "secret", "sh.helm.release.v1.web.v2", "status=deployed")
	require.NoError(t, <-l.start(l.away(map[string]any{"accept": []any{"deletesData"}})))
	require.True(t, slices.ContainsFunc(p.take(), sentRequest.writes), "the tape does not see a write")
}

func TestKindUninstallAsksForAHookOfAName(t *testing.T) {
	l := newInstallLab(t, "away-hook-name")
	l.adds(map[string]string{"templates/h.yaml": "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: shared, annotations: {helm.sh/hook: pre-delete}}\ndata: {of: chart}\n"})
	require.NoError(t, <-l.start(l.plan("", nil)))
	l.in("create", "configmap", "shared", "--from-literal=of=somebody")
	plan := l.away(nil)
	l.keep("uninstall-plan-hook-name", plan)
	require.Equal(t, false, plan["ready"])
	require.True(t, strings.HasPrefix(checkOf(plan, "hookObjects"), "fail: "))
	require.Equal(t, "somebody", l.in("get", "configmap", "shared", "-o", "jsonpath={.data.of}"))
	require.NoError(t, <-l.start(l.away(map[string]any{"skipHooks": true})), "the way without the hook")
	require.Equal(t, "somebody", l.in("get", "configmap", "shared", "-o", "jsonpath={.data.of}"))

	require.NoError(t, <-l.start(l.plan("", nil)))
	plan = l.away(map[string]any{"accept": []any{"hookObjects"}})
	l.keep("uninstall-plan-hook-name-accepted", plan)
	require.Contains(t, plan["execute"].(map[string]any)["input"].(map[string]any)["accepted"], "ConfigMap/shared")
	require.NoError(t, <-l.start(plan))
	require.Equal(t, "chart", l.in("get", "configmap", "shared", "-o", "jsonpath={.data.of}"))
}

// Two clients that are set to different stores install one name at once. The failed one is uninstalled then.
func TestKindUninstallBesideTheOtherStore(t *testing.T) {
	for name, restarted := range map[string]bool{"away-both": false, "away-both-new": true} {
		l := newInstallLab(t, name)
		other := *l.rollbackLab
		second := &installLab{&upgradeLab{rollbackLab: &other, charts: l.charts}}
		// Both passed their last check before one of them stores its record.
		atOne, atTwo := &way{}, &way{}
		var both sync.WaitGroup
		both.Add(2)
		meets := func(first func(string, string) bool) func(string, string) {
			return func(method, path string) {
				if first(method, path) {
					both.Done()
					both.Wait()
				}
			}
		}
		atOne.before, atTwo.before = meets(first(http.MethodPost, "/secrets")), meets(first(http.MethodPost, "/configmaps"))
		l.by(atOne)
		other.by(atTwo)
		blue, green := l.plan("color: blue", map[string]any{"storage": "secret"}), second.plan("color: green", map[string]any{"storage": "configmap"})
		a, b := l.start(blue), other.start(green)
		one, two := <-a, <-b
		failed, in, healthy := l, "secret", "configmap"
		if one == nil {
			failed, in, healthy = second, "configmap", "secret"
		}
		if one == nil && two == nil {
			t.Fatal("both runs made the same objects")
		}
		if restarted {
			failed.helmFixture = l.connect(l.config)
		}
		before := l.objects()
		plan := failed.away(map[string]any{"storage": in})
		l.keep("uninstall-plan-other-store", plan)
		require.True(t, strings.HasPrefix(checkOf(plan, "otherStore"), "fail: "))
		require.Equal(t, int64(0), plan["counts"].(map[string]any)["delete"], mustJSON(t, plan["objects"]))
		require.NoError(t, <-failed.start(plan))
		require.Equal(t, before, l.objects(), "it deleted objects of the other release")
		if one != nil && two != nil {
			t.Log("both runs failed, and each kept what it made")
			continue
		}
		plan = failed.away(map[string]any{"storage": healthy})
		require.True(t, strings.HasPrefix(checkOf(plan, "otherStore"), "pass: "))
		require.NoError(t, <-failed.start(plan))
		require.Empty(t, l.objects())
	}
}
