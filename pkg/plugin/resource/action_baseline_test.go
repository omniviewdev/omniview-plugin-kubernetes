package resource

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/helm"
	"github.com/omniview/kubernetes/pkg/plugin/helmcharts"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases"
	"github.com/omniview/kubernetes/pkg/plugin/helmsources"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/plugin/resource/resourcers"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"google.golang.org/protobuf/proto"
	rbacv1 "k8s.io/api/rbac/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

const actionBaselineConnection = "action-baseline"

// Freeze the discovery inputs, not a copy of the action declarations. The fake
// APIs expose every action template from the reviewed inventory, including
// verb- and subresource-gated editors. ConfigMap is offered only the read-only
// protocol action that describes its keys: its editors need the update verbs
// this discovery does not grant.
func actionBaselineDiscovery() nativeDiscovery {
	api := func(name, kind string, namespaced bool, verbs ...string) metav1.APIResource {
		return metav1.APIResource{Name: name, Kind: kind, Namespaced: namespaced, Verbs: verbs}
	}
	list := func(version string, apis ...metav1.APIResource) *metav1.APIResourceList {
		return &metav1.APIResourceList{GroupVersion: version, APIResources: apis}
	}
	return nativeDiscovery{lists: []*metav1.APIResourceList{
		list("v1",
			api("configmaps", "ConfigMap", true, "get"),
			api("nodes", "Node", false, "get", "list", "patch"),
			api("pods", "Pod", true, "get", "list", "watch"),
			api("pods/ephemeralcontainers", "Pod", true, "update"),
			api("pods/eviction", "Eviction", true, "create"),
			api("pods/exec", "PodExecOptions", true, "create"),
			api("secrets", "Secret", true, "get", "list"),
			api("serviceaccounts", "ServiceAccount", true, "get", "list"),
			api("serviceaccounts/token", "TokenRequest", true, "create"),
		),
		list("apps/v1",
			api("deployments", "Deployment", true, "get", "list", "watch", "patch"),
			api("deployments/scale", "Scale", true, "get", "update"),
			api("statefulsets", "StatefulSet", true, "get", "list", "watch", "patch"),
			api("statefulsets/scale", "Scale", true, "get", "update"),
			api("daemonsets", "DaemonSet", true, "get", "list", "watch", "patch"),
		),
		list("batch/v1", api("cronjobs", "CronJob", true, "get", "list", "patch")),
		list("rbac.authorization.k8s.io/v1",
			api("roles", "Role", true, "get", "list"),
			api("clusterroles", "ClusterRole", false, "get", "list"),
		),
		list("authentication.k8s.io/v1", api("tokenreviews", "TokenReview", false, "create")),
		list("certificates.k8s.io/v1",
			api("certificatesigningrequests", "CertificateSigningRequest", false, "get", "list"),
			api("certificatesigningrequests/approval", "CertificateSigningRequest", false, "update"),
		),
		list("cert-manager.io/v1",
			api("certificates", "Certificate", true, "get", "list"),
			api("certificates/status", "Certificate", true, "update"),
		),
		list("pkg.crossplane.io/v1", api("providerrevisions", "ProviderRevision", false, "get", "list", "patch")),
		list("metrics.k8s.io/v1beta1", api("pods", "PodMetrics", true, "get", "list")),
	}}
}

func newActionBaselineProvider(t testing.TB) *kubernetesProvider {
	t.Helper()
	t.Setenv("HELM_DRIVER", "secret")
	logger := zap.NewNop().Sugar()
	relationships := resourcers.RelationshipTable()
	provider := &kubernetesProvider{
		logger:        logger,
		helpers:       nativeSpecializedHelpers(logger),
		relationships: relationships,
		helmTypes:     helmResourceTypes(),
	}
	provider.helmAncillary = helm.NewHelmAncillary(logger)
	provider.helmCharts = helmcharts.New(chartRegistries, nil)
	return provider
}

func assembleActionBaselineCatalog(ctx context.Context, provider *kubernetesProvider, discovery nativeDiscovery, identity *nativeIdentity) (*nativeCatalogSnapshot, error) {
	bindings, err := buildNativeTypes(ctx, discovery)
	if err != nil {
		return nil, err
	}
	return provider.assembleNativeCatalog(ctx, actionBaselineConnection, bindings, identity, nativeTestAny())
}

func connectActionBaselineProvider(t testing.TB, provider *kubernetesProvider, client *clients.ClientSet, discovery nativeDiscovery, identity *nativeIdentity) resourcev2.AccessRoute {
	t.Helper()
	ctx := t.Context()
	snapshot, err := assembleActionBaselineCatalog(ctx, provider, discovery, identity)
	require.NoError(t, err)
	provider.catalogs = map[string]*nativeCatalogSnapshot{actionBaselineConnection: snapshot}
	connection := types.Connection{ID: actionBaselineConnection, Name: "Action baseline fixture"}
	connectNativeActionTestProvider(t, ctx, provider, connection, client)
	return resourcev2.AccessRoute{Connection: connection.ID}
}

// The serialized fixture contains public registry metadata only. No resource
// records, action inputs, credentials, local Helm state, or kubeconfig are read.
type actionBaselineCatalogFixture struct {
	Catalog           resourcev2.Catalog                `json:"catalog"`
	Actions           map[string][]sdkaction.Descriptor `json:"actions"`
	ConnectionActions []sdkaction.Descriptor            `json:"connectionActions"`
	PluginActions     []sdkaction.Descriptor            `json:"pluginActions"`
}

func readActionBaselineCatalog(ctx context.Context, provider *kubernetesProvider, route resourcev2.AccessRoute) (actionBaselineCatalogFixture, error) {
	// Use the native snapshot before the SDK intersects installed capabilities
	// and binds the revision to a random connection generation.
	catalog, err := provider.catalog(ctx, resourcev2.CatalogRequest{Route: route})
	if err != nil {
		return actionBaselineCatalogFixture{}, err
	}
	fixture := actionBaselineCatalogFixture{Catalog: catalog, Actions: make(map[string][]sdkaction.Descriptor, len(catalog.Types))}
	fixture.ConnectionActions, err = provider.GetActions(ctx, route, "")
	if err != nil {
		return actionBaselineCatalogFixture{}, fmt.Errorf("get connection actions: %w", err)
	}
	fixture.PluginActions, err = provider.GetActions(ctx, resourcev2.AccessRoute{}, "")
	if err != nil {
		return actionBaselineCatalogFixture{}, fmt.Errorf("get plugin actions: %w", err)
	}
	for _, typ := range catalog.Types {
		if !slices.ContainsFunc(typ.Capabilities, func(capability resourcev2.Capability) bool {
			return capability.Operation == resourcev2.OperationAction
		}) {
			continue
		}
		actions, err := provider.GetActions(ctx, route, typ.Type)
		if err != nil {
			return actionBaselineCatalogFixture{}, fmt.Errorf("get actions for %s: %w", typ.Type, err)
		}
		fixture.Actions[typ.Type] = actions
	}
	return fixture, nil
}

func TestActionBaselineKubernetesCatalogFixture(t *testing.T) {
	provider := newActionBaselineProvider(t)
	route := connectActionBaselineProvider(t, provider, &clients.ClientSet{}, actionBaselineDiscovery(), nil)
	fixture, err := readActionBaselineCatalog(t.Context(), provider, route)
	require.NoError(t, err)
	wantCounts := map[string]int{
		"k8s:/configmaps": 1, "k8s:/nodes": 10, "k8s:/pods": 10, "k8s:/secrets": 4, "k8s:/serviceaccounts": 3,
		"k8s:apps/daemonsets": 5, "k8s:apps/deployments": 12, "k8s:apps/statefulsets": 10, "k8s:batch/cronjobs": 5,
		"k8s:rbac.authorization.k8s.io/roles": 2, "k8s:rbac.authorization.k8s.io/clusterroles": 2,
		"k8s:authentication.k8s.io/tokenreviews": 1, "k8s:certificates.k8s.io/certificatesigningrequests": 2,
		"k8s:cert-manager.io/certificates": 2, "k8s:pkg.crossplane.io/providerrevisions": 3, "k8s:metrics.k8s.io/pods": 2,
		helm.ReleaseType: 21, helmreleases.RunType: 2, helm.RepositoryType: 2, helmsources.Type: 0, helm.ChartType: 12, auditType: 0,
	}
	gotCounts := make(map[string]int, len(fixture.Catalog.Types))
	ids := map[string]struct{}{}
	scopes := map[sdkaction.Scope]int{}
	effects := map[sdkaction.Effect]int{}
	var streaming int
	walk := func(route resourcev2.AccessRoute, typ string, actions []sdkaction.Descriptor) {
		t.Helper()
		// Validate IDs per catalog. The metrics protocol has separate type and connection declarations.
		require.NoError(t, resourcev2.ValidateActionCatalogResponse(route, typ, actions), typ)
		for _, action := range actions {
			ids[action.ID] = struct{}{}
			scopes[action.Scope]++
			effects[action.Effect]++
			require.NotEmpty(t, action.Group, "%s %s", typ, action.ID)
			require.Positive(t, action.Order, "%s %s", typ, action.ID)
			require.Zero(t, action.Order%10, "%s %s", typ, action.ID)
			if action.Effect == sdkaction.EffectDestructive {
				require.NotNil(t, action.Confirmation, "%s %s requires confirmation", typ, action.ID)
				require.NotEmpty(t, strings.TrimSpace(action.Confirmation.Title), "%s %s", typ, action.ID)
				require.NotEmpty(t, strings.TrimSpace(action.Confirmation.Label), "%s %s", typ, action.ID)
			}
			if action.Streaming {
				streaming++
			}
		}
	}
	for _, typ := range fixture.Catalog.Types {
		actions := fixture.Actions[typ.Type]
		gotCounts[typ.Type] = len(actions)
		walk(route, typ.Type, actions)
	}
	walk(route, "", fixture.ConnectionActions)
	walk(resourcev2.AccessRoute{}, "", fixture.PluginActions)
	require.Len(t, fixture.Catalog.Types, len(wantCounts))
	require.Equal(t, wantCounts, gotCounts)
	require.Len(t, fixture.Actions, 20)
	require.Len(t, fixture.ConnectionActions, 4)
	require.Len(t, fixture.PluginActions, 31, "eight about charts, sixteen about their sources and seven about folders of Kustomize")
	require.Len(t, ids, 103)
	require.Equal(t, map[sdkaction.Scope]int{sdkaction.ScopeInstance: 84, sdkaction.ScopeType: 27, sdkaction.ScopeConnection: 4, sdkaction.ScopePlugin: 31}, scopes)
	require.Equal(t, map[sdkaction.Effect]int{sdkaction.EffectRead: 102, sdkaction.EffectWrite: 33, sdkaction.EffectDestructive: 11}, effects)
	require.Equal(t, 8, streaming)

	for id, types := range map[string][]string{
		"kubernetes.rbac-permissions.v1": {
			"k8s:rbac.authorization.k8s.io/roles", "k8s:rbac.authorization.k8s.io/clusterroles",
		},
		"kubernetes.workload-rbac-permissions.v1": {
			"k8s:/pods", "k8s:/serviceaccounts", "k8s:apps/daemonsets", "k8s:apps/deployments", "k8s:apps/statefulsets", "k8s:batch/cronjobs",
		},
	} {
		for _, typ := range types {
			descriptor := discoveredAction(t, fixture.Actions[typ], id)
			require.Equal(t, sdkaction.ScopeInstance, descriptor.Scope, "%s %s", typ, id)
			require.Equal(t, sdkaction.EffectRead, descriptor.Effect, "%s %s must stay a quiet read", typ, id)
			require.False(t, descriptor.Streaming, "%s %s", typ, id)
			require.Nil(t, descriptor.Confirmation, "%s %s", typ, id)
		}
	}

	data, err := json.MarshalIndent(fixture, "", "  ")
	require.NoError(t, err)
	data = append(data, '\n')
	t.Logf("types=%d action_types=%d descriptors=%d distinct_ids=%d instance=%d type=%d connection=%d streaming=%d effects=%v json_bytes=%d sha256=%x",
		len(gotCounts), len(fixture.Actions), scopes[sdkaction.ScopeInstance]+scopes[sdkaction.ScopeType]+scopes[sdkaction.ScopeConnection],
		len(ids), scopes[sdkaction.ScopeInstance], scopes[sdkaction.ScopeType], scopes[sdkaction.ScopeConnection], streaming, effects, len(data), sha256.Sum256(data))
	if path := os.Getenv("OMNIVIEW_ACTION_BASELINE_CATALOG_OUT"); path != "" {
		require.NoError(t, os.WriteFile(path, data, 0o644))
	}
}

func BenchmarkActionBaselineKubernetesDiscovery(b *testing.B) {
	provider := newActionBaselineProvider(b)
	discovery := actionBaselineDiscovery()
	client := &clients.ClientSet{}
	b.Run("assemble", func(b *testing.B) {
		// The synthetic API discovery response is already in memory. Time the
		// real binding and catalog assembly paths, not a live API server.
		ctx := b.Context()
		b.ReportAllocs()
		for b.Loop() {
			if _, err := assembleActionBaselineCatalog(ctx, provider, discovery, nil); err != nil {
				b.Fatal(err)
			}
		}
	})
	b.Run("lookup", func(b *testing.B) {
		// Start the fake connection once. Each operation reads the native
		// snapshot and calls GetActions for all catalogs. No wire encoding.
		route := connectActionBaselineProvider(b, provider, client, discovery, nil)
		ctx := b.Context()
		b.ReportAllocs()
		for b.Loop() {
			if _, err := readActionBaselineCatalog(ctx, provider, route); err != nil {
				b.Fatal(err)
			}
		}
	})
}

const (
	actionBaselineRBACPages    = 50
	actionBaselineRBACPageSize = 8
	actionBaselineRBACRows     = actionBaselineRBACPages * actionBaselineRBACPageSize
	actionBaselineRBACGroup    = "action-baseline.example"
)

func actionBaselineRBACResource(index int) string {
	return fmt.Sprintf("widgets-%03d", index)
}

func actionBaselineRBACFixture(t testing.TB, pageSize int) (rbacConsumer, resourcev2.ActionRequest) {
	t.Helper()
	apis := make([]metav1.APIResource, actionBaselineRBACRows)
	for i := range apis {
		apis[i] = metav1.APIResource{Name: actionBaselineRBACResource(i), Kind: "Widget", Namespaced: true, Verbs: metav1.Verbs{"get", "list", "patch"}}
	}
	role := &rbacv1.Role{
		ObjectMeta: metav1.ObjectMeta{Name: "viewer", Namespace: "baseline", UID: "baseline-role", ResourceVersion: "42"},
		Rules: []rbacv1.PolicyRule{
			{APIGroups: []string{actionBaselineRBACGroup}, Resources: []string{"*"}, Verbs: []string{"get"}},
			{APIGroups: []string{actionBaselineRBACGroup}, Resources: []string{apis[0].Name}, ResourceNames: []string{"first"}, Verbs: []string{"patch"}},
			{APIGroups: []string{actionBaselineRBACGroup}, Resources: []string{apis[len(apis)-1].Name}, ResourceNames: []string{"last"}, Verbs: []string{"patch"}},
		},
	}
	discovery := []*metav1.APIResourceList{{GroupVersion: actionBaselineRBACGroup + "/v1", APIResources: apis}}
	consumer := newRBACConsumerWithTargets(t, metav1.Verbs{"get"}, nil, discovery, role)
	request := consumer.request(t, "roles", role.Name, role.Namespace)
	request.Input = editorTestValue(t, map[string]any{
		"resourceVersion": role.ResourceVersion, "mode": "all", "group": actionBaselineRBACGroup, "pageSize": pageSize,
	})
	consumer.kube.ClearActions()
	return consumer, request
}

func readActionBaselineRBACPages(ctx context.Context, action func(context.Context, resourcev2.ActionRequest) (resourcev2.Value, error), request resourcev2.ActionRequest, pageSize int, observe func(int, resourcev2.Value)) error {
	cursor := ""
	for start := 0; start < actionBaselineRBACRows; start += pageSize {
		page := start / pageSize
		request.Input.Map["cursor"] = resourcev2.Value{Kind: "string", String: cursor}
		value, err := action(ctx, request)
		if err != nil {
			return fmt.Errorf("page %d: %w", page+1, err)
		}
		rows := value.Map["rows"].List
		cursor = value.Map["nextCursor"].String
		remaining := actionBaselineRBACRows - start
		if len(rows) != min(pageSize, remaining) || (cursor == "") != (remaining <= pageSize) {
			return fmt.Errorf("page %d: unexpected window of %d rows (more=%t)", page+1, len(rows), cursor != "")
		}
		if observe != nil {
			observe(page, value)
		}
	}
	return nil
}

func TestActionBaselineKubernetesRBACPages(t *testing.T) {
	path := os.Getenv("OMNIVIEW_ACTION_RBAC_PAGES_OUT")
	if path != "" {
		require.True(t, filepath.IsAbs(path), "OMNIVIEW_ACTION_RBAC_PAGES_OUT must be an absolute path")
	}
	consumer, request := actionBaselineRBACFixture(t, actionBaselineRBACPageSize)
	action := consumer.provider.Action

	type timedPage struct {
		Value         resourcev2.Value `json:"value"`
		ProviderNanos int64            `json:"providerNanos"`
	}
	var fixture struct {
		Descriptor *sdkaction.Descriptor `json:"descriptor"`
		Input      resourcev2.Value      `json:"input"`
		Pages      []timedPage           `json:"pages"`
	}
	var providerNanos int64
	if path != "" {
		fixture.Descriptor = request.ExpectedDescriptor
		fixture.Input = request.Input
		// Cursor traversal mutates the top-level map; preserve the original input for replay.
		request.Input.Map = maps.Clone(request.Input.Map)
		// Warm one complete traversal without recording or exporting any samples.
		require.NoError(t, readActionBaselineRBACPages(consumer.ctx, action, request, actionBaselineRBACPageSize, nil))
		consumer.kube.ClearActions()
		fixture.Pages = make([]timedPage, 0, actionBaselineRBACPages)
		action = func(ctx context.Context, request resourcev2.ActionRequest) (resourcev2.Value, error) {
			start := time.Now()
			value, err := consumer.provider.Action(ctx, request)
			providerNanos = time.Since(start).Nanoseconds()
			return value, err
		}
	}

	var wireBytes, minPageBytes, maxPageBytes, apiCalls, pointReads int
	require.NoError(t, readActionBaselineRBACPages(consumer.ctx, action, request, actionBaselineRBACPageSize, func(page int, value resourcev2.Value) {
		for i, row := range value.Map["rows"].List {
			index := page*actionBaselineRBACPageSize + i
			require.Equal(t, actionBaselineRBACGroup, row.Map["group"].String)
			require.Equal(t, actionBaselineRBACResource(index), row.Map["resource"].String)
			cells := row.Map["cells"].Map
			require.Equal(t, "null", cells["get"].Kind)
			switch index {
			case 0:
				require.Len(t, cells["patch"].List, 1)
				require.Equal(t, "first", cells["patch"].List[0].String)
			case actionBaselineRBACRows - 1:
				require.Len(t, cells["patch"].List, 1)
				require.Equal(t, "last", cells["patch"].List[0].String)
			default:
				require.NotContains(t, cells, "patch")
			}
		}
		actions := consumer.kube.Actions()
		apiCalls += len(actions)
		for _, action := range actions {
			if action.Matches("get", "roles") {
				pointReads++
			}
		}
		consumer.kube.ClearActions()
		wire, err := resourcev2.ToProtoValue(value)
		require.NoError(t, err)
		size := proto.Size(wire)
		wireBytes += size
		if page == 0 {
			minPageBytes = size
		}
		minPageBytes = min(minPageBytes, size)
		maxPageBytes = max(maxPageBytes, size)
		if path != "" {
			require.Positive(t, providerNanos, "page %d provider latency", page+1)
			fixture.Pages = append(fixture.Pages, timedPage{Value: value, ProviderNanos: providerNanos})
		}
	}))
	if path != "" {
		// Marshal the original SDK Values as tagged JSON after timing and validation.
		data, err := json.Marshal(fixture)
		require.NoError(t, err)
		require.NoError(t, os.WriteFile(path, data, 0o644))
	}
	t.Logf("requests=%d rows_per_page=%d rows=%d fake_api_calls=%d fake_role_gets=%d response_value_proto_bytes=%d min_page_bytes=%d max_page_bytes=%d",
		actionBaselineRBACPages, actionBaselineRBACPageSize, actionBaselineRBACRows,
		apiCalls, pointReads, wireBytes, minPageBytes, maxPageBytes)
}

func BenchmarkActionBaselineKubernetesRBACPages(b *testing.B) {
	consumer, request := actionBaselineRBACFixture(b, actionBaselineRBACPageSize)
	b.ReportAllocs()
	for b.Loop() {
		if err := readActionBaselineRBACPages(consumer.ctx, consumer.provider.Action, request, actionBaselineRBACPageSize, nil); err != nil {
			b.Fatal(err)
		}
		consumer.kube.ClearActions()
	}
	b.ReportMetric(actionBaselineRBACPages, "requests/op")
	b.ReportMetric(actionBaselineRBACRows, "rows/op")
}

func BenchmarkActionBaselineKubernetesRBACPageLatency(b *testing.B) {
	for _, pageSize := range []int{actionBaselineRBACPageSize, 32, 64} {
		b.Run(fmt.Sprintf("page-size=%d", pageSize), func(b *testing.B) {
			consumer, request := actionBaselineRBACFixture(b, pageSize)
			var minBytes, maxBytes int
			// Warm a full cursor traversal. Measure response sizes outside the timer.
			require.NoError(b, readActionBaselineRBACPages(consumer.ctx, consumer.provider.Action, request, pageSize, func(page int, value resourcev2.Value) {
				wire, err := resourcev2.ToProtoValue(value)
				require.NoError(b, err)
				size := proto.Size(wire)
				if page == 0 {
					minBytes = size
				}
				minBytes = min(minBytes, size)
				maxBytes = max(maxBytes, size)
			}))
			consumer.kube.ClearActions()

			// Sample individual provider calls against the fake API, not a
			// traversal average or transport latency. Bound the sample buffer.
			const sampleLimit = 1000
			var samples [sampleLimit]time.Duration
			var calls int
			sampledAction := func(ctx context.Context, request resourcev2.ActionRequest) (resourcev2.Value, error) {
				start := time.Now()
				value, err := consumer.provider.Action(ctx, request)
				samples[calls%sampleLimit] = time.Since(start)
				calls++
				return value, err
			}
			b.ReportAllocs()
			for b.Loop() {
				if err := readActionBaselineRBACPages(consumer.ctx, sampledAction, request, pageSize, nil); err != nil {
					b.Fatal(err)
				}
				consumer.kube.ClearActions()
			}

			timings := samples[:min(calls, len(samples))]
			slices.Sort(timings)
			percentile := func(p int) float64 {
				return float64(timings[(p*len(timings)+99)/100-1].Nanoseconds())
			}
			b.ReportMetric(percentile(50), "p50-ns/page")
			b.ReportMetric(percentile(95), "p95-ns/page")
			b.ReportMetric(float64(len(timings)), "sampled-pages")
			b.ReportMetric(float64((actionBaselineRBACRows+pageSize-1)/pageSize), "requests/op")
			b.ReportMetric(float64(pageSize), "max-rows/page")
			b.ReportMetric(float64((actionBaselineRBACRows-1)%pageSize+1), "min-rows/page")
			b.ReportMetric(float64(minBytes), "min-proto-B/page")
			b.ReportMetric(float64(maxBytes), "max-proto-B/page")
		})
	}
}
