package resource

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/connid"
	"github.com/omniview/kubernetes/pkg/plugin/helm"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	resourceplugin "github.com/omniviewdev/plugin-sdk/pkg/resource/v2/plugin"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	appsv1 "k8s.io/api/apps/v1"
	autoscalingv1 "k8s.io/api/autoscaling/v1"
	corev1 "k8s.io/api/core/v1"
	policyv1 "k8s.io/api/policy/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	k8stypes "k8s.io/apimachinery/pkg/types"
)

// Only the Kubernetes API is substituted. Use the plugin's provider, SDK
// controller, and gRPC service, with the frozen discovery inputs and no local state.
func startActionTransport(t *testing.T, ctx context.Context, hook func(http.ResponseWriter, *http.Request) bool) (*resourceplugin.Client, resourcev2.AccessRoute, resourcev2.Catalog) {
	t.Helper()
	_, client, route, catalog := startFixtureTransport(t, ctx, hook)
	return client, route, catalog
}

// startFixtureTransport is startActionTransport with the provider it serves.
func startFixtureTransport(t *testing.T, ctx context.Context, hook func(http.ResponseWriter, *http.Request) bool) (*kubernetesProvider, *resourceplugin.Client, resourcev2.AccessRoute, resourcev2.Catalog) {
	t.Helper()
	t.Setenv("HELM_DRIVER", "secret")
	api, _ := newRefreshHTTPFixture(t)
	documents := map[string]string{
		kubeSystemPath: `{"apiVersion":"v1","kind":"Namespace","metadata":{"name":"kube-system","uid":"fixture-cluster"}}`,
	}
	groups := metav1.APIGroupList{}
	for _, list := range actionBaselineDiscovery().lists {
		group, version, grouped := strings.Cut(list.GroupVersion, "/")
		if !grouped {
			documents["/api/"+list.GroupVersion] = mustJSON(t, list)
			continue
		}
		entry := metav1.GroupVersionForDiscovery{GroupVersion: list.GroupVersion, Version: version}
		groups.Groups = append(groups.Groups, metav1.APIGroup{Name: group, Versions: []metav1.GroupVersionForDiscovery{entry}, PreferredVersion: entry})
		documents["/apis/"+list.GroupVersion] = mustJSON(t, list)
	}
	documents["/apis"] = mustJSON(t, groups)
	api.setDocuments(documents)
	api.mu.Lock()
	api.hook = hook
	api.mu.Unlock()

	const profile = "action-transport"
	configFile := filepath.Join(t.TempDir(), "config")
	writeInventoryKubeconfig(t, configFile, api.url, profile)
	provider, err := newKubernetesProvider(zap.NewNop().Sugar(), func(string) {})
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, provider.Close()) })
	connection := types.Connection{ID: profile, Name: "Isolated action API", Data: map[string]any{"kubeconfig": configFile, connid.DataKeyContext: profile}}
	require.NoError(t, provider.ApplyConnections(ctx, []types.Connection{connection}))
	status, err := provider.StartConnection(ctx, connection.ID)
	require.NoError(t, err)
	require.Equal(t, types.ConnectionStatusConnected, status.Status)

	client := nativeBoundaryGRPCClient(t, provider)
	route := resourcev2.AccessRoute{Connection: connection.ID}
	catalog, err := client.Catalog(ctx, resourcev2.CatalogRequest{Route: route})
	require.NoError(t, err)
	return provider, client, route, catalog
}

func TestActionCatalogScopesThroughGRPC(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	client, route, catalog := startActionTransport(t, ctx, nil)
	pluginRoute := resourcev2.AccessRoute{Connection: ""}
	pinnedRoute := resourcev2.WithCatalogRevisionForRoute(ctx, catalog.Provider, route, catalog.Revision)
	pinnedDefault := resourcev2.WithCatalogRevision(ctx, catalog.Revision)
	staleDefault := resourcev2.WithCatalogRevision(ctx, "stale")

	t.Run("plugin", func(t *testing.T) {
		for _, observation := range []context.Context{ctx, staleDefault} {
			actions, err := client.GetActions(observation, pluginRoute, "")
			require.NoError(t, err)
			require.NotEmpty(t, actions)
			for _, action := range actions {
				require.Equal(t, sdkaction.ScopePlugin, action.Scope, action.ID)
				require.Regexp(t, `^(helm\.(charts|source)|kustomize)\.`, action.ID, "only what is about this machine needs no connection")
			}
		}
		for _, id := range []string{"kubernetes.server-info.v1", "helm.release.install"} {
			_, err := client.Action(ctx, resourcev2.ActionRequest{Route: pluginRoute, Action: id, Input: resourcev2.Value{Kind: "map"}})
			require.Error(t, err, "%s is of a connection", id)
		}
	})
	t.Run("connection", func(t *testing.T) {
		wantIDs := []string{"kubernetes.server-info.v1", "kubernetes.discovery.v1", "kubernetes.metrics.v1", "kubernetes.tigera-evidence.v1"}
		for _, observation := range []context.Context{pinnedRoute, pinnedDefault} {
			actions, err := client.GetActions(observation, route, "")
			require.NoError(t, err)
			require.Len(t, actions, len(wantIDs))
			for _, id := range wantIDs {
				descriptor := discoveredAction(t, actions, id)
				require.Equal(t, sdkaction.ScopeConnection, descriptor.Scope, id)
				require.Equal(t, sdkaction.EffectRead, descriptor.Effect, id)
				require.False(t, descriptor.Streaming, id)
				require.Nil(t, descriptor.Confirmation, id)
				require.True(t, descriptor.Hidden, "%s is a caller-only protocol", id)
				require.False(t, descriptor.AgentEligible(), id)
			}
		}
	})
	t.Run("connection declarations need no pin, a type needs one", func(t *testing.T) {
		staleRoute := resourcev2.WithCatalogRevisionForRoute(pinnedDefault, catalog.Provider, route, "stale")
		for _, observation := range []context.Context{ctx, staleDefault, staleRoute} {
			// The route of connection scope may belong to another plugin, so no catalog of this plugin fences it.
			actions, err := client.GetActions(observation, route, "")
			require.NoError(t, err)
			require.Len(t, actions, 4)
			_, err = client.GetActions(observation, route, "k8s:apps/deployments")
			require.Equal(t, "RESET_REQUIRED", resourcev2.ErrorCode(err))
		}
	})
	t.Run("unknown type on the connection", func(t *testing.T) {
		const formerQueryType = "kubernetes:editor-queries"
		for _, typ := range catalog.Types {
			require.NotEqual(t, formerQueryType, typ.Type)
		}
		for _, token := range []string{"k8s:fixture.example.invalid/widgets", formerQueryType} {
			_, err := client.GetActions(pinnedRoute, route, token)
			require.Equal(t, "NOT_FOUND", resourcev2.ErrorCode(err), token)
		}
	})
	t.Run("typed lookup without a connection", func(t *testing.T) {
		_, err := client.GetActions(pinnedDefault, pluginRoute, "k8s:apps/deployments")
		require.Equal(t, "INVALID_REQUEST", resourcev2.ErrorCode(err))
	})
}

func TestKubernetesActionRegistrationThroughGRPC(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	client, route, catalog := startActionTransport(t, ctx, nil)
	ctx = resourcev2.WithCatalogRevisionForRoute(ctx, catalog.Provider, route, catalog.Revision)
	features, err := client.Features(ctx)
	require.NoError(t, err)
	require.True(t, features.Has(resourcev2.FeatureStreamingActions))

	byType := make(map[string][]sdkaction.Descriptor)
	for _, typ := range catalog.Types {
		if !slices.ContainsFunc(typ.Capabilities, func(capability resourcev2.Capability) bool { return capability.Operation == resourcev2.OperationAction }) {
			continue
		}
		actions, err := client.GetActions(ctx, route, typ.Type)
		require.NoError(t, err, "discover actions for %s", typ.Type)
		byType[typ.Type] = actions
	}
	for typ, actions := range map[string]map[string]sdkaction.Effect{
		helm.ReleaseType:        {"helm.release.upgrade": sdkaction.EffectDestructive, "helm.release.rollback": sdkaction.EffectDestructive, "helm.release.recover": sdkaction.EffectWrite, "helm.release.uninstall": sdkaction.EffectDestructive},
		"k8s:/nodes":            {"drain": sdkaction.EffectDestructive, "add-taint": sdkaction.EffectDestructive, "remove-taint": sdkaction.EffectDestructive},
		"k8s:/pods":             {"debug-create": sdkaction.EffectDestructive, "exec": sdkaction.EffectDestructive, "kubernetes.pod-eviction.v1": sdkaction.EffectDestructive},
		"k8s:/secrets":          {secretValueAction: sdkaction.EffectRead, secretCopyAction: sdkaction.EffectRead},
		"k8s:/serviceaccounts":  {"kubernetes.service-account-token.v1": sdkaction.EffectWrite},
		"k8s:apps/daemonsets":   {"restart": sdkaction.EffectWrite, "rollout-restart": sdkaction.EffectWrite},
		"k8s:apps/deployments":  {"restart": sdkaction.EffectWrite, "rollout-restart": sdkaction.EffectWrite},
		"k8s:apps/statefulsets": {"restart": sdkaction.EffectWrite, "rollout-restart": sdkaction.EffectWrite},
		"k8s:certificates.k8s.io/certificatesigningrequests": {"kubernetes.certificate-request-approve.v1": sdkaction.EffectWrite, "kubernetes.certificate-request-deny.v1": sdkaction.EffectWrite},
		"k8s:cert-manager.io/certificates":                   {"kubernetes.cert-manager.v1": sdkaction.EffectWrite},
		"k8s:pkg.crossplane.io/providerrevisions":            {"kubernetes.crossplane-apply.v1": sdkaction.EffectDestructive},
	} {
		for id, effect := range actions {
			descriptor := discoveredAction(t, byType[typ], id)
			require.Equal(t, effect, descriptor.Effect, "%s %s", typ, id)
			require.NotNil(t, descriptor.Confirmation, "%s %s", typ, id)
			require.Contains(t, descriptor.Confirmation.Title, "{name}")
			require.NotEmpty(t, strings.TrimSpace(descriptor.Confirmation.Message))
			require.NotEmpty(t, strings.TrimSpace(descriptor.Confirmation.Label))
		}
	}

	for _, typ := range []string{"k8s:apps/deployments", "k8s:apps/statefulsets", "k8s:apps/daemonsets"} {
		tracked := discoveredAction(t, byType[typ], "restart")
		require.True(t, tracked.Streaming)
		require.True(t, tracked.Bulk)
		require.NotNil(t, tracked.Presentation)
		require.True(t, tracked.Presentation.Primary)
		require.Equal(t, "Rollout Restart", tracked.Label)

		immediate := discoveredAction(t, byType[typ], "rollout-restart")
		require.False(t, immediate.Streaming)
		require.False(t, immediate.Bulk)
		require.Equal(t, "Restart", immediate.Label)
		require.False(t, immediate.PersonEligible(), "a person has one restart: the one that is followed")
		require.True(t, immediate.AgentEligible(), "the finite variant still serves MCP")

		if typ == "k8s:apps/deployments" {
			require.NotNil(t, tracked.Presentation.Palette)
			require.True(t, *tracked.Presentation.Palette)
			require.Equal(t, "Mod+Alt+R", tracked.Keybinding)
		}
	}

	deploymentActions := byType["k8s:apps/deployments"]
	scaleRead := discoveredAction(t, deploymentActions, scaleReplicasAction)
	require.Equal(t, sdkaction.EffectRead, scaleRead.Effect)
	require.Equal(t, sdkaction.ScopeInstance, scaleRead.Scope)
	require.Nil(t, scaleRead.Confirmation)
	require.NotNil(t, scaleRead.ParamsSchema)
	require.NotNil(t, scaleRead.ParamsSchema.AdditionalProperties)
	require.False(t, *scaleRead.ParamsSchema.AdditionalProperties)
	require.True(t, scaleRead.AgentEligible(), "a schema-backed scale read remains available to MCP")
	require.False(t, discoveredAction(t, deploymentActions, "scale").Hidden)
	require.True(t, discoveredAction(t, deploymentActions, workloadRBACAction).AgentEligible())
	scaleUpdate := discoveredAction(t, deploymentActions, "kubernetes.scale-update.v1")
	require.Equal(t, sdkaction.EffectWrite, scaleUpdate.Effect)
	require.Equal(t, sdkaction.ScopeInstance, scaleUpdate.Scope)

	crossplaneActions := byType["k8s:pkg.crossplane.io/providerrevisions"]
	activationReview := discoveredAction(t, crossplaneActions, "kubernetes.crossplane-revision-activation.v1")
	require.Equal(t, sdkaction.EffectRead, activationReview.Effect)
	require.Equal(t, sdkaction.ScopeInstance, activationReview.Scope)
	require.Nil(t, activationReview.Confirmation)
	require.Equal(t, sdkaction.ScopeInstance, discoveredAction(t, crossplaneActions, "kubernetes.crossplane-apply.v1").Scope)

	for _, descriptor := range []sdkaction.Descriptor{
		discoveredAction(t, deploymentActions, "kubernetes.scale.v1"),
		scaleUpdate,
		discoveredAction(t, byType["k8s:/pods"], "kubernetes.pod-eviction.v1"),
		discoveredAction(t, byType["k8s:/serviceaccounts"], "kubernetes.service-account-token.v1"),
		discoveredAction(t, byType["k8s:certificates.k8s.io/certificatesigningrequests"], "kubernetes.certificate-request-approve.v1"),
		discoveredAction(t, byType["k8s:cert-manager.io/certificates"], "kubernetes.cert-manager.v1"),
		discoveredAction(t, byType["k8s:metrics.k8s.io/pods"], "kubernetes.metrics.v1"),
		discoveredAction(t, deploymentActions, "kubernetes.references.v1"),
		activationReview,
		discoveredAction(t, crossplaneActions, "kubernetes.crossplane-apply.v1"),
	} {
		require.True(t, descriptor.Hidden, "%s is only for direct callers", descriptor.ID)
		require.False(t, descriptor.AgentEligible(), descriptor.ID)
	}

	for _, descriptor := range []sdkaction.Descriptor{
		discoveredAction(t, byType["k8s:/secrets"], secretValueAction),
		discoveredAction(t, byType["k8s:/secrets"], secretCopyAction),
		discoveredAction(t, byType["k8s:/serviceaccounts"], "kubernetes.service-account-token.v1"),
		discoveredAction(t, byType["k8s:authentication.k8s.io/tokenreviews"], "kubernetes.review.v1"),
	} {
		require.NotNil(t, descriptor.Presentation, descriptor.ID)
		require.NotNil(t, descriptor.Presentation.Agent, descriptor.ID)
		require.False(t, *descriptor.Presentation.Agent, descriptor.ID)
		require.False(t, descriptor.AgentEligible(), descriptor.ID)
	}

	typeMetrics := discoveredAction(t, byType["k8s:metrics.k8s.io/pods"], "kubernetes.metrics.v1")
	require.Equal(t, sdkaction.EffectRead, typeMetrics.Effect)
	require.Equal(t, sdkaction.ScopeType, typeMetrics.Scope)
}

func discoveredAction(t *testing.T, actions []sdkaction.Descriptor, id string) sdkaction.Descriptor {
	t.Helper()
	index := slices.IndexFunc(actions, func(action sdkaction.Descriptor) bool { return action.ID == id })
	require.NotEqual(t, -1, index, "action %s is not discoverable", id)
	return actions[index]
}

func discoveredStreamRequest(t *testing.T, ctx context.Context, client *resourceplugin.Client, route resourcev2.AccessRoute, ref resourcev2.ResourceReference, id string) resourcev2.ActionRequest {
	t.Helper()
	actions, err := client.GetActions(ctx, route, ref.Address.Type)
	require.NoError(t, err)
	descriptor := discoveredAction(t, actions, id)
	return resourcev2.ActionRequest{
		Route: route, Reference: ref, Action: id, ExpectedDescriptor: &descriptor,
		Input: resourcev2.Value{Kind: "map", Map: map[string]resourcev2.Value{}},
	}
}

func TestNativeConnectionQueriesThroughGRPC(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	var discoveryReads atomic.Int32
	client, route, catalog := startActionTransport(t, ctx, func(w http.ResponseWriter, r *http.Request) bool {
		var body string
		switch r.URL.Path {
		case "/version":
			assert.Empty(t, r.URL.RawQuery)
			body = `{"major":"1","minor":"35+","gitVersion":"v1.35.0-vendor","buildDate":"discarded"}`
		case "/apis":
			// Startup discovery uses a different Accept header.
			if r.Header.Get("Accept") != "application/json;g=apidiscovery.k8s.io;v=v2beta1;as=APIGroupDiscoveryList" {
				return false
			}
			discoveryReads.Add(1)
			body = `{"apiVersion":"apidiscovery.k8s.io/v2beta1","kind":"APIGroupDiscoveryList","items":[]}`
		case "/apis/custom.metrics.k8s.io/v1beta2":
			body = `{"apiVersion":"v1","kind":"APIResourceList","groupVersion":"custom.metrics.k8s.io/v1beta2","resources":[{"name":"pods/requests","namespaced":true,"kind":"MetricValueList","verbs":["get"]}]}`
		case "/apis/custom.metrics.k8s.io/v1beta2/namespaces/checkout/pods/*/requests":
			assert.Equal(t, "app=web", r.URL.Query().Get("labelSelector"))
			assert.Equal(t, "method=GET", r.URL.Query().Get("metricLabelSelector"))
			body = `{"apiVersion":"custom.metrics.k8s.io/v1beta2","kind":"MetricValueList","items":[{"windowSeconds":9007199254740993,"value":"1"}]}`
		case "/apis/metrics.k8s.io/v1beta1/namespaces/checkout/pods":
			assert.Equal(t, "app=web", r.URL.Query().Get("labelSelector"))
			body = `{"apiVersion":"metrics.k8s.io/v1beta1","kind":"PodMetricsList","items":[]}`
		case "/apis/apps/v1/namespaces/tigera-operator/deployments/tigera-operator":
			body = `{"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"tigera-operator","namespace":"tigera-operator","uid":"tigera","resourceVersion":"10"}}`
		case "/apis/operator.tigera.io/v1/installations/default":
			body = `{"apiVersion":"operator.tigera.io/v1","kind":"Installation","metadata":{"name":"default","uid":"installation","resourceVersion":"11"},"spec":{"variant":"Calico","imagePullSecrets":[{"name":"private"}]},"status":{"conditions":[{"type":"Ready","status":"True","message":"private"}]}}`
		default:
			return false
		}
		assert.Equal(t, http.MethodGet, r.Method)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, body)
		return true
	})

	features, err := client.Features(ctx)
	require.NoError(t, err)
	require.True(t, features.Has(resourcev2.FeaturePreparedActions))
	pinned := resourcev2.WithCatalogRevision(ctx, catalog.Revision)
	actions, err := client.GetActions(pinned, route, "")
	require.NoError(t, err)
	request := func(id string, input map[string]any) resourcev2.ActionRequest {
		descriptor := discoveredAction(t, actions, id)
		return resourcev2.ActionRequest{Route: route, Action: id, ExpectedDescriptor: &descriptor, Input: editorTestValue(t, input)}
	}
	call := func(request resourcev2.ActionRequest) resourcev2.Value {
		t.Helper()
		value, err := client.ActionPrepared(pinned, request, resourcev2.ResourceType{})
		require.NoError(t, err, request.Action)
		return value
	}

	version := call(request("kubernetes.server-info.v1", nil))
	require.Equal(t, editorTestValue(t, map[string]any{"major": "1", "minor": "35+", "gitVersion": "v1.35.0-vendor"}), version)
	discoveryRequest := request("kubernetes.discovery.v1", map[string]any{"endpoint": "/apis", "version": "v2beta1"})
	discovery := call(discoveryRequest)
	require.Equal(t, "APIGroupDiscoveryList", discovery.Map["kind"].String)
	require.Equal(t, "apidiscovery.k8s.io/v2beta1", discovery.Map["apiVersion"].String)

	const metricsID = "kubernetes.metrics.v1"
	metrics := call(request(metricsID, map[string]any{
		"group": "custom.metrics.k8s.io", "version": "v1beta2", "operation": "query",
		"resource": "pods", "metric": "requests", "name": "*", "namespace": "checkout",
		"labelSelector": "app=web", "metricLabelSelector": "method=GET",
	}))
	require.Len(t, metrics.Map["items"].List, 1)
	require.Equal(t, "9007199254740993", metrics.Map["items"].List[0].Map["windowSeconds"].Int)

	const metricsType = "k8s:metrics.k8s.io/pods"
	typeActions, err := client.GetActions(pinned, route, metricsType)
	require.NoError(t, err)
	typeMetrics := discoveredAction(t, typeActions, metricsID)
	typedResult, err := client.Action(pinned, resourcev2.ActionRequest{
		Route: route, Action: metricsID, ExpectedDescriptor: &typeMetrics,
		TypeTarget: &resourcev2.TypeActionTarget{
			Provider: catalog.Provider, Authority: "fixture-authority", Type: metricsType,
			Scope: nativeServedScope(true, nativeTestOneOf("checkout")),
		},
		Input: editorTestValue(t, map[string]any{"selector": "app=web"}),
	})
	require.NoError(t, err)
	require.Equal(t, "PodMetricsList", typedResult.Map["kind"].String)

	tigera := call(request("kubernetes.tigera-evidence.v1", nil))
	require.Equal(t, "ready", tigera.Map["controller"].Map["status"].String)
	installation := tigera.Map["installation"].Map
	require.Equal(t, "installation", installation["uid"].String)
	require.Equal(t, editorTestValue(t, map[string]any{"variant": "Calico"}), installation["spec"])
	conditions := installation["observed"].Map["conditions"].List
	require.Len(t, conditions, 1)
	require.Equal(t, editorTestValue(t, map[string]any{"type": "Ready", "status": "True"}), conditions[0])

	_, err = client.ActionPrepared(pinned, request("kubernetes.discovery.v1", map[string]any{"endpoint": "/api/v1/secrets", "version": "v2beta1"}), resourcev2.ResourceType{})
	require.Equal(t, "INVALID_REQUEST", resourcev2.ErrorCode(err))

	t.Run("revision and descriptor fences", func(t *testing.T) {
		for _, observation := range []context.Context{ctx, resourcev2.WithCatalogRevision(ctx, "stale")} {
			_, err := client.ActionPrepared(observation, discoveryRequest, resourcev2.ResourceType{})
			require.Equal(t, "RESET_REQUIRED", resourcev2.ErrorCode(err))
		}
		stale := *discoveryRequest.ExpectedDescriptor
		stale.Label = "Old query label"
		mismatch := discoveryRequest
		mismatch.ExpectedDescriptor = &stale
		_, err := client.ActionPrepared(pinned, mismatch, resourcev2.ResourceType{})
		require.Equal(t, "RESET_REQUIRED", resourcev2.ErrorCode(err))
	})
	t.Run("retired connection", func(t *testing.T) {
		_, err := client.StopConnection(ctx, route.Connection)
		require.NoError(t, err)
		_, err = client.ActionPrepared(pinned, discoveryRequest, resourcev2.ResourceType{})
		require.Equal(t, "INVALID_REQUEST", resourcev2.ErrorCode(err))
	})
	require.Equal(t, int32(1), discoveryReads.Load(), "rejected invocations must not reach Kubernetes")
}

func TestReadScaleThroughGRPCSeparatesMenuAndEditorResults(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	var scaleReads atomic.Int32
	var scaleUID atomic.Pointer[k8stypes.UID]
	scaleUID.Store(new(k8stypes.UID("web-uid")))
	client, route, catalog := startActionTransport(t, ctx, func(w http.ResponseWriter, r *http.Request) bool {
		switch r.URL.Path {
		case "/apis/apps/v1/namespaces/checkout/deployments/web":
			assert.Equal(t, http.MethodGet, r.Method)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"web","namespace":"checkout","uid":"web-uid","resourceVersion":"3"}}`)
		case "/apis/apps/v1/namespaces/checkout/deployments/web/scale":
			assert.Equal(t, http.MethodGet, r.Method)
			w.Header().Set("Content-Type", "application/json")
			scaleReads.Add(1)
			assert.NoError(t, json.NewEncoder(w).Encode(&autoscalingv1.Scale{
				TypeMeta: metav1.TypeMeta{APIVersion: "autoscaling/v1", Kind: "Scale"},
				ObjectMeta: metav1.ObjectMeta{
					Name: "web", Namespace: "checkout", UID: *scaleUID.Load(), ResourceVersion: "3",
					Annotations: map[string]string{"example.com/private": "metadata-value"},
				},
				Spec:   autoscalingv1.ScaleSpec{Replicas: 0}, // The wire omits this zero.
				Status: autoscalingv1.ScaleStatus{Replicas: 2, Selector: "app=web"},
			}))
		default:
			return false
		}
		return true
	})
	ctx = resourcev2.WithCatalogRevisionForRoute(ctx, catalog.Provider, route, catalog.Revision)
	const typ = "k8s:apps/deployments"
	actions, err := client.GetActions(ctx, route, typ)
	require.NoError(t, err)
	request := func(descriptor sdkaction.Descriptor) resourcev2.ActionRequest {
		return resourcev2.ActionRequest{
			Route: route, Action: descriptor.ID, ExpectedDescriptor: &descriptor,
			Input: resourcev2.Value{Kind: "map"},
			Reference: resourcev2.ResourceReference{
				Address: resourcev2.ResourceAddress{
					Provider: catalog.Provider, Authority: "fixture-authority", Type: typ, ID: "web",
					Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "checkout"}},
				},
				Incarnation: new("web-uid"),
			},
		}
	}

	menu := discoveredAction(t, actions, scaleReplicasAction)
	require.Equal(t, "Read scale", menu.Label)
	require.False(t, menu.Hidden)
	require.NotNil(t, menu.OutputSchema)
	require.ElementsMatch(t, []string{"currentReplicas", "desiredReplicas"}, menu.OutputSchema.Required)
	summary, err := client.Action(ctx, request(menu))
	require.NoError(t, err)
	require.Equal(t, editorTestValue(t, map[string]any{"currentReplicas": int64(2), "desiredReplicas": int64(0)}), summary)
	require.NoError(t, resourcev2.ValidateSchemaValue(*menu.OutputSchema, summary))
	require.Error(t, resourcev2.ValidateSchemaValue(*menu.OutputSchema, editorTestValue(t, map[string]any{
		"currentReplicas": int64(2), "desiredReplicas": int64(0), "selector": "app=web",
	})), "the schema must reject extra fields")

	for _, tc := range []struct {
		name string
		uid  k8stypes.UID
	}{
		{"replacement after parent GET", "replacement-uid"},
		{"missing Scale UID", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// The parent GET still reports the requested UID.
			scaleUID.Store(new(tc.uid))
			summary, err := client.Action(ctx, request(menu))
			require.Equal(t, "CONFLICT", resourcev2.ErrorCode(err))
			require.Zero(t, summary, "unidentified Scale counts must not reach the menu")
		})
	}

	// The hidden editor protocol still returns the full Scale without requiring its UID.
	scaleUID.Store(new(k8stypes.UID("")))
	editor := discoveredAction(t, actions, "kubernetes.scale.v1")
	require.True(t, editor.Hidden)
	require.False(t, editor.AgentEligible())
	raw, err := client.Action(ctx, request(editor))
	require.NoError(t, err)
	require.Equal(t, "Scale", raw.Map["kind"].String)
	require.Equal(t, "3", raw.Map["metadata"].Map["resourceVersion"].String, "the editor needs the observed revision for its update")
	require.Equal(t, "app=web", raw.Map["status"].Map["selector"].String)
	require.Equal(t, int32(4), scaleReads.Load())
}

func TestCallerOnlyEditorActionsThroughGRPC(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	var scaleWrites, evictions atomic.Int32
	client, route, catalog := startActionTransport(t, ctx, func(w http.ResponseWriter, r *http.Request) bool {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/apis/apps/v1/namespaces/checkout/deployments/web":
			assert.Equal(t, http.MethodGet, r.Method)
			_, _ = io.WriteString(w, `{"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"web","namespace":"checkout","uid":"web-uid","resourceVersion":"3"}}`)
		case "/apis/apps/v1/namespaces/checkout/deployments/web/scale":
			assert.Equal(t, http.MethodPut, r.Method)
			var scale autoscalingv1.Scale
			assert.NoError(t, json.NewDecoder(r.Body).Decode(&scale))
			assert.Equal(t, "web", scale.Name)
			assert.Equal(t, "checkout", scale.Namespace)
			assert.Equal(t, "3", scale.ResourceVersion)
			assert.Equal(t, int32(4), scale.Spec.Replicas)
			scaleWrites.Add(1)
			_, _ = io.WriteString(w, `{"apiVersion":"autoscaling/v1","kind":"Scale","metadata":{"name":"web","namespace":"checkout","resourceVersion":"4"},"spec":{"replicas":4}}`)
		case "/api/v1/namespaces/checkout/pods/web-1":
			assert.Equal(t, http.MethodGet, r.Method)
			_, _ = io.WriteString(w, `{"apiVersion":"v1","kind":"Pod","metadata":{"name":"web-1","namespace":"checkout","uid":"pod-uid","resourceVersion":"9"}}`)
		case "/api/v1/namespaces/checkout/pods/web-1/eviction":
			assert.Equal(t, http.MethodPost, r.Method)
			var body policyv1.Eviction
			assert.NoError(t, json.NewDecoder(r.Body).Decode(&body))
			assert.Equal(t, "web-1", body.Name)
			assert.Equal(t, "checkout", body.Namespace)
			if assert.NotNil(t, body.DeleteOptions) && assert.NotNil(t, body.DeleteOptions.Preconditions) {
				if uid := body.DeleteOptions.Preconditions.UID; assert.NotNil(t, uid) {
					assert.Equal(t, "pod-uid", string(*uid))
				}
				assert.Equal(t, new("9"), body.DeleteOptions.Preconditions.ResourceVersion)
			}
			evictions.Add(1)
			_, _ = io.WriteString(w, `{"apiVersion":"v1","kind":"Status","status":"Success","code":201}`)
		default:
			return false
		}
		return true
	})
	ctx = resourcev2.WithCatalogRevisionForRoute(ctx, catalog.Provider, route, catalog.Revision)

	for _, editor := range []struct {
		name, uid, typ, action string
		body                   map[string]any
	}{
		{
			name: "web", uid: "web-uid", typ: "k8s:apps/deployments", action: editorScaleUpdate,
			body: map[string]any{"apiVersion": "autoscaling/v1", "kind": "Scale", "metadata": map[string]any{"name": "web", "resourceVersion": "3"}, "spec": map[string]any{"replicas": int64(4)}},
		},
		{
			name: "web-1", uid: "pod-uid", typ: "k8s:/pods", action: "kubernetes.pod-eviction.v1",
			body: map[string]any{"apiVersion": "policy/v1", "kind": "Eviction", "metadata": map[string]any{"name": "web-1"}},
		},
	} {
		actions, err := client.GetActions(ctx, route, editor.typ)
		require.NoError(t, err)
		descriptor := discoveredAction(t, actions, editor.action)
		require.True(t, descriptor.Hidden, "hidden actions remain available by exact catalog lookup")
		result, err := client.Action(ctx, resourcev2.ActionRequest{
			Route: route, Action: descriptor.ID, ExpectedDescriptor: &descriptor, Input: editorTestValue(t, editor.body),
			Reference: resourcev2.ResourceReference{
				Address: resourcev2.ResourceAddress{
					Provider: catalog.Provider, Authority: "fixture-authority", Type: editor.typ, ID: editor.name,
					Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "checkout"}},
				},
				Incarnation: &editor.uid,
			},
		})
		require.NoError(t, err)
		if editor.action == editorScaleUpdate {
			require.Equal(t, "4", result.Map["spec"].Map["replicas"].Int)
		} else {
			require.True(t, result.Map["accepted"].Bool)
		}
	}
	require.Equal(t, int32(1), scaleWrites.Load())
	require.Equal(t, int32(1), evictions.Load())
}

// A stop ends the wait for a budget at once, and the last event still says how far the drain came.
func TestNativeDrainStopThroughGRPC(t *testing.T) {
	t.Run("while a budget holds the Pod", func(t *testing.T) {
		stopsDrain(t, true, "Stopped. 0 of 1 Pod was evicted. Left: shop/db-0. Node worker stays cordoned.")
	})
	t.Run("while an eviction has no answer", func(t *testing.T) { // Nobody knows whether it was taken.
		stopsDrain(t, false, "Stopped. Eviction of 1 Pod got no answer. 0 of 1 Pod was evicted. Left: shop/db-0. Node worker stays cordoned.")
	})
}

func stopsDrain(t *testing.T, answers bool, says string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	asked := make(chan struct{}, 1)
	client, route, catalog := startActionTransport(t, ctx, func(w http.ResponseWriter, r *http.Request) bool {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/nodes/worker":
			_, _ = io.WriteString(w, `{"apiVersion":"v1","kind":"Node","metadata":{"name":"worker","uid":"worker-uid"},"spec":{"unschedulable":true}}`)
		case "/api/v1/pods":
			_, _ = io.WriteString(w, `{"apiVersion":"v1","kind":"PodList","items":[{"metadata":{"name":"db-0","namespace":"shop","uid":"db-uid","ownerReferences":[{"apiVersion":"apps/v1","kind":"StatefulSet","name":"db","uid":"set-uid","controller":true}]},"spec":{"nodeName":"worker"},"status":{"phase":"Running"}}]}`)
		case "/api/v1/namespaces/shop/pods/db-0/eviction":
			if !answers {
				_, _ = io.Copy(io.Discard, r.Body)
				asked <- struct{}{}
				<-r.Context().Done()
				return true
			}
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = io.WriteString(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"TooManyRequests","code":429,"details":{"causes":[{"reason":"DisruptionBudget","message":"The disruption budget db needs 1 healthy pods and has 1 currently"}]}}`)
			asked <- struct{}{}
		default:
			return false
		}
		return true
	})
	client.Announce(resourcev2.FeatureActivityRun)
	ctx = resourcev2.WithCatalogRevisionForRoute(ctx, catalog.Provider, route, catalog.Revision)
	uid := "worker-uid"
	request := discoveredStreamRequest(t, ctx, client, route, resourcev2.ResourceReference{
		Address:     resourcev2.ResourceAddress{Provider: catalog.Provider, Authority: "fixture-authority", Type: "k8s:/nodes", ID: "worker"},
		Incarnation: &uid,
	}, "drain")
	request.OperationID = "drain"
	events := make(chan sdkaction.Event[resourcev2.Value, resourcev2.ResourceOperationError, resourcev2.ActivityPresentation], 100)
	done := make(chan error, 1)
	go func() { done <- client.StreamAction(ctx, request, events); close(events) }()
	<-asked
	for answers { // Until the answer is here, nobody knows what became of the eviction.
		if event := <-events; event.Activity != nil && event.Activity.Message == "db-0 waits for budget db" {
			break
		}
	}
	found, err := client.CancelAction(ctx, "drain")
	require.NoError(t, err)
	require.True(t, found)
	require.NoError(t, <-done, "the last event has the outcome")
	var last sdkaction.Event[resourcev2.Value, resourcev2.ResourceOperationError, resourcev2.ActivityPresentation]
	for event := range events {
		last = event
	}
	require.Equal(t, sdkaction.EventCancelled, last.Type)
	require.Equal(t, says, last.Activity.Message)
	require.Equal(t, "Stopped", last.Activity.Run.Phases[1].Reason)
}

func TestNativeDrainAdmissionThroughGRPC(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	var patches atomic.Int32
	client, route, catalog := startActionTransport(t, ctx, func(w http.ResponseWriter, r *http.Request) bool {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/nodes/worker":
			if r.Method == http.MethodPatch {
				var patch corev1.Node
				assert.NoError(t, json.NewDecoder(r.Body).Decode(&patch))
				assert.Equal(t, "worker-uid", string(patch.UID))
				assert.True(t, patch.Spec.Unschedulable)
				patches.Add(1)
			}
			_, _ = io.WriteString(w, `{"apiVersion":"v1","kind":"Node","metadata":{"name":"worker","uid":"worker-uid","resourceVersion":"1"},"spec":{"unschedulable":`+strconv.FormatBool(patches.Load() != 0)+`}}`)
		case "/api/v1/pods":
			_, _ = io.WriteString(w, `{"apiVersion":"v1","kind":"PodList","items":[]}`)
		default:
			return false
		}
		return true
	})
	ctx = resourcev2.WithCatalogRevisionForRoute(ctx, catalog.Provider, route, catalog.Revision)
	uid := "worker-uid"
	request := discoveredStreamRequest(t, ctx, client, route, resourcev2.ResourceReference{
		Address:     resourcev2.ResourceAddress{Provider: catalog.Provider, Authority: "fixture-authority", Type: "k8s:/nodes", ID: "worker"},
		Incarnation: &uid,
	}, "drain")
	require.Equal(t, sdkaction.CancellationStop, request.ExpectedDescriptor.Cancellation)
	events := make(chan sdkaction.Event[resourcev2.Value, resourcev2.ResourceOperationError, resourcev2.ActivityPresentation], 8)
	replaced := request
	staleUID := "replaced-uid"
	replaced.Reference.Incarnation = &staleUID
	require.Equal(t, "RESET_REQUIRED", resourcev2.ErrorCode(client.StreamAction(ctx, replaced, events)))
	require.Empty(t, events)
	require.Zero(t, patches.Load(), "a stale incarnation must not be cordoned")

	require.NoError(t, client.StreamAction(ctx, request, events))
	require.GreaterOrEqual(t, len(events), 3)
	require.Equal(t, sdkaction.EventReady, (<-events).Type)
	progress := <-events
	require.Equal(t, sdkaction.EventProgress, progress.Type)
	require.NotNil(t, progress.Data)
	require.Equal(t, "cordoning", progress.Data.Map["stage"].String)
	close(events)
	var terminal sdkaction.Event[resourcev2.Value, resourcev2.ResourceOperationError, resourcev2.ActivityPresentation]
	for event := range events {
		terminal = event
	}
	require.Equal(t, sdkaction.EventComplete, terminal.Type)
	require.Equal(t, int32(1), patches.Load())
}

func TestNativeDeploymentRestartCompletesThroughGRPC(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	deploymentJSON := func(restartedAt string, generation, observed int, revision string) string {
		return fmt.Sprintf(`{"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"web","namespace":"checkout","uid":"web-uid","resourceVersion":%q,"generation":%d},"spec":{"replicas":1,"template":{"metadata":{"annotations":{"kubectl.kubernetes.io/restartedAt":%q}}}},"status":{"observedGeneration":%d,"replicas":1,"updatedReplicas":1,"availableReplicas":1}}`, revision, generation, restartedAt, observed)
	}
	var restartedAt atomic.Pointer[string]
	var patches atomic.Int32
	client, route, catalog := startActionTransport(t, ctx, func(w http.ResponseWriter, r *http.Request) bool {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/apis/apps/v1/namespaces/checkout/deployments/web":
			if r.Method == http.MethodPatch {
				var patch appsv1.Deployment
				assert.NoError(t, json.NewDecoder(r.Body).Decode(&patch))
				assert.Equal(t, "web-uid", string(patch.UID))
				timestamp := patch.Spec.Template.Annotations["kubectl.kubernetes.io/restartedAt"]
				_, err := time.Parse(time.RFC3339Nano, timestamp)
				assert.NoError(t, err)
				restartedAt.Store(&timestamp)
				patches.Add(1)
				_, _ = io.WriteString(w, deploymentJSON(timestamp, 2, 1, "2"))
			} else if timestamp := restartedAt.Load(); timestamp != nil {
				_, _ = io.WriteString(w, deploymentJSON(*timestamp, 2, 2, "3"))
			} else {
				_, _ = io.WriteString(w, deploymentJSON("", 1, 1, "1"))
			}
		case "/apis/apps/v1/namespaces/checkout/deployments":
			assert.Equal(t, "true", r.URL.Query().Get("watch"))
			assert.Equal(t, "metadata.name=web", r.URL.Query().Get("fieldSelector"))
			assert.Equal(t, "2", r.URL.Query().Get("resourceVersion"))
			if timestamp := restartedAt.Load(); timestamp != nil {
				_, _ = fmt.Fprintf(w, "{\"type\":\"MODIFIED\",\"object\":%s}\n", deploymentJSON(*timestamp, 2, 2, "3"))
				w.(http.Flusher).Flush()
				<-r.Context().Done()
			}
		case "/apis/apps/v1/namespaces/checkout/replicasets":
			_, _ = io.WriteString(w, `{"apiVersion":"apps/v1","kind":"ReplicaSetList","items":[{"metadata":{"name":"web-new","uid":"rs-uid","ownerReferences":[{"kind":"Deployment","name":"web","uid":"web-uid","controller":true}]}}]}`)
		case "/api/v1/namespaces/checkout/pods":
			if timestamp := restartedAt.Load(); timestamp != nil {
				_, _ = fmt.Fprintf(w, `{"apiVersion":"v1","kind":"PodList","items":[{"metadata":{"name":"web-new-pod","annotations":{"kubectl.kubernetes.io/restartedAt":%q},"ownerReferences":[{"kind":"ReplicaSet","name":"web-new","uid":"rs-uid","controller":true}]},"status":{"conditions":[{"type":"Ready","status":"True"}]}}]}`, *timestamp)
			}
		default:
			return false
		}
		return true
	})

	ctx = resourcev2.WithCatalogRevisionForRoute(ctx, catalog.Provider, route, catalog.Revision)
	request := discoveredStreamRequest(t, ctx, client, route, resourcev2.ResourceReference{
		Address: resourcev2.ResourceAddress{
			Provider: catalog.Provider, Authority: "fixture-authority", Type: "k8s:apps/deployments", ID: "web",
			Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "checkout"}},
		},
		Incarnation: new("web-uid"),
	}, "restart")
	request.OperationID = "fixture-restart-complete"
	events := make(chan sdkaction.Event[resourcev2.Value, resourcev2.ResourceOperationError, resourcev2.ActivityPresentation], 8)
	require.NoError(t, client.StreamAction(ctx, request, events))
	close(events)
	var terminal sdkaction.Event[resourcev2.Value, resourcev2.ResourceOperationError, resourcev2.ActivityPresentation]
	for event := range events {
		terminal = event
	}
	require.Equal(t, int32(1), patches.Load())
	require.Equal(t, sdkaction.EventComplete, terminal.Type)
	require.NotNil(t, terminal.Data)
	require.Equal(t, "Deployment web successfully restarted", terminal.Data.Map["message"].String)
}

func TestNativeRestartAdmissionAndCancellationThroughGRPC(t *testing.T) {
	testNativeRestartTerminationThroughGRPC(t, false)
}

func TestNativeRestartOfAnObjectThatMayNotBeReadReportsUnknownThroughGRPC(t *testing.T) {
	testNativeRestartTerminationThroughGRPC(t, true)
}

func testNativeRestartTerminationThroughGRPC(t *testing.T, closeWatch bool) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	var patches atomic.Int32
	releaseWatch := make(chan struct{})
	watchDone := make(chan struct{})
	client, route, catalog := startActionTransport(t, ctx, func(w http.ResponseWriter, r *http.Request) bool {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/apis/apps/v1/namespaces/default/deployments/web":
			if r.Method == http.MethodPatch {
				var patch appsv1.Deployment
				assert.NoError(t, json.NewDecoder(r.Body).Decode(&patch))
				assert.Equal(t, "web-uid", string(patch.UID))
				assert.NotEmpty(t, patch.Spec.Template.Annotations["kubectl.kubernetes.io/restartedAt"])
				patches.Add(1)
			}
			if r.Method == http.MethodGet {
				select {
				case <-releaseWatch:
					w.WriteHeader(http.StatusForbidden)
					_, _ = io.WriteString(w, `{"apiVersion":"v1","kind":"Status","status":"Failure","reason":"Forbidden","code":403}`)
					return true
				default:
				}
			}
			// Status has not caught up with the generation; polling cannot complete this rollout.
			_, _ = io.WriteString(w, `{"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"web","namespace":"default","uid":"web-uid","resourceVersion":"3","generation":3},"spec":{"replicas":1}}`)
		case "/apis/apps/v1/namespaces/default/deployments":
			assert.Equal(t, "true", r.URL.Query().Get("watch"))
			w.(http.Flusher).Flush()
			select {
			case <-r.Context().Done():
			case <-releaseWatch:
			}
			close(watchDone)
		default:
			return false
		}
		return true
	})
	ctx = resourcev2.WithCatalogRevisionForRoute(ctx, catalog.Provider, route, catalog.Revision)
	uid := "web-uid"
	request := discoveredStreamRequest(t, ctx, client, route, resourcev2.ResourceReference{
		Address: resourcev2.ResourceAddress{
			Provider: catalog.Provider, Authority: "fixture-authority", Type: "k8s:apps/deployments", ID: "web",
			Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "default"}},
		},
		Incarnation: &uid,
	}, "restart")
	wrongLane := request
	wrongLane.Action, wrongLane.ExpectedDescriptor = "rollout-restart", nil
	rejectedEvents := make(chan sdkaction.Event[resourcev2.Value, resourcev2.ResourceOperationError, resourcev2.ActivityPresentation], 8)
	require.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(client.StreamAction(ctx, wrongLane, rejectedEvents)))
	require.Empty(t, rejectedEvents)
	require.Zero(t, patches.Load(), "finite actions must not dispatch on the streaming lane")

	request.OperationID = "fixture-restart"
	events := make(chan sdkaction.Event[resourcev2.Value, resourcev2.ResourceOperationError, resourcev2.ActivityPresentation])
	done := make(chan error, 1)
	go func() { done <- client.StreamAction(ctx, request, events) }()
	select {
	case ready := <-events:
		require.Equal(t, sdkaction.EventReady, ready.Type)
	case err := <-done:
		t.Fatalf("restart ended before readiness: %v", err)
	case <-ctx.Done():
		t.Fatal("restart never became ready")
	}
	require.Equal(t, int32(1), patches.Load())
	if closeWatch {
		close(releaseWatch)
	} else {
		found, err := client.CancelAction(ctx, request.OperationID)
		require.NoError(t, err)
		require.True(t, found)
	}
	select {
	case terminal := <-events:
		if closeWatch {
			require.Equal(t, sdkaction.EventUnknown, terminal.Type)
			require.Equal(t, "PARTIAL_RESULT", resourcev2.ErrorCode(terminal.Error))
		} else {
			require.Equal(t, sdkaction.EventCancelled, terminal.Type)
			require.Nil(t, terminal.Error)
		}
	case err := <-done:
		t.Fatalf("restart ended without a terminal event: %v", err)
	case <-ctx.Done():
		t.Fatal("restart never reported a terminal event")
	}
	require.NoError(t, <-done)
	select {
	case <-watchDone:
	case <-ctx.Done():
		t.Fatal("native watch did not stop")
	}
	if !closeWatch {
		found, err := client.CancelAction(ctx, request.OperationID)
		require.NoError(t, err)
		require.False(t, found, "terminal operation must no longer be cancellable")
	}
}

// The cordon is the first write of a drain. Where it was refused, or not sent, nothing was changed, whatever the class of the error is.
func TestADrainThatChangedNothingHasAKnownEndThroughGRPC(t *testing.T) {
	for code, want := range map[int]struct{ class, says string }{
		http.StatusForbidden:          {"FORBIDDEN", "Could not cordon the node: Forbidden."},
		http.StatusTooManyRequests:    {"RESOURCE_LIMIT", "Could not cordon the node: TooManyRequests."},
		http.StatusServiceUnavailable: {"UNAVAILABLE", "Pods could not be read: ServiceUnavailable. Nothing was changed."},
	} {
		t.Run(strconv.Itoa(code), func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			client, route, catalog := startActionTransport(t, ctx, func(w http.ResponseWriter, r *http.Request) bool {
				w.Header().Set("Content-Type", "application/json")
				switch {
				case r.URL.Path == "/api/v1/nodes/worker" && r.Method == http.MethodPatch:
					w.Header().Set("Retry-After", "1")
					w.WriteHeader(code)
					_, _ = fmt.Fprintf(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":%q,"message":"no","code":%d}`, map[int]string{403: "Forbidden", 429: "TooManyRequests"}[code], code)
				case r.URL.Path == "/api/v1/nodes/worker":
					_, _ = io.WriteString(w, `{"apiVersion":"v1","kind":"Node","metadata":{"name":"worker","uid":"worker-uid","resourceVersion":"1"}}`)
				case r.URL.Path == "/api/v1/pods" && code == http.StatusServiceUnavailable:
					w.WriteHeader(code)
					_, _ = io.WriteString(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"ServiceUnavailable","message":"no","code":503}`)
				case r.URL.Path == "/api/v1/pods":
					_, _ = io.WriteString(w, `{"apiVersion":"v1","kind":"PodList","items":[]}`)
				default:
					return false
				}
				return true
			})
			client.Announce(resourcev2.FeatureActivityRun, resourcev2.FeatureStreamWriteProof)
			ctx = resourcev2.WithCatalogRevisionForRoute(ctx, catalog.Provider, route, catalog.Revision)
			uid := "worker-uid"
			request := discoveredStreamRequest(t, ctx, client, route, resourcev2.ResourceReference{
				Address:     resourcev2.ResourceAddress{Provider: catalog.Provider, Authority: "fixture-authority", Type: "k8s:/nodes", ID: "worker"},
				Incarnation: &uid,
			}, "drain")
			events := make(chan sdkaction.Event[resourcev2.Value, resourcev2.ResourceOperationError, resourcev2.ActivityPresentation], 20)
			err := client.StreamAction(ctx, request, events)
			close(events)
			var last sdkaction.Event[resourcev2.Value, resourcev2.ResourceOperationError, resourcev2.ActivityPresentation]
			says := ""
			for event := range events {
				last = event
				if event.Activity != nil {
					says = event.Activity.Message // a host shows the last one
				}
			}
			require.NoError(t, err, "the last event has the outcome")
			require.Equal(t, sdkaction.EventError, last.Type)
			require.Equal(t, want.class, last.Error.Code)
			require.True(t, resourcev2.IsWriteRefused(last.Error), "a rate limit alone says nothing of a write")
			require.Equal(t, want.says, says)
		})
	}
}

// A drain that refuses by itself, before it has changed anything, has the proof on its last event, whatever its class is.
func TestADrainThatRefusesByItselfCarriesTheProofThroughGRPC(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	client, route, catalog := startActionTransport(t, ctx, func(w http.ResponseWriter, r *http.Request) bool {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/nodes/worker":
			assert.Equal(t, http.MethodGet, r.Method, "nothing is written")
			_, _ = io.WriteString(w, `{"apiVersion":"v1","kind":"Node","metadata":{"name":"worker","uid":"worker-uid","resourceVersion":"1"}}`)
		case "/api/v1/pods":
			_, _ = io.WriteString(w, `{"apiVersion":"v1","kind":"PodList","items":[{"metadata":{"name":"debug","namespace":"shop","uid":"u"},"spec":{"nodeName":"worker"},"status":{"phase":"Running"}}]}`)
		default:
			return false
		}
		return true
	})
	client.Announce(resourcev2.FeatureActivityRun, resourcev2.FeatureStreamWriteProof)
	ctx = resourcev2.WithCatalogRevisionForRoute(ctx, catalog.Provider, route, catalog.Revision)
	uid := "worker-uid"
	request := discoveredStreamRequest(t, ctx, client, route, resourcev2.ResourceReference{
		Address:     resourcev2.ResourceAddress{Provider: catalog.Provider, Authority: "fixture-authority", Type: "k8s:/nodes", ID: "worker"},
		Incarnation: &uid,
	}, "drain")
	events := make(chan sdkaction.Event[resourcev2.Value, resourcev2.ResourceOperationError, resourcev2.ActivityPresentation], 20)
	require.NoError(t, client.StreamAction(ctx, request, events))
	close(events)
	var last sdkaction.Event[resourcev2.Value, resourcev2.ResourceOperationError, resourcev2.ActivityPresentation]
	for event := range events {
		last = event
	}
	require.Equal(t, sdkaction.EventError, last.Type)
	require.Contains(t, last.Error.Message, "debug has no owner")
	require.True(t, resourcev2.IsWriteRefused(last.Error))
}
