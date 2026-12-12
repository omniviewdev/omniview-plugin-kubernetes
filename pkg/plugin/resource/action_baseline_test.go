package resource

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/helm"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/plugin/resource/resourcers"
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
// APIs expose every action template from the reviewed P0 inventory, including
// verb- and subresource-gated editors. ConfigMap is an actionless control.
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
		helpers:       nativeSpecializedHelpers(logger, relationships),
		relationships: relationships,
		helmTypes:     helm.HelmResourceTypes(),
	}
	provider.helmAncillary = helm.NewHelmAncillary(logger, provider.nativeKinds)
	return provider
}

func assembleActionBaselineCatalog(ctx context.Context, provider *kubernetesProvider, client *clients.ClientSet, discovery nativeDiscovery) (*nativeCatalogSnapshot, error) {
	bindings, err := buildNativeTypes(ctx, discovery)
	if err != nil {
		return nil, err
	}
	return provider.assembleNativeCatalog(ctx, actionBaselineConnection, client, bindings, nil, nativeTestAny())
}

func connectActionBaselineProvider(t testing.TB, provider *kubernetesProvider, client *clients.ClientSet, discovery nativeDiscovery) resourcev2.AccessRoute {
	t.Helper()
	ctx := t.Context()
	snapshot, err := assembleActionBaselineCatalog(ctx, provider, client, discovery)
	require.NoError(t, err)
	provider.catalogs = map[string]*nativeCatalogSnapshot{actionBaselineConnection: snapshot}
	connection := types.Connection{ID: actionBaselineConnection, Name: "Action baseline fixture"}
	connectNativeActionTestProvider(t, ctx, provider, connection, client)
	return resourcev2.AccessRoute{Connection: connection.ID}
}

// The serialized fixture contains public registry metadata only. No resource
// records, action inputs, credentials, local Helm state, or kubeconfig are read.
type actionBaselineCatalogFixture struct {
	Catalog resourcev2.Catalog                       `json:"catalog"`
	Actions map[string][]resourcev2.ActionDescriptor `json:"actions"`
}

func readActionBaselineCatalog(ctx context.Context, provider *kubernetesProvider, route resourcev2.AccessRoute) (actionBaselineCatalogFixture, error) {
	// Use the native snapshot before the SDK intersects installed capabilities
	// and binds the revision to a random connection generation.
	catalog, err := provider.catalog(ctx, resourcev2.CatalogRequest{Route: route})
	if err != nil {
		return actionBaselineCatalogFixture{}, err
	}
	fixture := actionBaselineCatalogFixture{Catalog: catalog, Actions: make(map[string][]resourcev2.ActionDescriptor, len(catalog.Types))}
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
	route := connectActionBaselineProvider(t, provider, &clients.ClientSet{}, actionBaselineDiscovery())
	fixture, err := readActionBaselineCatalog(t.Context(), provider, route)
	require.NoError(t, err)
	wantCounts := map[string]int{
		"k8s:/configmaps": 0, "k8s:/nodes": 7, "k8s:/pods": 5, "k8s:/secrets": 2, "k8s:/serviceaccounts": 3,
		"k8s:apps/daemonsets": 4, "k8s:apps/deployments": 8, "k8s:apps/statefulsets": 6, "k8s:batch/cronjobs": 5,
		"k8s:rbac.authorization.k8s.io/roles": 2, "k8s:rbac.authorization.k8s.io/clusterroles": 2,
		"k8s:authentication.k8s.io/tokenreviews": 1, "k8s:certificates.k8s.io/certificatesigningrequests": 2,
		"k8s:cert-manager.io/certificates": 2, "k8s:pkg.crossplane.io/providerrevisions": 2, "k8s:metrics.k8s.io/pods": 2,
		helm.ReleaseType: 12, helm.RepositoryType: 3, helm.ChartType: 4, editorQueryType: 4, auditType: 0,
	}
	gotCounts := make(map[string]int, len(fixture.Catalog.Types))
	ids := map[string]struct{}{}
	scopes := map[resourcev2.ActionScope]int{}
	var streaming, dangerous int
	for _, typ := range fixture.Catalog.Types {
		actions := fixture.Actions[typ.Type]
		gotCounts[typ.Type] = len(actions)
		seen := make(map[string]bool, len(actions))
		for _, action := range actions {
			require.False(t, seen[action.ID], "%s repeats %s", typ.Type, action.ID)
			seen[action.ID] = true
			ids[action.ID] = struct{}{}
			scopes[action.Scope]++
			if action.Streaming {
				streaming++
			}
			if action.Dangerous {
				dangerous++
			}
		}
	}
	require.Len(t, fixture.Catalog.Types, len(wantCounts))
	require.Equal(t, wantCounts, gotCounts)
	require.Len(t, fixture.Actions, 19)
	require.Len(t, ids, 48)
	require.Equal(t, map[resourcev2.ActionScope]int{resourcev2.ActionScopeInstance: 53, resourcev2.ActionScopeType: 23}, scopes)
	require.Equal(t, 4, streaming)

	data, err := json.MarshalIndent(fixture, "", "  ")
	require.NoError(t, err)
	data = append(data, '\n')
	t.Logf("types=%d action_types=%d descriptors=%d distinct_ids=%d instance=%d type=%d streaming=%d dangerous=%d json_bytes=%d sha256=%x",
		len(gotCounts), len(fixture.Actions), scopes[resourcev2.ActionScopeInstance]+scopes[resourcev2.ActionScopeType],
		len(ids), scopes[resourcev2.ActionScopeInstance], scopes[resourcev2.ActionScopeType], streaming, dangerous, len(data), sha256.Sum256(data))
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
			if _, err := assembleActionBaselineCatalog(ctx, provider, client, discovery); err != nil {
				b.Fatal(err)
			}
		}
	})
	b.Run("lookup", func(b *testing.B) {
		// Start the fake connection once. Each operation reads the native
		// snapshot and calls GetActions for all action types. No wire encoding.
		route := connectActionBaselineProvider(b, provider, client, discovery)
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
	actionBaselineRBACGroup    = "action-baseline.example"
)

func actionBaselineRBACResource(index int) string {
	return fmt.Sprintf("widgets-%03d", index)
}

func actionBaselineRBACFixture(t testing.TB) (rbacConsumer, resourcev2.ActionRequest) {
	t.Helper()
	apis := make([]metav1.APIResource, actionBaselineRBACPages*actionBaselineRBACPageSize)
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
	consumer := newRBACConsumerWithDiscovery(t, metav1.Verbs{"get"}, discovery, role)
	request := consumer.request(t, "roles", role.Name, role.Namespace)
	request.Input = editorTestValue(t, map[string]any{
		"resourceVersion": role.ResourceVersion, "mode": "all", "group": actionBaselineRBACGroup, "pageSize": actionBaselineRBACPageSize,
	})
	consumer.kube.ClearActions()
	return consumer, request
}

func readActionBaselineRBACPages(consumer rbacConsumer, request resourcev2.ActionRequest, observe func(int, resourcev2.Value)) error {
	cursor := ""
	for page := range actionBaselineRBACPages {
		request.Input.Map["cursor"] = resourcev2.Value{Kind: "string", String: cursor}
		value, err := consumer.provider.Action(consumer.ctx, request)
		if err != nil {
			return fmt.Errorf("page %d: %w", page+1, err)
		}
		rows := value.Map["rows"].List
		cursor = value.Map["nextCursor"].String
		if len(rows) != actionBaselineRBACPageSize || (cursor == "") != (page == actionBaselineRBACPages-1) {
			return fmt.Errorf("page %d: unexpected window of %d rows (more=%t)", page+1, len(rows), cursor != "")
		}
		if observe != nil {
			observe(page, value)
		}
	}
	return nil
}

func TestActionBaselineKubernetesRBACPages(t *testing.T) {
	consumer, request := actionBaselineRBACFixture(t)
	var wireBytes, minPageBytes, maxPageBytes, apiCalls, pointReads int
	require.NoError(t, readActionBaselineRBACPages(consumer, request, func(page int, value resourcev2.Value) {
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
			case actionBaselineRBACPages*actionBaselineRBACPageSize - 1:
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
	}))
	t.Logf("requests=%d rows_per_page=%d rows=%d fake_api_calls=%d fake_role_gets=%d response_value_proto_bytes=%d min_page_bytes=%d max_page_bytes=%d",
		actionBaselineRBACPages, actionBaselineRBACPageSize, actionBaselineRBACPages*actionBaselineRBACPageSize,
		apiCalls, pointReads, wireBytes, minPageBytes, maxPageBytes)
}

func BenchmarkActionBaselineKubernetesRBACPages(b *testing.B) {
	consumer, request := actionBaselineRBACFixture(b)
	b.ReportAllocs()
	for b.Loop() {
		if err := readActionBaselineRBACPages(consumer, request, nil); err != nil {
			b.Fatal(err)
		}
		consumer.kube.ClearActions()
	}
	b.ReportMetric(actionBaselineRBACPages, "requests/op")
	b.ReportMetric(actionBaselineRBACPages*actionBaselineRBACPageSize, "rows/op")
}
