package resource

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniviewdev/plugin-sdk/pkg/contract"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	resourceplugin "github.com/omniviewdev/plugin-sdk/pkg/resource/v2/plugin"
	resourcepb "github.com/omniviewdev/plugin-sdk/proto/resource/v2"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"go.uber.org/zap/zaptest/observer"
	"google.golang.org/protobuf/proto"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/rest"
)

func presentationOf(t *testing.T, catalog resourcev2.Catalog, token string) *resourcev2.TypePresentation {
	t.Helper()
	for _, typ := range catalog.Types {
		if typ.Type == token {
			return typ.Presentation
		}
	}
	require.Failf(t, "type is not in the catalog", "%s", token)
	return nil
}

func refreshDefinition(plural string, columns map[string]string) string {
	versions := []string{}
	for _, version := range []string{"v1", "v2"} {
		if column, ok := columns[version]; ok {
			versions = append(versions, fmt.Sprintf(`{"name":%q,"served":true,"additionalPrinterColumns":[{"name":%q,"type":"string","jsonPath":".spec.value"}],
				"schema":{"openAPIV3Schema":{"properties":{"spec":{"properties":{"value":{"type":"string"}}}}}}}`, version, column))
		}
	}
	return fmt.Sprintf(`{"apiVersion":"apiextensions.k8s.io/v1","kind":"CustomResourceDefinition","metadata":{"name":"%s.refresh.example"},"spec":{"group":"refresh.example","names":{"plural":%q},"versions":[%s]}}`, plural, plural, strings.Join(versions, ","))
}

var serverOwnedPaths = []resourcev2.FieldPath{
	{"apiVersion"}, {"kind"}, {"metadata", "managedFields"}, {"metadata", "generation"}, {"metadata", "resourceVersion"}, {"metadata", "uid"},
	{"metadata", "creationTimestamp"}, {"metadata", "selfLink"}, {"metadata", "deletionTimestamp"}, {"metadata", "deletionGracePeriodSeconds"},
}

// A type's presentation follows the definition of the version its default representation reads, and a change of a
// definition changes its own type and no other.
func TestNativeCatalogPresentationFollowsDefinitions(t *testing.T) {
	fixture, client := newRefreshHTTPFixture(t)
	provider := refreshTestProvider()
	ctx, connection := refreshTestContext("presentation")
	require.NoError(t, provider.startNativeConnection(ctx, connection, client))
	t.Cleanup(func() { provider.retireNativeCatalog(connection.ID, client) })
	const widgets, pods = "k8s:refresh.example/widgets", "k8s:/pods"
	current := func() *nativeCatalogSnapshot {
		provider.mu.RLock()
		defer provider.mu.RUnlock()
		return provider.catalogs[connection.ID]
	}
	generation := current().generation
	refresh := func() *nativeCatalogSnapshot {
		expireRefresh(provider, connection.ID)
		_, err := provider.updateNativeCatalog(ctx, connection.ID, client, generation)
		require.NoError(t, err)
		return current()
	}

	start := current()
	require.Equal(t, &resourcev2.TypePresentation{
		CreatedField: resourcev2.FieldPath{"metadata", "creationTimestamp"}, ReadOnlyPaths: serverOwnedPaths, Group: "custom-resources",
		LeavingField: resourcev2.FieldPath{"metadata", "deletionTimestamp"},
	}, presentationOf(t, start.catalog, widgets))
	builtin := presentationOf(t, start.catalog, pods)
	require.Empty(t, builtin.Group)
	require.Equal(t, resourcev2.FieldPath{"status", "phase"}, builtin.StatusField)
	require.Equal(t, &resourcev2.ConditionsHint{
		Path: resourcev2.FieldPath{"status", "conditions"}, Type: "type", Status: "status", Reason: "reason", Message: "message", Time: "lastTransitionTime",
	}, builtin.ConditionsField)

	fixture.mu.Lock()
	fixture.documents["/apis/refresh.example/v1"] = `{"groupVersion":"refresh.example/v1","resources":[{"name":"widgets","kind":"Widget","namespaced":true,"verbs":["get","list"]},{"name":"gadgets","kind":"Gadget","namespaced":true,"verbs":["get","list"]}]}`
	fixture.mu.Unlock()
	generation.hints.observe(watch.Added, definitionObject(t, refreshDefinition("widgets", map[string]string{"v1": "One", "v2": "Two"})))
	generation.hints.observe(watch.Added, definitionObject(t, refreshDefinition("gadgets", map[string]string{"v1": "Gadget"})))
	first := refresh()
	require.Equal(t, []string{"One"}, columnTitles(presentationOf(t, first.catalog, widgets).Columns))
	require.NoError(t, resourcev2.ValidateAuthoredCatalog(first.catalog))

	require.Same(t, first, refresh(), "an unchanged definition must not rebuild the catalog")

	// Only the definitions change: discovery answers as it did.
	generation.hints.observe(watch.Modified, definitionObject(t, refreshDefinition("widgets", map[string]string{"v1": "Renamed", "v2": "Two"})))
	changed := refresh()
	require.NotEqual(t, first.catalog.Revision, changed.catalog.Revision)
	require.Equal(t, []string{"Renamed"}, columnTitles(presentationOf(t, changed.catalog, widgets).Columns))
	for _, typ := range first.catalog.Types {
		if typ.Type != widgets {
			require.Equal(t, typ.Presentation, presentationOf(t, changed.catalog, typ.Type), typ.Type)
		}
	}

	// The server prefers another version: the type reads that version's columns.
	fixture.mu.Lock()
	fixture.documents["/apis"] = strings.Replace(fixture.documents["/apis"], `"preferredVersion":{"groupVersion":"refresh.example/v1","version":"v1"}`, `"preferredVersion":{"groupVersion":"refresh.example/v2","version":"v2"}`, 1)
	fixture.mu.Unlock()
	require.Equal(t, []string{"Two"}, columnTitles(presentationOf(t, refresh().catalog, widgets).Columns))

	generation.hints.observe(watch.Deleted, definitionObject(t, refreshDefinition("widgets", nil)))
	require.Empty(t, presentationOf(t, refresh().catalog, widgets).Columns)
}

// Hand-written shapes of the printer columns common controllers install.
var installedDefinitions = map[string]string{
	"k8s:cert-manager.io/certificates": `{"metadata":{"name":"certificates.cert-manager.io"},"spec":{"group":"cert-manager.io","names":{"plural":"certificates"},"versions":[{"name":"v1","served":true,
		"additionalPrinterColumns":[
		{"name":"Ready","type":"string","jsonPath":".status.conditions[?(@.type == \"Ready\")].status"},
		{"name":"Secret","type":"string","jsonPath":".spec.secretName"},
		{"name":"Issuer","type":"string","jsonPath":".spec.issuerRef.name","priority":1},
		{"name":"Status","type":"string","jsonPath":".status.conditions[?(@.type == \"Ready\")].message","priority":1},
		{"name":"Age","type":"date","jsonPath":".metadata.creationTimestamp","description":"CreationTimestamp is a timestamp representing the server time when this object was created. It is not guaranteed to be set in happens-before order across separate operations. Clients may not set this value. It is represented in RFC3339 form and is in UTC."}],
		"schema":{"openAPIV3Schema":{"properties":{"spec":{"properties":{"secretName":{"type":"string"},"issuerRef":{"properties":{"name":{"type":"string"}}}}},
		"status":{"properties":{"conditions":{"type":"array","items":{"properties":{"type":{"type":"string"},"status":{"type":"string"},"message":{"type":"string"}}}}}}}}}}]}}`,
	"k8s:argoproj.io/applications": `{"metadata":{"name":"applications.argoproj.io"},"spec":{"group":"argoproj.io","names":{"plural":"applications"},"versions":[{"name":"v1alpha1","served":true,
		"additionalPrinterColumns":[
		{"name":"Sync Status","type":"string","jsonPath":".status.sync.status"},
		{"name":"Health Status","type":"string","jsonPath":".status.health.status"},
		{"name":"Revision","type":"string","jsonPath":".status.sync.revision","priority":10},
		{"name":"Project","type":"string","jsonPath":".spec.project","priority":10}],
		"schema":{"openAPIV3Schema":{"properties":{"spec":{"properties":{"project":{"type":"string"}}},
		"status":{"properties":{"health":{"properties":{"status":{"type":"string"}}},"sync":{"properties":{"status":{"type":"string"},"revision":{"type":"string"}}}}}}}}}]}}`,
	"k8s:networking.istio.io/virtualservices": `{"metadata":{"name":"virtualservices.networking.istio.io"},"spec":{"group":"networking.istio.io","names":{"plural":"virtualservices"},"versions":[{"name":"v1","served":true,
		"additionalPrinterColumns":[
		{"name":"Gateways","type":"string","jsonPath":".spec.gateways","description":"The names of gateways and sidecars that should apply these routes"},
		{"name":"Hosts","type":"string","jsonPath":".spec.hosts","description":"The destination hosts to which traffic is being sent"},
		{"name":"Age","type":"date","jsonPath":".metadata.creationTimestamp"}],
		"schema":{"openAPIV3Schema":{"x-kubernetes-preserve-unknown-fields":true}}}]}}`,
}

func TestNativeCatalogPresentationPassesTheAuthorRules(t *testing.T) {
	lists := map[schema.GroupVersion]*metav1.APIResourceList{}
	added := map[schema.GroupVersionResource]bool{}
	add := func(gv schema.GroupVersion, plural, kind string, status bool) {
		if added[gv.WithResource(plural)] {
			return
		}
		added[gv.WithResource(plural)] = true
		list := lists[gv]
		if list == nil {
			list = &metav1.APIResourceList{GroupVersion: gv.String()}
			lists[gv] = list
		}
		list.APIResources = append(list.APIResources, metav1.APIResource{Name: plural, Kind: kind, Namespaced: true, Verbs: metav1.Verbs{"get", "list", "watch", "create", "update", "delete"}})
		if status {
			list.APIResources = append(list.APIResources, metav1.APIResource{Name: plural + "/status", Kind: kind, Namespaced: true, Verbs: metav1.Verbs{"get", "update"}})
		}
	}
	for gvk, typ := range scheme.Scheme.AllKnownTypes() {
		if gvk.Group == "extensions" || gvk.Version == "__internal" || strings.HasSuffix(gvk.Kind, "List") || strings.HasSuffix(gvk.Kind, "Options") {
			continue
		}
		_, status := typ.FieldByName("Status")
		add(gvk.GroupVersion(), strings.ToLower(gvk.Kind)+"s", gvk.Kind, status)
	}
	add(schema.GroupVersion{Group: "apiextensions.k8s.io", Version: "v1"}, "customresourcedefinitions", "CustomResourceDefinition", true)
	add(schema.GroupVersion{Group: "apiregistration.k8s.io", Version: "v1"}, "apiservices", "APIService", true)
	add(schema.GroupVersion{Group: "cert-manager.io", Version: "v1"}, "certificates", "Certificate", true)
	add(schema.GroupVersion{Group: "argoproj.io", Version: "v1alpha1"}, "applications", "Application", false)
	add(schema.GroupVersion{Group: "networking.istio.io", Version: "v1"}, "virtualservices", "VirtualService", false)
	read := nativeDiscovery{}
	for _, list := range lists {
		read.lists = append(read.lists, list)
	}
	bindings, err := buildNativeTypes(t.Context(), read)
	require.NoError(t, err)
	hints := &nativeCRDHints{}
	for _, definition := range installedDefinitions {
		hints.observe(watch.Added, definitionObject(t, definition))
	}
	hints.apply(bindings)
	snapshot, err := refreshTestProvider().assembleNativeCatalog(t.Context(), "route", bindings, nil, nativeTestAny())
	require.NoError(t, err)
	require.NoError(t, resourcev2.ValidateAuthoredCatalog(snapshot.catalog))

	withStatus := append([]resourcev2.FieldPath{{"status"}}, serverOwnedPaths...)
	builtins, statuses := 0, 0
	for token, binding := range snapshot.bindings {
		presentation := presentationOf(t, snapshot.catalog, token)
		require.NotNil(t, presentation, token)
		require.NoError(t, presentation.Validate(), token)
		if nativeBuiltinGroup(binding.GVR.Group) {
			builtins++
			require.Empty(t, presentation.Group, token)
			require.Empty(t, presentation.Columns, token)
			// A status is the server's only where a subresource of its own writes it.
			want := serverOwnedPaths
			if _, ok := binding.Subresources["status"]; ok {
				want = withStatus
				statuses++
			}
			require.ElementsMatch(t, want, presentation.ReadOnlyPaths, token)
		}
	}
	require.Greater(t, builtins, 60)
	require.Greater(t, statuses, 20)
	require.Less(t, statuses, builtins)
	require.ElementsMatch(t, withStatus, presentationOf(t, snapshot.catalog, "k8s:/pods").ReadOnlyPaths)
	require.ElementsMatch(t, serverOwnedPaths, presentationOf(t, snapshot.catalog, "k8s:/configmaps").ReadOnlyPaths)
	require.ElementsMatch(t, withStatus, presentationOf(t, snapshot.catalog, "k8s:cert-manager.io/certificates").ReadOnlyPaths)

	certificate := presentationOf(t, snapshot.catalog, "k8s:cert-manager.io/certificates")
	require.Equal(t, []string{"Age", "Issuer"}, columnTitles(certificate.Columns))
	require.Equal(t, resourcev2.CellKindAge, certificate.Columns[0].Cell)
	require.NotNil(t, certificate.ConditionsField)
	require.Len(t, certificate.StatusConditions, 2)
	require.Empty(t, certificate.StatusField)
	require.Equal(t, []string{"Sync Status", "Health Status", "Revision", "Project"}, columnTitles(presentationOf(t, snapshot.catalog, "k8s:argoproj.io/applications").Columns))
	// Its schema describes nothing under spec, so only what the server itself declares is read.
	require.Equal(t, []string{"Age"}, columnTitles(presentationOf(t, snapshot.catalog, "k8s:networking.istio.io/virtualservices").Columns))
}

// The status word of a custom resource with conditions is its Ready condition's, else its Available condition's.
func TestNativeCustomPresentationReadsStatusFromConditions(t *testing.T) {
	custom := nativeType{
		GVR:        schema.GroupVersionResource{Group: "example.com", Version: "v1", Resource: "widgets"},
		Definition: &nativeDefinitionHints{Conditions: nativeBuiltinConditions, Phase: true},
	}
	presentation := nativeTypePresentation(custom)
	require.Equal(t, []resourcev2.StatusCondition{
		{Type: "Ready", True: "Ready", False: "Not ready"},
		{Type: "Available", True: "Available", False: "Unavailable"},
	}, presentation.StatusConditions)
	require.Equal(t, map[string]string{
		"Ready": resourcev2.StatusRoleHealthy, "Not ready": resourcev2.StatusRoleAttention,
		"Available": resourcev2.StatusRoleHealthy, "Unavailable": resourcev2.StatusRoleAttention,
	}, presentation.StatusRoles)
	require.Equal(t, resourcev2.FieldPath{"status", "phase"}, presentation.StatusField, "the phase stands where no condition gives a word")

	custom.Definition = &nativeDefinitionHints{Phase: true}
	require.Empty(t, nativeTypePresentation(custom).StatusConditions, "a type with no conditions has no condition to read")
	pods := nativeType{GVR: schema.GroupVersionResource{Version: "v1", Resource: "pods"}}
	require.Empty(t, nativeTypePresentation(pods).StatusConditions, "a finished Pod is not ready, and its phase says it succeeded")
}

// The room presentations take is measured by nativeCostOf. A room that is one short of what a presentation takes of a frame, in any of the three bounds, must not take it.
func TestNativePresentationCostCoversTheStatusWords(t *testing.T) {
	const widgets = "k8s:example.com/widgets"
	bindings, err := buildNativeTypes(t.Context(), nativeDiscovery{lists: []*metav1.APIResourceList{{GroupVersion: "example.com/v1", APIResources: []metav1.APIResource{
		{Name: "widgets", Kind: "Widget", Namespaced: true, Verbs: metav1.Verbs{"get", "list", "watch"}},
	}}}})
	require.NoError(t, err)
	binding := bindings[widgets]
	binding.Definition = &nativeDefinitionHints{Conditions: nativeBuiltinConditions}
	bindings[widgets] = binding
	snapshot, err := refreshTestProvider().assembleNativeCatalog(t.Context(), "route", bindings, nil, nativeTestAny())
	require.NoError(t, err)
	presentation := presentationOf(t, snapshot.catalog, widgets)
	require.NotEmpty(t, presentation.StatusConditions)
	// The host draws a custom resource's pages: it is told where the time is at which one was asked to go.
	require.Equal(t, resourcev2.FieldPath{"metadata", "deletionTimestamp"}, presentation.LeavingField)
	require.Empty(t, nativeTypePresentation(nativeType{GVR: schema.GroupVersionResource{Version: "v1", Resource: "pods"}}).LeavingField, "a built-in kind's pages are the plugin's own")
	encoded, err := resourcev2.ToProtoCatalog(snapshot.catalog)
	require.NoError(t, err)
	var message *resourcepb.TypePresentation
	for _, typ := range encoded.GetTypes() {
		if typ.GetType() == widgets {
			message = typ.GetPresentation()
		}
	}
	require.NotNil(t, message)
	var taken nativePresentationCost
	taken.count(message.ProtoReflect())
	taken.bytes = proto.Size(message)

	const plenty = 1 << 30
	for name, room := range map[string]nativePresentationCost{
		"messages": {nodes: taken.nodes - 1, fields: plenty, bytes: plenty},
		"fields":   {nodes: plenty, fields: taken.fields - 1, bytes: plenty},
		"bytes":    {nodes: plenty, fields: plenty, bytes: taken.bytes - 1},
	} {
		require.False(t, room.take(nativeCostOf(presentation)), "%s: %+v takes %+v", name, taken, nativeCostOf(presentation))
	}
}

// The host draws what the plugin has no page for, a built-in kind too: it is told where such a type says that it is leaving. A kind with a page of the plugin's own says it there.
func TestABuiltInKindWithoutAPageSaysWhenItWasAskedToGo(t *testing.T) {
	leaving := func(group, resource string) resourcev2.FieldPath {
		return nativeTypePresentation(nativeType{GVR: schema.GroupVersionResource{Group: group, Version: "v1", Resource: resource}}).LeavingField
	}
	want := resourcev2.FieldPath{"metadata", "deletionTimestamp"}
	for _, unpaged := range [][2]string{{"", "podtemplates"}, {"apps", "controllerrevisions"}, {"resource.k8s.io", "resourceclaims"}, {"apiextensions.k8s.io", "customresourcedefinitions"}} {
		require.Equal(t, want, leaving(unpaged[0], unpaged[1]), unpaged[1])
	}
	for _, paged := range [][2]string{{"", "pods"}, {"apps", "deployments"}, {"", "configmaps"}} {
		require.Empty(t, leaving(paged[0], paged[1]), paged[1])
	}
}

// A definition cannot speak for a type of a built-in group: those read the plugin's own table.
func TestNativeBuiltinPresentationIgnoresDefinitions(t *testing.T) {
	binding := nativeType{
		GVR:        schema.GroupVersionResource{Group: "networking.k8s.io", Version: "v1", Resource: "ingresses"},
		Definition: &nativeDefinitionHints{Columns: []resourcev2.ColumnHint{{ID: "/spec/a", Title: "A", Path: resourcev2.FieldPath{"spec", "a"}, Cell: resourcev2.CellKindText}}, Phase: true},
	}
	presentation := nativeTypePresentation(binding)
	require.NotNil(t, presentation)
	require.Empty(t, presentation.Columns)
	require.Empty(t, presentation.StatusField)
	require.Empty(t, presentation.Group)
}

// The hints of all types together are bounded, so that no cluster's definitions make a catalog the transport refuses.
func TestNativeCatalogPresentationIsBudgetedAcrossTypes(t *testing.T) {
	const definitions = 2000
	list := &metav1.APIResourceList{GroupVersion: "example.com/v1"}
	hints := &nativeCRDHints{}
	var columns, properties []string
	for i := range 32 {
		path := fmt.Sprintf(".spec.c%d%s", i, strings.Repeat(".a", 14))
		columns = append(columns, fmt.Sprintf(`{"name":"c%d","type":"string","jsonPath":%q}`, i, path))
		properties = append(properties, fmt.Sprintf(`"c%d":%s{"type":"string"}%s`, i, strings.Repeat(`{"properties":{"a":`, 14), strings.Repeat(`}}`, 14)))
	}
	definition := fmt.Sprintf(`{"name":"v1","served":true,"additionalPrinterColumns":[%s],"schema":{"openAPIV3Schema":{"properties":{"spec":{"properties":{%s}}}}}}`,
		strings.Join(columns, ","), strings.Join(properties, ","))
	template := definitionObject(t, `{"metadata":{"name":"x"},"spec":{"versions":[`+definition+`]}}`)
	for i := range definitions {
		plural := fmt.Sprintf("widgets%04d", i)
		list.APIResources = append(list.APIResources, metav1.APIResource{Name: plural, Kind: fmt.Sprintf("Widget%04d", i), Namespaced: true, Verbs: metav1.Verbs{"get", "list", "watch", "create", "update", "delete"}})
		object := template.DeepCopy()
		object.SetName(plural + ".example.com")
		hints.observe(watch.Added, object)
	}
	core := &metav1.APIResourceList{GroupVersion: "v1", APIResources: []metav1.APIResource{{Name: "pods", Kind: "Pod", Namespaced: true, Verbs: metav1.Verbs{"get", "list", "watch"}}}}
	bindings, err := buildNativeTypes(t.Context(), nativeDiscovery{lists: []*metav1.APIResourceList{core, list}})
	require.NoError(t, err)
	hints.apply(bindings)
	snapshot, err := refreshTestProvider().assembleNativeCatalog(t.Context(), "route", bindings, nil, nativeTestAny())
	require.NoError(t, err)

	encoded, err := resourcev2.ToProtoCatalog(snapshot.catalog)
	require.NoError(t, err)
	response := &resourcepb.Response{Version: contract.ResourceWire, Result: &resourcepb.Response_Catalog{Catalog: encoded}}
	data, err := proto.Marshal(response)
	require.NoError(t, err)
	require.NoError(t, resourceplugin.ValidateWire(data, response.ProtoReflect().Descriptor()))

	require.NotNil(t, presentationOf(t, snapshot.catalog, "k8s:/pods").ConditionsField, "a built-in type keeps its hints")
	hinted := 0
	for i := range definitions {
		presentation := presentationOf(t, snapshot.catalog, fmt.Sprintf("k8s:example.com/widgets%04d", i))
		require.NotNil(t, presentation, i)
		require.Equal(t, "custom-resources", presentation.Group, i)
		if len(presentation.Columns) != 0 {
			require.Equal(t, i, hinted, "the types with hints are the first by name")
			hinted++
		}
	}
	require.Greater(t, hinted, 100)
	require.Less(t, hinted, definitions)
}

// What the frame has no room for, it loses in this order: the hints first, so that every type that can be listed keeps the grouping word the sidebar lists it by, and every
// type that can be edited keeps what the server owns.
func TestNativeCatalogPresentationDropsHintsBeforeGroupsAndProtections(t *testing.T) {
	editable := metav1.Verbs{"get", "list", "watch", "update"}
	custom := &metav1.APIResourceList{GroupVersion: "example.com/v1", APIResources: []metav1.APIResource{
		{Name: "alphas", Kind: "Alpha", Namespaced: true, Verbs: editable},
		{Name: "alphas/status", Kind: "Alpha", Namespaced: true, Verbs: metav1.Verbs{"get", "update"}},
		{Name: "betas", Kind: "Beta", Namespaced: true, Verbs: editable},
		{Name: "gammas", Kind: "Gamma", Namespaced: true, Verbs: metav1.Verbs{"get", "list", "watch"}},
	}}
	core := &metav1.APIResourceList{GroupVersion: "v1", APIResources: []metav1.APIResource{{Name: "pods", Kind: "Pod", Namespaced: true, Verbs: editable}}}
	bindings, err := buildNativeTypes(t.Context(), nativeDiscovery{lists: []*metav1.APIResourceList{core, custom}})
	require.NoError(t, err)
	var floor, everything nativePresentationCost
	add := func(total *nativePresentationCost, presentation *resourcev2.TypePresentation) {
		cost := nativeCostOf(presentation)
		total.nodes, total.fields, total.bytes = total.nodes+cost.nodes, total.fields+cost.fields, total.bytes+cost.bytes
	}
	for token, binding := range bindings {
		if !nativeBuiltinGroup(binding.GVR.Group) {
			binding.Definition = &nativeDefinitionHints{Conditions: nativeBuiltinConditions, Phase: true}
			bindings[token] = binding
		}
		full := nativeTypePresentation(binding)
		add(&everything, full)
		least := &resourcev2.TypePresentation{Group: full.Group}
		if verbSliceContains(binding.API.Verbs, "update") {
			least.ReadOnlyPaths = full.ReadOnlyPaths
		}
		add(&floor, least)
	}
	kept := func(t *testing.T, presentations map[string]*resourcev2.TypePresentation) {
		t.Helper()
		for token, binding := range bindings {
			presentation := presentations[token]
			require.NotNil(t, presentation, token)
			if !nativeBuiltinGroup(binding.GVR.Group) {
				require.Equal(t, nativeCustomResourcesGroup, presentation.Group, token)
			}
			if verbSliceContains(binding.API.Verbs, "update") {
				require.Equal(t, nativeTypePresentation(binding).ReadOnlyPaths, presentation.ReadOnlyPaths, token)
			}
		}
	}

	// Room for the least every type needs, and no more: no hint is taken.
	presentations, left := nativeCatalogPresentations(bindings, floor)
	kept(t, presentations)
	require.Equal(t, len(bindings), left)
	for token, presentation := range presentations {
		require.Empty(t, presentation.CreatedField, token)
		require.Empty(t, presentation.ConditionsField, token)
	}

	// One message short of everything: the last type by name loses hints, and nothing else.
	presentations, left = nativeCatalogPresentations(bindings, nativePresentationCost{nodes: everything.nodes - 1, fields: everything.fields, bytes: everything.bytes})
	kept(t, presentations)
	require.Equal(t, 1, left)
	require.Nil(t, presentations["k8s:example.com/gammas"].ConditionsField)
	require.NotNil(t, presentations["k8s:example.com/betas"].ConditionsField)
	require.NotNil(t, presentations["k8s:/pods"].ConditionsField)
}

// A host edits a type from what its presentation says the server owns: a type the frame has no room to say that of offers no update.
func TestNativeCatalogOffersNoUpdateItCannotProtect(t *testing.T) {
	const definitions = 4000
	list := &metav1.APIResourceList{GroupVersion: "example.com/v1"}
	for i := range definitions {
		plural := fmt.Sprintf("widgets%04d", i)
		kind := fmt.Sprintf("Widget%04d", i)
		list.APIResources = append(list.APIResources,
			metav1.APIResource{Name: plural, Kind: kind, Namespaced: true, Verbs: metav1.Verbs{"get", "list", "watch", "create", "update", "delete"}},
			metav1.APIResource{Name: plural + "/status", Kind: kind, Namespaced: true, Verbs: metav1.Verbs{"get", "update"}})
	}
	core := &metav1.APIResourceList{GroupVersion: "v1", APIResources: []metav1.APIResource{{Name: "pods", Kind: "Pod", Namespaced: true, Verbs: metav1.Verbs{"get", "list", "watch", "update"}}}}
	bindings, err := buildNativeTypes(t.Context(), nativeDiscovery{lists: []*metav1.APIResourceList{core, list}})
	require.NoError(t, err)
	snapshot, err := refreshTestProvider().assembleNativeCatalog(t.Context(), "route", bindings, nil, nativeTestAny())
	require.NoError(t, err)
	require.NoError(t, resourcev2.ValidateCatalog(snapshot.catalog))

	protected, unprotected := 0, 0
	for _, typ := range snapshot.catalog.Types {
		binding, native := snapshot.bindings[typ.Type]
		if !native {
			continue
		}
		offers := func(operation resourcev2.Operation) bool {
			return slices.ContainsFunc(typ.Capabilities, func(capability resourcev2.Capability) bool { return capability.Operation == operation })
		}
		held := typ.Presentation != nil && len(typ.Presentation.ReadOnlyPaths) != 0
		require.Equal(t, held, offers(resourcev2.OperationMutationUpdate), typ.Type)
		require.Equal(t, typ.Capabilities, binding.Descriptor.Capabilities, typ.Type)
		if !nativeBuiltinGroup(binding.GVR.Group) {
			require.True(t, offers(resourcev2.OperationDelete), "only the update is withheld: %s", typ.Type)
		}
		if held {
			protected++
		} else {
			unprotected++
		}
	}
	require.Positive(t, protected)
	require.Positive(t, unprotected, "the frame must be short of room for the test to say anything")
	require.NotNil(t, presentationOf(t, snapshot.catalog, "k8s:/pods").ReadOnlyPaths, "a built-in type is protected first")
}

// The room presentations may take is what the catalog leaves of a frame, so that they are never why a catalog cannot be read. The kinds are read-only: 6,000 of them leave a
// catalog that the frame holds, with little room to spare.
func TestNativeCatalogPresentationFitsBesideALargeCatalog(t *testing.T) {
	const definitions = 6000
	list := &metav1.APIResourceList{GroupVersion: "example.com/v1"}
	hints := &nativeCRDHints{}
	template := definitionObject(t, `{"metadata":{"name":"x"},"spec":{"versions":[{"name":"v1","served":true,"additionalPrinterColumns":[{"name":"N","type":"string","jsonPath":".metadata.name"}]}]}}`)
	for i := range definitions {
		plural := fmt.Sprintf("widgets%04d", i)
		list.APIResources = append(list.APIResources, metav1.APIResource{Name: plural, Kind: fmt.Sprintf("Widget%04d", i), Namespaced: true, Verbs: metav1.Verbs{"get", "list", "watch"}})
		template.SetName(plural + ".example.com")
		hints.observe(watch.Added, template)
	}
	core := &metav1.APIResourceList{GroupVersion: "v1", APIResources: []metav1.APIResource{{Name: "pods", Kind: "Pod", Namespaced: true, Verbs: metav1.Verbs{"get", "list", "watch"}}}}
	bindings, err := buildNativeTypes(t.Context(), nativeDiscovery{lists: []*metav1.APIResourceList{core, list}})
	require.NoError(t, err)
	hints.apply(bindings)
	provider := refreshTestProvider()
	observed, logs := observer.New(zap.WarnLevel)
	provider.logger = zap.New(observed).Sugar()
	snapshot, err := provider.assembleNativeCatalog(t.Context(), "route", bindings, nil, nativeTestAny())
	require.NoError(t, err)

	encoded, err := resourcev2.ToProtoCatalog(snapshot.catalog)
	require.NoError(t, err)
	response := &resourcepb.Response{Version: contract.ResourceWire, Result: &resourcepb.Response_Catalog{Catalog: encoded}}
	data, err := proto.Marshal(response)
	require.NoError(t, err)
	require.NoError(t, resourceplugin.ValidateWire(data, response.ProtoReflect().Descriptor()))
	_, err = resourcev2.FromProtoCatalog(encoded)
	require.NoError(t, err)

	without, grouped := 0, 0
	for token, binding := range snapshot.bindings {
		presentation := presentationOf(t, snapshot.catalog, token)
		require.Equal(t, presentation, binding.Descriptor.Presentation, token)
		if presentation != nil && presentation.Group != "" {
			grouped++
		}
		if !reflect.DeepEqual(presentation, nativeTypePresentation(binding)) {
			without++
		}
	}
	// How many types the frame has room for depends on what the catalog takes of it, so the test asks that what is left takes no further group, not for a number of them.
	remaining := nativeCatalogRoom(snapshot.catalog)
	require.GreaterOrEqual(t, remaining.nodes, 0)
	require.False(t, remaining.take(nativeCostOf(&resourcev2.TypePresentation{Group: nativeCustomResourcesGroup})), "the room that is left is used")
	// Nine of ten of these types have their group: the frame has no message left for the rest. A type that took its base with it got one of ten.
	require.Greater(t, grouped, 5000)
	require.Less(t, grouped, definitions)
	entries := logs.FilterMessageSnippet("presentation").All()
	require.Len(t, entries, 1)
	require.EqualValues(t, without, entries[0].ContextMap()["types"])
}

func definitionWatchClient(t *testing.T, handler http.HandlerFunc) *clients.ClientSet {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	client, err := dynamic.NewForConfig(&rest.Config{Host: server.URL})
	require.NoError(t, err)
	return &clients.ClientSet{DynamicClient: client}
}

// The definitions are read by the watch the catalog already keeps, whole, and a change is read before it is signalled.
func TestNativeDefinitionWatchReadsWholeDefinitions(t *testing.T) {
	ctx, stop := context.WithTimeout(t.Context(), 5*time.Second)
	defer stop()
	requests := make(chan *http.Request, 4)
	event, err := json.Marshal(map[string]any{"type": "ADDED", "object": definitionObject(t, refreshDefinition("widgets", map[string]string{"v1": "One"})).Object})
	require.NoError(t, err)
	end, err := json.Marshal(map[string]any{"type": "BOOKMARK", "object": definitionBookmark("7", true).Object})
	require.NoError(t, err)
	client := definitionWatchClient(t, func(w http.ResponseWriter, r *http.Request) {
		requests <- r.Clone(context.Background())
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(append(append(append(event, '\n'), end...), '\n'))
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	})
	hints := &nativeCRDHints{}
	signals := make(chan int)
	var watches sync.WaitGroup
	watchCtx, cancel := context.WithCancel(ctx)
	defer func() { cancel(); watches.Wait() }()
	watchNativeRegistrations(watchCtx, &watches, client, hints, func(bool) {
		select {
		case signals <- hints.size():
		case <-watchCtx.Done():
		}
	})
	// The first signal covers the gap before the watch opened, the second is the definition's and the third the completed snapshot's.
	receiveNativeCatalogWatch(t, ctx, signals)
	require.Zero(t, receiveNativeCatalogWatch(t, ctx, signals))
	require.Equal(t, 1, receiveNativeCatalogWatch(t, ctx, signals))
	request := receiveNativeCatalogWatch(t, ctx, requests)
	require.Equal(t, "/apis/apiextensions.k8s.io/v1/customresourcedefinitions", request.URL.Path)
	require.Equal(t, "true", request.URL.Query().Get("watch"))
	require.NotContains(t, request.Header.Get("Accept"), "PartialObjectMetadata")
	require.Equal(t, "true", request.URL.Query().Get("sendInitialEvents"))
}

func TestNativeDefinitionWatchDeniedGivesNoHints(t *testing.T) {
	ctx, stop := context.WithTimeout(t.Context(), 5*time.Second)
	defer stop()
	requests := make(chan struct{}, 4)
	client := definitionWatchClient(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Forbidden","code":403}`))
		requests <- struct{}{}
	})
	hints := &nativeCRDHints{}
	var watches sync.WaitGroup
	watchCtx, cancel := context.WithCancel(ctx)
	signals := 0
	watchNativeRegistrations(watchCtx, &watches, client, hints, func(bool) { signals++ })
	receiveNativeCatalogWatch(t, ctx, requests)
	cancel()
	watches.Wait()
	require.Zero(t, signals)
	require.Zero(t, hints.size())
}

func TestNativeConditionsWithNoStatusAreSaidSo(t *testing.T) {
	read := func(members map[string]any) *resourcev2.ConditionsHint {
		_, hint := newNativeSchema(map[string]any{"type": "object", "properties": map[string]any{"status": map[string]any{"type": "object", "properties": map[string]any{
			"conditions": map[string]any{"type": "array", "items": map[string]any{"type": "object", "properties": members}},
		}}}}).status()
		return hint
	}
	word := map[string]any{"type": "string"}
	hint := read(map[string]any{"type": word, "message": word, "lastTransitionTime": word})
	require.NotNil(t, hint)
	require.True(t, hint.WithoutStatus)
	require.Empty(t, hint.Status)
	require.Nil(t, read(map[string]any{"type": word, "message": word, "status": map[string]any{"type": "object"}}), "a status that cannot be drawn is not none")
	require.Nil(t, read(map[string]any{"type": word}), "a name alone says nothing")
	require.Nil(t, read(map[string]any{"type": word, "message": word, "status": map[string]any{"type": "string", "format": "byte"}}), "a status that is withheld is not none")

	free := func(keyword string, value any) *resourcev2.ConditionsHint {
		item := map[string]any{"type": "object", "properties": map[string]any{"type": word, "message": word}, keyword: value}
		_, hint := newNativeSchema(map[string]any{"type": "object", "properties": map[string]any{"status": map[string]any{"type": "object", "properties": map[string]any{
			"conditions": map[string]any{"type": "array", "items": item},
		}}}}).status()
		return hint
	}
	require.Nil(t, free("x-kubernetes-preserve-unknown-fields", true), "an item that keeps unknown fields may hold a status")
	require.Nil(t, free("allOf", []any{map[string]any{"properties": map[string]any{"status": map[string]any{"type": "string"}}}}), "a branch declares it")

	custom := nativeType{GVR: schema.GroupVersionResource{Group: "example.com", Version: "v1", Resource: "widgets"}, Definition: &nativeDefinitionHints{Conditions: hint}}
	require.Empty(t, nativeTypePresentation(custom).StatusConditions)
}

func TestNativeArgoApplicationsDrawTheirSyncAndHealthAsStatuses(t *testing.T) {
	columns := []resourcev2.ColumnHint{
		{ID: "sync", Title: "Sync Status", Path: resourcev2.FieldPath{"status", "sync", "status"}, Cell: resourcev2.CellKindText},
		{ID: "health", Title: "Health Status", Path: resourcev2.FieldPath{"status", "health", "status"}, Cell: resourcev2.CellKindText},
	}
	application := nativeType{GVR: schema.GroupVersionResource{Group: "argoproj.io", Version: "v1alpha1", Resource: "applications"}, Definition: &nativeDefinitionHints{Columns: columns}}
	presentation := nativeTypePresentation(application)
	require.Equal(t, resourcev2.CellKindStatus, presentation.Columns[0].Cell)
	require.Equal(t, resourcev2.CellKindStatus, presentation.Columns[1].Cell)
	require.Equal(t, resourcev2.FieldPath{"status", "health", "status"}, presentation.StatusField)
	require.Equal(t, resourcev2.StatusRoleError, presentation.StatusRoles["Degraded"])
	require.Equal(t, resourcev2.StatusRoleAttention, presentation.StatusRoles["OutOfSync"])
	require.Equal(t, resourcev2.CellKindText, columns[0].Cell, "the definition's columns are as they were read")
	require.NoError(t, presentation.Validate())
}

func TestNativeColumnsOfEncodedBytesAreLeftOut(t *testing.T) {
	for _, format := range []string{"byte", "binary", "password"} {
		_, kept := nativePrinterColumn(map[string]any{"name": "Bundle", "type": "string", "format": format, "jsonPath": ".spec.bundle"})
		require.False(t, kept, format)
	}
}
