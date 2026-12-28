package resource

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/plugin/resource/resourcers"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	"github.com/omniviewdev/plugin-sdk/pkg/contract"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	resourceplugin "github.com/omniviewdev/plugin-sdk/pkg/resource/v2/plugin"
	resourcepb "github.com/omniviewdev/plugin-sdk/proto/resource/v2"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"google.golang.org/grpc/metadata"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// The words a person types for a kind (`po`, `deploy`) and the groups kubectl puts it in (`all`) are the API server's: each resource of discovery says them
// (`shortNames`, `categories`). The catalog reports them to a host that announced it reads them. What discovery says is the cluster's, and a cluster is not
// trusted: a CRD's author chose its words, and the SDK refuses a catalog whose words break its rules, so the plugin keeps the words the rules admit and never
// lets an extension take a word a built-in kind holds.

const nativeVerbs = "get,list,watch,create,update,delete"

func searchResource(name, kind string, namespaced bool, shortNames, categories []string) metav1.APIResource {
	return metav1.APIResource{
		Name: name, Kind: kind, Namespaced: namespaced, Verbs: strings.Split(nativeVerbs, ","),
		ShortNames: shortNames, Categories: categories,
	}
}

func searchDiscovery(lists ...*metav1.APIResourceList) nativeDiscovery {
	return nativeDiscovery{lists: lists}
}

func searchList(groupVersion string, apis ...metav1.APIResource) *metav1.APIResourceList {
	return &metav1.APIResourceList{GroupVersion: groupVersion, APIResources: apis}
}

func searchTypes(t *testing.T, read nativeDiscovery) map[string]resourcev2.ResourceType {
	t.Helper()
	bindings, err := buildNativeTypes(t.Context(), read)
	require.NoError(t, err)
	types := make(map[string]resourcev2.ResourceType, len(bindings))
	for token, binding := range bindings {
		types[token] = binding.Descriptor
	}
	return types
}

// The catalog the plugin declares for a discovery is admitted by the SDK as an author is: every limit of the new members holds, whatever the cluster said.
func requireAuthoredCatalog(t *testing.T, read nativeDiscovery) *nativeCatalogSnapshot {
	t.Helper()
	provider := newActionBaselineProvider(t)
	snapshot, err := assembleActionBaselineCatalog(t.Context(), provider, read, nil)
	require.NoError(t, err)
	require.NoError(t, resourcev2.ValidateAuthoredCatalog(snapshot.catalog))
	return snapshot
}

func TestNativeTypesReportTheShortNamesAndCategoriesOfDiscovery(t *testing.T) {
	read := searchDiscovery(
		searchList("v1",
			searchResource("pods", "Pod", true, []string{"po"}, []string{"all"}),
			searchResource("namespaces", "Namespace", false, []string{"ns"}, nil),
			searchResource("secrets", "Secret", true, nil, nil),
		),
		searchList("apps/v1", searchResource("deployments", "Deployment", true, []string{"deploy"}, []string{"all"})),
	)

	got := searchTypes(t, read)

	require.Equal(t, []string{"po"}, got["k8s:/pods"].ShortNames)
	require.Equal(t, []string{"all"}, got["k8s:/pods"].Categories)
	require.Equal(t, []string{"ns"}, got["k8s:/namespaces"].ShortNames)
	require.Nil(t, got["k8s:/namespaces"].Categories, "a kind that has none declares none")
	require.Nil(t, got["k8s:/secrets"].ShortNames)
	require.Nil(t, got["k8s:/secrets"].Categories)
	require.Equal(t, []string{"deploy"}, got["k8s:apps/deployments"].ShortNames)
	for token, typ := range got {
		require.Nil(t, typ.Keywords, "%s: the cluster has no word for a keyword, and the plugin makes none up", token)
	}
	requireAuthoredCatalog(t, read)
}

func TestNativeSearchWordsOfTheClusterAreCappedCleanedAndDeduplicated(t *testing.T) {
	read := searchDiscovery(
		// The extension is listed before the built-in kinds it would shadow: the order of discovery decides nothing.
		searchList("example.com/v1", searchResource("widgets", "Widget", true,
			[]string{
				"Po", "my-crd", "", "sixteenchars-long", "w\u202eid", "po", "deploy", "wid", "wid",
				"a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8", "a9",
			},
			[]string{
				"all", "All", "two words", "", "\u200bx", "tab\tbed", strings.Repeat("c", 33), "all", "cat",
				"d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8",
			},
		)),
		searchList("v1", searchResource("pods", "Pod", true, []string{"po"}, []string{"all"})),
		searchList("apps/v1", searchResource("deployments", "Deployment", true, []string{"deploy"}, nil)),
	)

	got := searchTypes(t, read)

	widget := got["k8s:example.com/widgets"]
	require.Equal(t, []string{"wid", "a1", "a2", "a3", "a4", "a5", "a6", "a7"}, widget.ShortNames,
		"the words the rule admits, none twice, none a built-in kind holds, the first eight in the order discovery gave them")
	require.Equal(t, []string{"all", "cat", "d1", "d2", "d3", "d4", "d5", "d6"}, widget.Categories)
	require.Equal(t, []string{"po"}, got["k8s:/pods"].ShortNames, "a CRD cannot take the short name of Pods")
	require.Equal(t, []string{"deploy"}, got["k8s:apps/deployments"].ShortNames, "a CRD cannot take the short name of Deployments")
	requireAuthoredCatalog(t, read)
}

func TestNativeEventsAreOneKind(t *testing.T) {
	// kube-apiserver serves each Event in the core group and in events.k8s.io: two kinds of one object would be found twice.
	both := searchDiscovery(
		searchList("events.k8s.io/v1", searchResource("events", "Event", true, []string{"ev"}, nil)),
		searchList("v1", searchResource("events", "Event", true, []string{"ev"}, nil)),
	)

	got := searchTypes(t, both)

	require.Equal(t, []string{"ev"}, got["k8s:/events"].ShortNames)
	require.NotContains(t, got, "k8s:events.k8s.io/events")
	requireAuthoredCatalog(t, both)

	alone := searchTypes(t, searchDiscovery(searchList("events.k8s.io/v1", searchResource("events", "Event", true, []string{"ev"}, nil))))
	require.Contains(t, alone, "k8s:events.k8s.io/events", "where the core group serves no Events the other group's stay")
}

// What a built-in kind says is the API server's, and no extension decides it: an extension that adds a resource to a built-in group (an aggregated API can advertise any
// resource under any group) is still an extension, so it cannot take a short name first, and it cannot take a word that names a built-in kind (`pod`, `pods`) either: an
// exact search for the name of a kind finds that kind. Whether such extensions are served, and in what order discovery lists anything, leaves the built-in types as they are.
func TestNativeBuiltInSearchWordsNeverDependOnWhatExtensionsExist(t *testing.T) {
	singular := func(api metav1.APIResource, name string) metav1.APIResource {
		api.SingularName = name
		return api
	}
	builtIn := []*metav1.APIResourceList{
		searchList("v1",
			searchResource("pods", "Pod", true, []string{"po"}, []string{"all"}),
			singular(searchResource("namespaces", "Namespace", false, []string{"ns"}, nil), "namespace"),
			searchResource("services", "Service", true, []string{"svc"}, []string{"all"}),
		),
		searchList("apps/v1", searchResource("deployments", "Deployment", true, []string{"deploy"}, []string{"all"})),
	}
	extensions := []*metav1.APIResourceList{
		// Under a built-in group, and sorting before the built-in types it would shadow.
		searchList("admissionregistration.k8s.io/v1alpha99", searchResource("foos", "Foo", false,
			[]string{"deploy", "po", "svc", "ns", "foo"}, []string{"all"})),
		searchList("example.com/v1", searchResource("widgets", "Widget", true,
			[]string{"pod", "pods", "Pods", "deployment", "deployments", "namespace", "namespaces", "service", "wid"}, nil)),
	}
	withoutExtensions := searchTypes(t, searchDiscovery(builtIn...))

	for name, lists := range map[string][]*metav1.APIResourceList{
		"built-in kinds first": append(append([]*metav1.APIResourceList{}, builtIn...), extensions...),
		"extensions first":     append(append([]*metav1.APIResourceList{}, extensions...), builtIn...),
		"one extension":        append(append([]*metav1.APIResourceList{}, extensions[0]), builtIn...),
	} {
		got := searchTypes(t, searchDiscovery(lists...))
		for token, want := range withoutExtensions {
			require.Equal(t, want, got[token], "%s: %s is what the API server's discovery says of it, whatever extensions are served", name, token)
		}
		if foo, served := got["k8s:admissionregistration.k8s.io/foos"]; served {
			require.Equal(t, []string{"foo"}, foo.ShortNames, name)
		}
		if widget, served := got["k8s:example.com/widgets"]; served {
			require.Equal(t, []string{"wid"}, widget.ShortNames, "%s: a word that names a built-in kind, singular or plural, is the kind's", name)
		}
	}
	require.Equal(t, []string{"deploy"}, withoutExtensions["k8s:apps/deployments"].ShortNames)
}

// The table of built-in resources is what keeps an extension from shadowing a kind the plugin itself serves: every resource of a built-in group that the plugin names
// (a specialized resourcer, a relationship) is in it, and a resource that only an extension would advertise under a built-in group is not.
func TestNativeBuiltinResourcesHoldEveryKindThePluginNames(t *testing.T) {
	tokens := map[string]struct{}{}
	for source, descriptors := range resourcers.RelationshipTable() {
		tokens[source] = struct{}{}
		for _, descriptor := range descriptors {
			tokens[descriptor.TargetType] = struct{}{}
		}
	}
	for token := range nativeSpecializedHelpers(zap.NewNop().Sugar()) {
		tokens[token] = struct{}{}
	}
	var checked int
	for token := range tokens {
		group, ok := groupOfToken(token)
		if !ok || !nativeBuiltinGroup(group) {
			continue
		}
		resource := strings.TrimPrefix(token, "k8s:"+group+"/")
		require.Contains(t, nativeBuiltinResources(), [2]string{group, resource}, token)
		checked++
	}
	require.Positive(t, checked)
	require.NotContains(t, nativeBuiltinResources(), [2]string{"admissionregistration.k8s.io", "foos"})
}

func TestNativeSearchWordsDoNotDependOnTheOrderOfDiscovery(t *testing.T) {
	widgets := searchList("example.com/v1", searchResource("widgets", "Widget", true, []string{"po", "wid"}, nil))
	gadgets := searchList("other.example.com/v1", searchResource("gadgets", "Gadget", true, []string{"wid", "gad"}, nil))
	pods := searchList("v1", searchResource("pods", "Pod", true, []string{"po"}, nil))

	forward := searchTypes(t, searchDiscovery(widgets, gadgets, pods))
	reverse := searchTypes(t, searchDiscovery(pods, gadgets, widgets))

	require.Equal(t, forward, reverse)
	require.Equal(t, []string{"wid"}, forward["k8s:example.com/widgets"].ShortNames, "of two extensions the one whose type sorts first keeps the word")
	require.Equal(t, []string{"gad"}, forward["k8s:other.example.com/gadgets"].ShortNames)
}

// serverDiscovery is the discovery of a real API server, as the interface's tests hold the kind definitions to it
// (ui/src/kinds/index.test.ts reads the same file): the two lists of a built-in kind's short names cannot drift from the server's, so not from each other.
type serverDiscovery struct {
	Server        string `json:"server"`
	GroupVersions map[string][]struct {
		Name       string   `json:"name"`
		Kind       string   `json:"kind"`
		Namespaced bool     `json:"namespaced"`
		ShortNames []string `json:"shortNames"`
	} `json:"groupVersions"`
}

func readServerDiscovery(t *testing.T) (serverDiscovery, nativeDiscovery) {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "ui", "src", "palette", "fixtures", "discovery.json"))
	require.NoError(t, err)
	var fixture serverDiscovery
	require.NoError(t, json.Unmarshal(data, &fixture))
	var lists []*metav1.APIResourceList
	for path, resources := range fixture.GroupVersions {
		groupVersion := strings.TrimPrefix(strings.TrimPrefix(path, "/apis/"), "/api/")
		list := &metav1.APIResourceList{GroupVersion: groupVersion}
		for _, resource := range resources {
			list.APIResources = append(list.APIResources, searchResource(resource.Name, resource.Kind, resource.Namespaced, resource.ShortNames, nil))
		}
		lists = append(lists, list)
	}
	return fixture, nativeDiscovery{lists: lists}
}

func TestNativeBuiltInKindsReportTheShortNamesOfARealServer(t *testing.T) {
	fixture, read := readServerDiscovery(t)
	require.Regexp(t, `^v1\.`, fixture.Server)

	got := searchTypes(t, read)

	var checked int
	for path, resources := range fixture.GroupVersions {
		group := ""
		if strings.HasPrefix(path, "/apis/") {
			group, _, _ = strings.Cut(strings.TrimPrefix(path, "/apis/"), "/")
		}
		for _, resource := range resources {
			token := "k8s:" + group + "/" + resource.Name
			typ, ok := got[token]
			require.True(t, ok, token)
			if len(resource.ShortNames) == 0 {
				require.Empty(t, typ.ShortNames, token)
			} else {
				require.Equal(t, resource.ShortNames, typ.ShortNames, token)
			}
			checked++
		}
	}
	require.Equal(t, len(got), checked)
	require.Equal(t, []string{"po"}, got["k8s:/pods"].ShortNames)
	require.Equal(t, []string{"deploy"}, got["k8s:apps/deployments"].ShortNames)
	require.Equal(t, []string{"svc"}, got["k8s:/services"].ShortNames)
	require.Equal(t, []string{"cm"}, got["k8s:/configmaps"].ShortNames)
	require.Equal(t, []string{"ns"}, got["k8s:/namespaces"].ShortNames)
	// Every built-in type of a real server passes the limits an author is held to.
	requireAuthoredCatalog(t, read)
}

// A host built on SDK v0.58.0 refuses a catalog with a member it does not know (its strict codec), so the SDK sends the three members only on a call that
// announces FeatureSearchMetadata (plugin-sdk pkg/resource/v2/plugin/server.go: `withoutSearchMetadata`, search_gate.go). The plugin declares them whatever the host
// is, and it is the SDK's service that withholds them: this holds that the plugin does not route around it.
func TestSearchMetadataReachesOnlyHostsThatAnnouncedIt(t *testing.T) {
	read := searchDiscovery(searchList("v1", searchResource("pods", "Pod", true, []string{"po"}, []string{"all"})))
	provider := newActionBaselineProvider(t)
	route := connectActionBaselineProvider(t, provider, &clients.ClientSet{}, read, nil)
	conn := nativeBoundaryGRPCConn(t, provider)
	catalogCall := func(announced ...string) *resourcepb.Response {
		t.Helper()
		ctx := t.Context()
		if len(announced) != 0 {
			// The request metadata of every call that announces traits (plugin-sdk pkg/resource/v2/plugin/features.go: featureExtensionsMetadata).
			ctx = metadata.NewOutgoingContext(ctx, metadata.MD{"omniview-resource-feature-extensions": announced})
		}
		out, err := resourcepb.NewResourceProviderClient(conn).Call(ctx, &resourcepb.Request{
			Version: contract.ResourceWire,
			Operation: &resourcepb.Request_CatalogRequest{CatalogRequest: &resourcepb.CatalogRequest{
				Route: &resourcepb.AccessRoute{Connection: route.Connection},
			}},
		})
		require.NoError(t, err)
		require.NotNil(t, out.GetCatalog())
		return out
	}
	pod := func(out *resourcepb.Response) *resourcepb.ResourceType {
		t.Helper()
		for _, typ := range out.GetCatalog().GetTypes() {
			if typ.GetType() == "k8s:/pods" {
				return typ
			}
		}
		t.Fatal("the catalog has no Pods")
		return nil
	}

	// The traits a v0.58.0 client announces are those of plugin-sdk v0.58.0, pkg/resource/v2/plugin/features.go: extensionFeatures.
	for name, announced := range map[string][]string{
		"a host that announces no trait": nil,
		"a host of v0.58.0":              {"scopeValuesWatch,derivedFacts,environmentIdentity,historyDeclarations,actionCancellation,preparedActions,actionReceipts,actionPreview,linkKeys,connectionKeys,actionAccess,pointReads"},
	} {
		typ := pod(catalogCall(announced...))
		require.Empty(t, typ.GetShortNames(), name)
		require.Empty(t, typ.GetCategories(), name)
		require.Empty(t, typ.GetKeywords(), name)
	}
	typ := pod(catalogCall("searchMetadata"))
	require.Equal(t, []string{"po"}, typ.GetShortNames(), "a host that announces it reads them")
	require.Equal(t, []string{"all"}, typ.GetCategories())

	// The SDK's own client reads the catalog back with the members.
	catalog, err := resourceplugin.NewClient(conn).Catalog(t.Context(), resourcev2.CatalogRequest{Route: route})
	require.NoError(t, err)
	for _, typ := range catalog.Types {
		if typ.Type == "k8s:/pods" {
			require.Equal(t, []string{"po"}, typ.ShortNames)
			require.Equal(t, []string{"all"}, typ.Categories)
			return
		}
	}
	t.Fatal("the catalog has no Pods")
}

// The words a person types to find an action are keywords of its descriptor: `replicas` finds Scale. Every descriptor of the plugin is held to the limits
// of an author (ValidateAuthored: the new limits on keywords, labels and descriptions), over every type of the baseline discovery and the helm types, the connection
// and the plugin.
func TestEveryActionDescriptorOfThePluginPassesTheAuthorsLimits(t *testing.T) {
	provider := newActionBaselineProvider(t)
	route := connectActionBaselineProvider(t, provider, &clients.ClientSet{}, actionBaselineDiscovery(), nil)
	fixture, err := readActionBaselineCatalog(t.Context(), provider, route)
	require.NoError(t, err)

	require.NoError(t, sdkaction.ValidateAuthoredCatalog(fixture.ConnectionActions), "the connection's actions")
	for typ, actions := range fixture.Actions {
		require.NoError(t, sdkaction.ValidateAuthoredCatalog(actions), typ)
	}
	for _, actions := range fixture.Actions {
		for _, action := range actions {
			require.NoError(t, sdkaction.ValidateAuthored(action), action.ID)
		}
	}
	require.NoError(t, resourcev2.ValidateAuthoredCatalog(fixture.Catalog))
}

func TestTheMainActionsAreFoundByTheirKeywords(t *testing.T) {
	provider := newActionBaselineProvider(t)
	route := connectActionBaselineProvider(t, provider, &clients.ClientSet{}, actionBaselineDiscovery(), nil)
	fixture, err := readActionBaselineCatalog(t.Context(), provider, route)
	require.NoError(t, err)
	keywords := func(typ, id string) []string {
		t.Helper()
		return discoveredAction(t, fixture.Actions[typ], id).Keywords
	}

	for _, typ := range []string{"k8s:apps/deployments", "k8s:apps/statefulsets"} {
		require.Contains(t, keywords(typ, "scale"), "replicas", typ)
		require.Contains(t, keywords(typ, "scale"), "resize", typ)
	}
	for _, typ := range []string{"k8s:apps/deployments", "k8s:apps/statefulsets", "k8s:apps/daemonsets"} {
		require.Contains(t, keywords(typ, "restart"), "redeploy", typ)
		require.Contains(t, keywords(typ, "rollout-restart"), "redeploy", typ)
	}
	require.Contains(t, keywords("k8s:/nodes", "cordon"), "unschedulable")
	require.Contains(t, keywords("k8s:/nodes", "uncordon"), "schedulable")
	require.Contains(t, keywords("k8s:/nodes", "drain"), "evict")
}
