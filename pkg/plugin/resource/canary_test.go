//go:build canary

// Canary leak test of the resource lane (plan item E11, local M0 version): the real provider, SDK controller and
// gRPC service, the real kubeauth client built from a kubeconfig under a canary home directory, and an HTTP API
// fixture that answers with canary names and with errors whose messages carry them. canary.Recorder.Assert fails if a
// canary reaches a span or a log line at Warn or above. Run with `make canary`.
package resource

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/canary"
	"github.com/omniview/kubernetes/pkg/connid"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	resourceplugin "github.com/omniviewdev/plugin-sdk/pkg/resource/v2/plugin"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/rest"
)

const canaryUID = "uid-canary-q7"

// canaryStatus is the Status body an API server sends for a refusal; its message names the canary object.
func canaryStatus(code int32, reason metav1.StatusReason, resource, name string) string {
	data, _ := json.Marshal(metav1.Status{
		TypeMeta: metav1.TypeMeta{Kind: "Status", APIVersion: "v1"}, Status: metav1.StatusFailure, Code: code, Reason: reason,
		Message: fmt.Sprintf("%s %q in namespace %q of context %q at %s: %s", resource, name, canary.Namespace, canary.Context, canary.Kubeconfig, reason),
		Details: &metav1.StatusDetails{Name: name, Kind: resource},
	})
	return string(data)
}

func writeJSON(w http.ResponseWriter, code int, body string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_, _ = w.Write([]byte(body))
}

// canaryAPI answers the objects of the canary namespace, and refuses everything else with a message that names them.
func canaryAPI(t *testing.T) func(http.ResponseWriter, *http.Request) bool {
	meta := func(name string) metav1.ObjectMeta {
		return metav1.ObjectMeta{Name: name, Namespace: canary.Namespace, UID: canaryUID, ResourceVersion: "7", Labels: map[string]string{"app": "app-canary-q7"}}
	}
	pod := &corev1.Pod{TypeMeta: metav1.TypeMeta{Kind: "Pod", APIVersion: "v1"}, ObjectMeta: meta(canary.Pod),
		Spec:   corev1.PodSpec{NodeName: canary.Node, Containers: []corev1.Container{{Name: canary.Container, Image: "registry.invalid/canary:1"}}},
		Status: corev1.PodStatus{Phase: corev1.PodRunning}}
	secret := &corev1.Secret{TypeMeta: metav1.TypeMeta{Kind: "Secret", APIVersion: "v1"}, ObjectMeta: meta(canary.Secret), Type: corev1.SecretTypeOpaque,
		Data: map[string][]byte{canary.SecretKey: []byte(canary.SecretVal)}}
	configMap := &corev1.ConfigMap{TypeMeta: metav1.TypeMeta{Kind: "ConfigMap", APIVersion: "v1"}, ObjectMeta: meta(canary.ConfigMap),
		Data: map[string]string{canary.SecretKey: canary.SecretVal}}
	node := &corev1.Node{TypeMeta: metav1.TypeMeta{Kind: "Node", APIVersion: "v1"}, ObjectMeta: metav1.ObjectMeta{Name: canary.Node, UID: canaryUID, ResourceVersion: "7"}}
	podList := &corev1.PodList{TypeMeta: metav1.TypeMeta{Kind: "PodList", APIVersion: "v1"}, ListMeta: metav1.ListMeta{ResourceVersion: "7"}, Items: []corev1.Pod{*pod}}
	ns := "/api/v1/namespaces/" + canary.Namespace
	return func(w http.ResponseWriter, r *http.Request) bool {
		path := r.URL.Path
		switch {
		case r.Method == http.MethodGet && path == ns+"/pods/"+canary.Pod:
			writeJSON(w, 200, mustJSON(t, pod))
		case r.Method == http.MethodGet && path == ns+"/pods":
			writeJSON(w, 200, mustJSON(t, podList))
		case r.Method == http.MethodGet && path == ns+"/secrets/"+canary.Secret:
			writeJSON(w, 200, mustJSON(t, secret))
		case r.Method == http.MethodGet && path == ns+"/configmaps/"+canary.ConfigMap:
			writeJSON(w, 200, mustJSON(t, configMap))
		case r.Method == http.MethodGet && path == "/api/v1/nodes/"+canary.Node:
			writeJSON(w, 200, mustJSON(t, node))
		case r.Method == http.MethodPut:
			writeJSON(w, 409, canaryStatus(409, metav1.StatusReasonConflict, "pods", canary.Pod))
		case r.Method == http.MethodPost:
			writeJSON(w, 403, canaryStatus(403, metav1.StatusReasonForbidden, "pods", canary.Pod))
		case r.Method == http.MethodDelete:
			writeJSON(w, 500, canaryStatus(500, metav1.StatusReasonInternalError, "pods", canary.Pod))
		case r.Method == http.MethodPatch:
			writeJSON(w, 403, canaryStatus(403, metav1.StatusReasonForbidden, "nodes", canary.Node))
		case strings.HasPrefix(path, ns+"/") || strings.HasPrefix(path, "/apis/apps/v1/namespaces/"):
			writeJSON(w, 404, canaryStatus(404, metav1.StatusReasonNotFound, "objects", path))
		default:
			return false
		}
		return true
	}
}

// canaryDiscovery is a cluster with the core kinds the canary exercises, every verb allowed.
func canaryDiscovery(t *testing.T) map[string]string {
	verbs := metav1.Verbs{"create", "delete", "get", "list", "patch", "update", "watch"}
	core := metav1.APIResourceList{GroupVersion: "v1", APIResources: []metav1.APIResource{
		{Name: "pods", Kind: "Pod", Namespaced: true, Verbs: verbs},
		{Name: "pods/log", Kind: "Pod", Namespaced: true, Verbs: metav1.Verbs{"get"}},
		{Name: "secrets", Kind: "Secret", Namespaced: true, Verbs: verbs},
		{Name: "configmaps", Kind: "ConfigMap", Namespaced: true, Verbs: verbs},
		{Name: "nodes", Kind: "Node", Namespaced: false, Verbs: verbs},
		{Name: "namespaces", Kind: "Namespace", Namespaced: false, Verbs: verbs},
	}}
	apps := metav1.APIResourceList{GroupVersion: "apps/v1", APIResources: []metav1.APIResource{{Name: "deployments", Kind: "Deployment", Namespaced: true, Verbs: verbs}}}
	entry := metav1.GroupVersionForDiscovery{GroupVersion: "apps/v1", Version: "v1"}
	return map[string]string{
		"/api":          mustJSON(t, metav1.APIVersions{Versions: []string{"v1"}}),
		"/api/v1":       mustJSON(t, core),
		"/apis":         mustJSON(t, metav1.APIGroupList{Groups: []metav1.APIGroup{{Name: "apps", Versions: []metav1.GroupVersionForDiscovery{entry}, PreferredVersion: entry}}}),
		"/apis/apps/v1": mustJSON(t, apps),
		kubeSystemPath:  `{"apiVersion":"v1","kind":"Namespace","metadata":{"name":"kube-system","uid":"fixture-cluster"}}`,
	}
}

// canaryKubeconfig writes a kubeconfig for the canary context under a canary home directory.
func canaryKubeconfig(t *testing.T, server string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), strings.TrimPrefix(canary.Kubeconfig, "/"))
	require.NoError(t, os.MkdirAll(filepath.Dir(path), 0o700))
	writeInventoryKubeconfig(t, path, server, canary.Context)
	return path
}

// canaryHelmHome points helm at a canary home directory that holds one repository whose server is gone.
func canaryHelmHome(t *testing.T) {
	t.Helper()
	home := filepath.Join(t.TempDir(), strings.TrimPrefix(canary.Home, "/"))
	gone := httptest.NewServer(http.NotFoundHandler())
	gone.Close()
	for env, dir := range map[string]string{"HELM_CONFIG_HOME": ".config/helm", "HELM_CACHE_HOME": ".cache/helm", "HELM_DATA_HOME": ".local/share/helm"} {
		require.NoError(t, os.MkdirAll(filepath.Join(home, dir), 0o700))
		t.Setenv(env, filepath.Join(home, dir))
	}
	repositories := filepath.Join(home, ".config/helm/repositories.yaml")
	t.Setenv("HELM_REPOSITORY_CONFIG", repositories)
	t.Setenv("HELM_REPOSITORY_CACHE", filepath.Join(home, ".cache/helm/repository"))
	content := "apiVersion: \"\"\ngenerated: \"0001-01-01T00:00:00Z\"\nrepositories:\n- name: " + canary.HelmRepo + "\n  url: " + gone.URL + "/charts-canary-q7\n  username: user-canary-q7\n  password: pass-canary-q7\n"
	require.NoError(t, os.WriteFile(repositories, []byte(content), 0o600))
}

func startCanaryProvider(t *testing.T, ctx context.Context, api *refreshHTTPFixture) (*kubernetesProvider, *resourceplugin.Client, resourcev2.AccessRoute, string) {
	t.Helper()
	t.Setenv("HELM_DRIVER", "secret")
	configFile := canaryKubeconfig(t, api.url)
	provider, err := newKubernetesProvider(zap.S(), func(string) {})
	require.NoError(t, err)
	t.Cleanup(func() { _ = provider.Close() })
	connection := types.Connection{ID: canary.Context, Name: canary.Context, Data: map[string]any{"kubeconfig": configFile, connid.DataKeyContext: canary.Context}}
	require.NoError(t, provider.ApplyConnections(ctx, []types.Connection{connection}))
	status, err := provider.StartConnection(ctx, connection.ID)
	t.Logf("start: status=%s err=%v", status.Status, err)
	return provider, nativeBoundaryGRPCClient(t, provider), resourcev2.AccessRoute{Connection: connection.ID}, configFile
}

func canaryAddress(token, name string, namespaced bool) resourcev2.ResourceAddress {
	address := resourcev2.ResourceAddress{Provider: "kubernetes", Type: token, ID: name}
	if namespaced {
		address.Scope = []resourcev2.ScopeEntry{{Dimension: "namespace", Value: canary.Namespace}}
	}
	return address
}

func TestCanaryResourceLane(t *testing.T) {
	recorder := canary.Install(t)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	api, _ := newRefreshHTTPFixture(t)
	api.setDocuments(canaryDiscovery(t))
	api.mu.Lock()
	api.hook = canaryAPI(t)
	api.mu.Unlock()
	canaryHelmHome(t)

	_, client, route, _ := startCanaryProvider(t, ctx, api)
	catalog, err := client.Catalog(ctx, resourcev2.CatalogRequest{Route: route})
	require.NoError(t, err)
	ctx = resourcev2.WithCatalogRevisionForRoute(ctx, catalog.Provider, route, catalog.Revision)
	descriptors := map[string]resourcev2.ResourceType{}
	for _, descriptor := range catalog.Types {
		descriptors[descriptor.Type] = descriptor
	}
	representationOf := func(token string) string { return descriptors[token].DefaultRepresentation }
	representation := representationOf("k8s:/pods")
	require.NotEmpty(t, representation, "the catalog has the pods")
	const authority = "host-authority"
	note := func(what string, err error) { t.Logf("%s: code=%q %v", what, resourcev2.ErrorCode(err), err) }

	// reads
	podAddress := canaryAddress("k8s:/pods", canary.Pod, true)
	podAddress.Authority = authority
	record, err := client.Get(ctx, resourcev2.GetRequest{Route: route, Reference: resourcev2.ResourceReference{Address: podAddress}, Representation: representation})
	require.NoError(t, err, "the canary pod is served")
	for _, missing := range []resourcev2.ResourceAddress{
		canaryAddress("k8s:/pods", "pod-missing-canary-q7", true),
		canaryAddress("k8s:/secrets", "secret-missing-canary-q7", true),
		canaryAddress("k8s:apps/deployments", canary.Deployment, true),
		canaryAddress("k8s:/nodes", "node-missing-canary-q7", false),
	} {
		missing.Authority = authority
		_, err = client.Get(ctx, resourcev2.GetRequest{Route: route, Reference: resourcev2.ResourceReference{Address: missing}, Representation: representationOf(missing.Type)})
		note("get "+missing.Type, err)
	}
	namespaces := []string{canary.Namespace}
	for _, token := range []string{"k8s:/pods", "k8s:/secrets", "k8s:apps/deployments", "k8s:/nodes"} {
		var scope resourcev2.QueryScope
		for _, dimension := range descriptors[token].QueryDimensions {
			if dimension.Name == "namespace" {
				scope = append(scope, resourcev2.ScopeConstraint{Dimension: dimension.Name, Match: resourcev2.ScopeOneOf, Values: &namespaces})
			} else {
				scope = append(scope, resourcev2.ScopeConstraint{Dimension: dimension.Name, Match: resourcev2.ScopeAny})
			}
		}
		_, err = client.Enumerate(ctx, resourcev2.EnumerateRequest{Target: resourcev2.ReadTarget{Route: route, Provider: "kubernetes", Authority: authority, Type: token,
			Scope: scope, Representation: representationOf(token)}, PageSize: 50})
		note("enumerate "+token, err)
	}

	// mutations: every one refused by the server with a message that names the canary
	_, err = client.Mutate(ctx, resourcev2.MutationRequest{Route: route, Reference: record.Reference, Operation: "update", Input: record.Body, ExpectedRevision: record.SourceRevision})
	note("update", err)
	created := resourcev2.ResourceReference{Address: canaryAddress("k8s:/pods", "pod-new-canary-q7", true)}
	created.Address.Authority = authority
	body := editorTestValue(t, map[string]any{"apiVersion": "v1", "kind": "Pod", "metadata": map[string]any{"name": "pod-new-canary-q7", "namespace": canary.Namespace},
		"spec": map[string]any{"containers": []any{map[string]any{"name": canary.Container, "image": "registry.invalid/canary:1"}}}})
	_, err = client.Mutate(ctx, resourcev2.MutationRequest{Route: route, Reference: created, Operation: "create", Input: body})
	note("create", err)
	_, err = client.Mutate(ctx, resourcev2.MutationRequest{Route: route, Reference: record.Reference, Operation: "delete", Input: resourcev2.Value{Kind: "null"}})
	note("delete", err)

	// the Secret value reveal, the data inspection and the data update of a Secret and a ConfigMap
	uid := canaryUID
	secretRef := resourcev2.ResourceReference{Address: canaryAddress("k8s:/secrets", canary.Secret, true), Incarnation: &uid}
	secretRef.Address.Authority = authority
	configRef := resourcev2.ResourceReference{Address: canaryAddress("k8s:/configmaps", canary.ConfigMap, true), Incarnation: &uid}
	configRef.Address.Authority = authority
	for _, action := range []struct {
		name      string
		reference resourcev2.ResourceReference
		id        string
		input     any
	}{
		{"reveal", secretRef, secretValueAction, map[string]any{"namespace": canary.Namespace, "key": canary.SecretKey}},
		{"copy", secretRef, secretCopyAction, map[string]any{"namespace": canary.Namespace, "key": canary.SecretKey}},
		{"reveal missing key", secretRef, secretValueAction, map[string]any{"namespace": canary.Namespace, "key": "missing-" + canary.SecretKey}},
		{"inspect secret", secretRef, "kubernetes.data-inspect.v1", map[string]any{}},
		{"inspect configmap", configRef, "kubernetes.data-inspect.v1", map[string]any{}},
		{"update secret", secretRef, "kubernetes.data-update.v1", map[string]any{"resourceVersion": "7", "changes": []any{map[string]any{"op": "set", "key": canary.SecretKey, "value": "bmV3LWNhbmFyeQ==", "encoding": "base64"}}}},
		{"update configmap", configRef, "kubernetes.data-update.v1", map[string]any{"resourceVersion": "7", "changes": []any{map[string]any{"op": "set", "key": canary.SecretKey, "encoding": "text", "value": "new-" + canary.SecretVal}}}},
		{"unsupported", record.Reference, "canary-unsupported", map[string]any{}},
	} {
		_, err = client.Action(ctx, resourcev2.ActionRequest{Route: route, Reference: action.reference, Action: action.id, Input: editorTestValue(t, action.input)})
		note("action "+action.name, err)
	}

	// node actions: the node is served, every patch is refused
	nodeRef := resourcev2.ResourceReference{Address: canaryAddress("k8s:/nodes", canary.Node, false), Incarnation: &uid}
	nodeRef.Address.Authority = authority
	for _, action := range []struct {
		id    string
		input any
	}{
		{"cordon", map[string]any{}},
		{"uncordon", map[string]any{}},
		{"add-taint", map[string]any{"key": "taint-canary-q7", "value": "v-canary-q7", "effect": "NoSchedule"}},
		{"get-conditions", map[string]any{}},
	} {
		_, err = client.Action(ctx, resourcev2.ActionRequest{Route: route, Reference: nodeRef, Action: action.id, Input: editorTestValue(t, action.input)})
		note("node "+action.id, err)
	}

	// helm: a repository under the canary home whose server is gone, and releases that the server refuses
	addressOf := func(token, name string) resourcev2.ResourceAddress {
		namespaced := false
		for _, dimension := range descriptors[token].IdentityDimensions {
			namespaced = namespaced || dimension.Name == "namespace"
		}
		address := canaryAddress(token, name, namespaced)
		if !namespaced {
			address.Scope = []resourcev2.ScopeEntry{{Dimension: "domain", Value: "helm-client"}}
		}
		address.Authority = authority
		return address
	}
	repoAddress := addressOf("helm:repositories", canary.HelmRepo)
	_, err = client.Get(ctx, resourcev2.GetRequest{Route: route, Reference: resourcev2.ResourceReference{Address: repoAddress}, Representation: representationOf("helm:repositories")})
	note("get helm repository", err)
	for _, action := range []string{"refresh-repository", "list-charts"} {
		_, err = client.Action(ctx, resourcev2.ActionRequest{Route: route, Reference: resourcev2.ResourceReference{Address: repoAddress}, Action: action, Input: editorTestValue(t, map[string]any{})})
		note("helm repository "+action, err)
	}
	_, err = client.Mutate(ctx, resourcev2.MutationRequest{Route: route, Reference: resourcev2.ResourceReference{Address: repoAddress}, Operation: "delete", Input: resourcev2.Value{Kind: "null"}})
	note("helm repository delete", err)
	releaseAddress := addressOf("helm:releases", canary.Release)
	_, err = client.Get(ctx, resourcev2.GetRequest{Route: route, Reference: resourcev2.ResourceReference{Address: releaseAddress}, Representation: representationOf("helm:releases")})
	note("get helm release", err)
	for _, action := range []string{"get-values", "get-history", "get-manifest"} {
		_, err = client.Action(ctx, resourcev2.ActionRequest{Route: route, Reference: resourcev2.ResourceReference{Address: releaseAddress}, Action: action, Input: editorTestValue(t, map[string]any{"revision": 1})})
		note("helm release "+action, err)
	}
	for action, input := range map[string]map[string]any{"helm.release.rollback.plan": {"to": 1}, "helm.release.recovery.plan": {}} {
		_, err = client.Action(ctx, resourcev2.ActionRequest{Route: route, Reference: resourcev2.ResourceReference{Address: releaseAddress}, Action: action, Input: editorTestValue(t, input)})
		note("helm release "+action, err)
	}
	for _, input := range []map[string]any{
		{"source": "release", "values": "password: " + canary.SecretVal},
		{"source": "repository", "repository": canary.HelmRepo, "chart": "web", "version": "1.0.0", "values": "a: b: " + canary.SecretVal},
		{"source": "oci", "reference": "oci://127.0.0.1:1/" + canary.HelmRepo, "version": "1.0.0"},
	} {
		_, err = client.Action(ctx, resourcev2.ActionRequest{Route: route, Reference: resourcev2.ResourceReference{Address: releaseAddress}, Action: "helm.release.upgrade.plan", Input: editorTestValue(t, input)})
		note("helm release upgrade plan", err)
	}

	stats := recorder.Assert(t)
	stats.RequireSome(t)
	require.Positive(t, stats.Shipped, "the refusals were logged at Warn or above")
}

// A connection whose API server refuses everything with a message that names the canaries: the start, the catalog
// discovery and the connection check all fail.
func TestCanaryResourceConnectionStartFails(t *testing.T) {
	recorder := canary.Install(t)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	api, _ := newRefreshHTTPFixture(t)
	api.mu.Lock()
	api.hook = func(w http.ResponseWriter, r *http.Request) bool {
		writeJSON(w, 500, canaryStatus(500, metav1.StatusReasonInternalError, "discovery", r.URL.Path))
		return true
	}
	api.mu.Unlock()
	provider, client, route, _ := startCanaryProvider(t, ctx, api)
	_, err := client.Catalog(ctx, resourcev2.CatalogRequest{Route: route})
	t.Logf("catalog: code=%q", resourcev2.ErrorCode(err))
	_, err = provider.StartConnection(ctx, canary.Context)
	t.Logf("restart: %v", err != nil)
	stats := recorder.Assert(t)
	stats.RequireSome(t)
}

// The inventory of kubeconfigs: one missing under the canary home, one unreadable, one malformed, one good; the watch of
// a directory that does not exist; and the connection check against a server that refuses, fails and is gone.
func TestCanaryConnectionInventoryAndCheck(t *testing.T) {
	recorder := canary.Install(t)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()

	home := filepath.Join(t.TempDir(), "home", "canaryuser")
	good := filepath.Join(home, ".kube", "config")
	require.NoError(t, os.MkdirAll(filepath.Dir(good), 0o700))
	writeInventoryKubeconfig(t, good, "https://127.0.0.1:1", canary.Context, canary.Context+"-b")
	duplicate := filepath.Join(home, ".kube", "config-canary-dup")
	writeInventoryKubeconfig(t, duplicate, "https://127.0.0.1:1", canary.Context)
	malformed := filepath.Join(home, ".kube", "config-canary-malformed")
	require.NoError(t, os.WriteFile(malformed, []byte("apiVersion: v1\nkind: Config\ncontexts: [ ctx-canary-q7: {\n"), 0o600))
	unreadable := filepath.Join(home, ".kube", "config-canary-unreadable")
	require.NoError(t, os.WriteFile(unreadable, []byte("x"), 0o000))
	paths := []string{canary.Kubeconfig, filepath.Join(canary.Home, "missing-dir", "config"), malformed, unreadable, good, duplicate}

	p := &kubeConnectionProvider{logger: zap.S()}
	session := connectionTestSession(ctx, paths...)
	connections, err := p.LoadConnections(session)
	require.NoError(t, err)
	require.NotEmpty(t, connections)
	watchCtx, stopWatch := context.WithCancel(session)
	stream, err := p.WatchConnections(watchCtx)
	if err == nil {
		select {
		case <-stream:
		case <-time.After(2 * time.Second):
		}
	}
	stopWatch()

	for _, connection := range connections {
		bundle, err := LoadBoundedResourceClients(ctx, &connection)
		t.Logf("clients of %d: %v", len(connection.ID), err != nil)
		_ = bundle
	}
	missing := types.Connection{ID: canary.Context, Name: canary.Context, Data: map[string]any{"kubeconfig": canary.Kubeconfig, connid.DataKeyContext: canary.Context}}
	_, err = LoadBoundedResourceClients(ctx, &missing)
	require.Error(t, err)

	refusing := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 403, canaryStatus(403, metav1.StatusReasonForbidden, "apis", canary.Context))
	}))
	defer refusing.Close()
	failing := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "server of "+canary.Context+" for "+canary.Namespace+" failed", http.StatusBadGateway)
	}))
	defer failing.Close()
	gone := httptest.NewServer(http.NotFoundHandler())
	gone.Close()
	for _, server := range []string{refusing.URL, failing.URL, gone.URL} {
		config := &rest.Config{Host: server, Username: "user-canary-q7"}
		discoveryClient, err := discovery.NewDiscoveryClientForConfig(config)
		require.NoError(t, err)
		dynamicClient, err := dynamic.NewForConfig(config)
		require.NoError(t, err)
		connection := missing
		status, err := p.CheckConnection(ctx, &connection, &clients.ClientSet{DiscoveryClient: discoveryClient, DynamicClient: dynamicClient})
		t.Logf("check: %s %v", status.Status, err)
	}

	stats := recorder.Assert(t)
	stats.RequireSome(t)
	require.Positive(t, stats.Shipped)
}
