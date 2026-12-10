package resource

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/plugin/resource/resourcers"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	kubejson "k8s.io/apimachinery/pkg/util/json"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/rest"
)

const nativeApplyTestObject = `{
  "apiVersion":"placeholder", "kind":"placeholder",
  "metadata":{
    "name":"reviewed", "uid":"exact-uid", "resourceVersion":"opaque-002",
    "generation":3, "creationTimestamp":"2026-11-01T00:00:00Z",
    "labels":{"owned":"keep", "remove":"owned", "peer":"keep"},
    "managedFields":[{"apiVersion":"placeholder", "fieldsType":"FieldsV1", "operation":"Apply", "manager":"omniview-manifest-editor",
      "fieldsV1":{"f:metadata":{"f:labels":{"f:owned":{},"f:remove":{}}},
        "f:spec":{"f:keyed":{"k:{\"name\":\"worker\"}":{".":{},"f:name":{},"f:enabled":{}}}, "f:set":{"v:\"owned\"":{}}}}}]
  },
  "spec":{
    "count":9007199254740992,
    "keyed":[{"name":"worker", "enabled":true, "message":"before", "unrelated":"peer"},{"name":"sidecar","message":"keep"}],
    "set":["owned","peer"],
    "atomic":{"unchanged":"kept as a unit", "message":"before"},
    "granular":{"unchanged":"not owned", "message":"before"}
  },
  "status":{"phase":"Ready"}
}`

func nativeApplyTestSchema(gvk schema.GroupVersionKind, relationship string) string {
	return fmt.Sprintf(`{"openapi":"3.0.0","components":{"schemas":{"fixture.Object":{
  "x-kubernetes-group-version-kind":[{"group":%q,"version":%q,"kind":%q}],
  "type":"object","properties":{
    "apiVersion":{"type":"string"},"kind":{"type":"string"},
    "metadata":{"type":"object","properties":{"labels":{"type":"object","additionalProperties":{"type":"string"}}}},
    "spec":{"type":"object","properties":{
      "count":{"type":"integer","format":"int64"},
      "wide":{"type":"number"},
      "retained":{"type":"number"},
      "limitLow":{"type":"integer","format":"int64"},
      "atomicNumbers":{"type":"object","x-kubernetes-map-type":"atomic","additionalProperties":{"type":"number"}},
      "numericSet":{"type":"array","x-kubernetes-list-type":"set","items":{"type":"integer"}},
      "numericKeyed":{"type":"array","x-kubernetes-list-type":"map","x-kubernetes-list-map-keys":["number"],"items":{"type":"object","properties":{"number":{"type":"integer"}}}},
      "entries":{"type":"object","additionalProperties":{"type":"object","additionalProperties":{"type":"string"}}},
      "settings":{"type":"object","nullable":true,"properties":{"mode":{"type":"string"},"peer":{"type":"string"}}},
      "keyed":{"type":"array","x-kubernetes-list-type":"map","x-kubernetes-list-map-keys":["name"],"items":{"type":"object","properties":{
        "name":{"type":"string"},"message":{"type":"string"},"enabled":{"type":"boolean"},"unrelated":{"type":"string"}}}},
      "set":{"type":"array","x-kubernetes-list-type":"set","items":{"type":"string"}},
      "atomic":{"type":"object","x-kubernetes-map-type":"atomic","additionalProperties":{"type":"string"}},
      "granular":{"type":"object","x-kubernetes-map-type":%q,"additionalProperties":{"type":"string"}}
    }}
  }
}}}}`, gvk.Group, gvk.Version, gvk.Kind, relationship)
}

func nativeApplyTestClient(t *testing.T, config *rest.Config, httpClient *http.Client) *clients.ClientSet {
	t.Helper()
	dynamicClient, err := dynamic.NewForConfigAndClient(config, httpClient)
	require.NoError(t, err)
	discoveryClient, err := discovery.NewDiscoveryClientForConfigAndClient(config, httpClient)
	require.NoError(t, err)
	return &clients.ClientSet{DynamicClient: dynamicClient, DiscoveryClient: discoveryClient, RESTConfig: config, HTTPClient: httpClient}
}

func nativeApplyTestRequest(t *testing.T, gvr schema.GroupVersionResource, object, draft *unstructured.Unstructured) resourcev2.ApplyRequest {
	t.Helper()
	input, err := resourcev2.ValueFromNative(draft.Object)
	require.NoError(t, err)
	scope := []resourcev2.ScopeEntry{}
	if namespace := object.GetNamespace(); namespace != "" {
		scope = append(scope, resourcev2.ScopeEntry{Dimension: "namespace", Value: namespace})
	}
	rep := nativeRepresentationVersion + "/" + gvr.GroupVersion().String()
	return resourcev2.ApplyRequest{
		Mode: resourcev2.ApplyPreview, Route: resourcev2.AccessRoute{Connection: "apply-test"},
		Reference: resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{
			Provider: "kubernetes", Authority: "apply-test-authority",
			Type: "k8s:" + gvr.Group + "/" + gvr.Resource, ID: object.GetName(), Scope: scope,
		}, Incarnation: nativeOptionalToken(string(object.GetUID()))},
		ExpectedRevision: object.GetResourceVersion(), Representation: resourcev2.Representation{ID: rep, Revision: rep}, Input: input,
	}
}

func nativeApplyTestBinding(gvr schema.GroupVersionResource, kind string, namespaced bool) nativeType {
	api := metav1.APIResource{Name: gvr.Resource, Kind: kind, Namespaced: namespaced, Verbs: metav1.Verbs{"get", "patch"}}
	id := nativeRepresentationVersion + "/" + gvr.GroupVersion().String()
	return nativeType{GVR: gvr, API: api, Descriptor: resourcev2.ResourceType{
		Type: "k8s:" + gvr.Group + "/" + gvr.Resource, DisplayName: kind,
		Representations: []resourcev2.Representation{{ID: id, Revision: id}},
	}}
}

type nativeApplyTestPatch struct {
	contentType string
	query       url.Values
	body        []byte
}

const (
	nativeApplyTestAbsent int32 = iota
	nativeApplyTestLocal
	nativeApplyTestRemote
	nativeApplyTestDenied
	nativeApplyTestUnqualifiedNotFound
	nativeApplyTestUnavailable
)

type nativeApplyTestFixture struct {
	binding      nativeType
	client       *clients.ClientSet
	request      resourcev2.ApplyRequest
	patches      chan nativeApplyTestPatch
	requests     atomic.Int32
	registration atomic.Int32
	atomicMap    atomic.Bool
	schemaDown   atomic.Bool
	live         atomic.Pointer[unstructured.Unstructured]
	prediction   atomic.Pointer[unstructured.Unstructured]
}

func newNativeApplyTestFixture(t *testing.T, gvr schema.GroupVersionResource, kind, namespace string) *nativeApplyTestFixture {
	t.Helper()
	gvk := gvr.GroupVersion().WithKind(kind)
	live := &unstructured.Unstructured{}
	data := strings.ReplaceAll(nativeApplyTestObject, `"placeholder"`, `"`+gvk.GroupVersion().String()+`"`)
	require.NoError(t, kubejson.Unmarshal([]byte(data), &live.Object))
	live.SetKind(kind)
	live.SetNamespace(namespace)
	draft := live.DeepCopy()
	metadata := draft.Object["metadata"].(map[string]any)
	metadata["creationTimestamp"] = "ignored"
	metadata["generation"] = uint64(1 << 63)
	metadata["managedFields"] = "ignored draft ownership"
	metadata["labels"] = map[string]any{"owned": "keep"}
	draft.Object["status"] = "ignored"
	spec := draft.Object["spec"].(map[string]any)
	spec["count"] = int64(9007199254740993)
	spec["keyed"] = []any{map[string]any{"name": "worker", "enabled": true, "message": "after", "unrelated": "peer"}}
	spec["set"] = []any{"peer", "new", "owned"}
	spec["atomic"].(map[string]any)["message"] = "after"
	spec["granular"].(map[string]any)["message"] = "after"

	binding := nativeApplyTestBinding(gvr, kind, namespace != "")
	fixture := &nativeApplyTestFixture{binding: binding, request: nativeApplyTestRequest(t, gvr, live, draft), patches: make(chan nativeApplyTestPatch, 8)}
	fixture.live.Store(live)
	if gvr.Group == "" {
		fixture.registration.Store(nativeApplyTestLocal)
	}
	if namespace != "" && gvr.Group != "" {
		// The alternate representation is not the native preferred GVR, nor
		// does the preferred GVR have the patch capability.
		fixture.binding.GVR.Version = "v2"
		fixture.binding.API.Verbs = metav1.Verbs{"get"}
		fixture.binding.Served = map[string]nativeServedType{
			gvr.GroupVersion().String():                 {GVR: gvr, API: binding.API},
			fixture.binding.GVR.GroupVersion().String(): {GVR: fixture.binding.GVR, API: fixture.binding.API},
		}
	}

	apiPath := "/api/" + gvr.Version
	if gvr.Group != "" {
		apiPath = "/apis/" + gvr.Group + "/" + gvr.Version
	}
	objectPath := "/proxy" + apiPath
	if namespace != "" {
		objectPath += "/namespaces/" + namespace
	}
	objectPath += "/" + gvr.Resource + "/" + live.GetName()
	serviceVersion := gvr.Version
	if gvr.Group == "" {
		serviceVersion = "v1"
	}
	serviceName := serviceVersion + "." + gvr.Group
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fixture.requests.Add(1)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/proxy/apis/apiregistration.k8s.io/v1/apiservices/"+serviceName:
			switch fixture.registration.Load() {
			case nativeApplyTestAbsent:
				w.WriteHeader(http.StatusNotFound)
				_, _ = fmt.Fprintf(w, `{"apiVersion":"v1","kind":"Status","status":"Failure","code":404,"reason":"NotFound","details":{"name":%q,"group":"apiregistration.k8s.io","kind":"apiservices"}}`, serviceName)
			case nativeApplyTestDenied:
				w.WriteHeader(http.StatusForbidden)
				_, _ = io.WriteString(w, `{"apiVersion":"v1","kind":"Status","status":"Failure","code":403,"reason":"Forbidden"}`)
			case nativeApplyTestLocal:
				_, _ = fmt.Fprintf(w, `{"apiVersion":"apiregistration.k8s.io/v1","kind":"APIService","metadata":{"name":%q},"spec":{"group":%q,"version":%q}}`, serviceName, gvr.Group, serviceVersion)
			case nativeApplyTestRemote:
				_, _ = fmt.Fprintf(w, `{"apiVersion":"apiregistration.k8s.io/v1","kind":"APIService","metadata":{"name":%q},"spec":{"group":%q,"version":%q,"service":{"namespace":"backend","name":"mock"}}}`, serviceName, gvr.Group, serviceVersion)
			case nativeApplyTestUnqualifiedNotFound:
				w.WriteHeader(http.StatusNotFound)
				_, _ = io.WriteString(w, `{"apiVersion":"v1","kind":"Status","status":"Failure","code":404,"reason":"NotFound"}`)
			case nativeApplyTestUnavailable:
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = io.WriteString(w, `{"apiVersion":"v1","kind":"Status","status":"Failure","code":503,"reason":"ServiceUnavailable"}`)
			}
		case r.Method == http.MethodGet && r.URL.Path == "/proxy/openapi/v3"+apiPath:
			if fixture.schemaDown.Load() {
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = io.WriteString(w, `{"apiVersion":"v1","kind":"Status","status":"Failure","code":503,"reason":"ServiceUnavailable"}`)
				return
			}
			relationship := "granular"
			if fixture.atomicMap.Load() {
				relationship = "atomic"
			}
			_, _ = io.WriteString(w, nativeApplyTestSchema(gvk, relationship))
		case r.Method == http.MethodGet && r.URL.Path == objectPath:
			_ = json.NewEncoder(w).Encode(fixture.live.Load().Object)
		case r.Method == http.MethodPatch && r.URL.Path == objectPath:
			body, err := io.ReadAll(r.Body)
			if err != nil {
				t.Error(err)
			}
			fixture.patches <- nativeApplyTestPatch{contentType: r.Header.Get("Content-Type"), query: r.URL.Query(), body: body}
			object := fixture.prediction.Load()
			if object == nil {
				object = fixture.live.Load()
			}
			_ = json.NewEncoder(w).Encode(object.Object)
		default:
			t.Errorf("unexpected native apply request: %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(server.Close)
	fixture.client = nativeApplyTestClient(t, &rest.Config{Host: server.URL + "/proxy"}, server.Client())
	return fixture
}

func TestNativeApplyWireAndTopology(t *testing.T) {
	for _, tc := range []struct {
		name, kind, namespace string
		gvr                   schema.GroupVersionResource
	}{
		{"alternate namespaced", "Widget", "team", schema.GroupVersionResource{Group: "apply.example", Version: "v1", Resource: "widgets"}},
		{"cluster scoped", "Namespace", "", schema.GroupVersionResource{Version: "v1", Resource: "namespaces"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fixture := newNativeApplyTestFixture(t, tc.gvr, tc.kind, tc.namespace)
			p := &kubernetesProvider{}
			registration := p.nativeRegistration(fixture.request.Route, fixture.binding)
			preview, err := registration.Apply(t.Context(), fixture.client, fixture.request)
			require.NoError(t, err)
			require.Len(t, preview.IntentDigest, 64)
			require.Equal(t, fixture.request.Representation, preview.Record.Representation)
			require.Equal(t, "complete", preview.Record.Coverage.Kind)
			require.Equal(t, fixture.request.Reference, preview.Record.Reference)
			commit := fixture.request
			commit.Mode, commit.IntentDigest = resourcev2.ApplyCommit, preview.IntentDigest
			result, err := registration.Apply(t.Context(), fixture.client, commit)
			require.NoError(t, err)
			require.Empty(t, result.IntentDigest)

			require.Len(t, fixture.patches, 2)
			pretend, actual := <-fixture.patches, <-fixture.patches
			require.Equal(t, string(types.ApplyPatchType), pretend.contentType)
			require.Equal(t, pretend.contentType, actual.contentType)
			require.Equal(t, nativeApplyManager, pretend.query.Get("fieldManager"))
			require.Equal(t, "false", pretend.query.Get("force"))
			require.Equal(t, metav1.FieldValidationStrict, pretend.query.Get("fieldValidation"))
			require.Equal(t, []string{metav1.DryRunAll}, pretend.query["dryRun"])
			pretend.query.Del("dryRun")
			require.Equal(t, pretend.query, actual.query)
			require.Equal(t, pretend.body, actual.body)
			var body map[string]any
			require.NoError(t, kubejson.Unmarshal(actual.body, &body))
			metadata := map[string]any{
				"name": "reviewed", "uid": "exact-uid", "resourceVersion": "opaque-002", "labels": map[string]any{"owned": "keep"},
			}
			if tc.namespace != "" {
				metadata["namespace"] = tc.namespace
			}
			require.Equal(t, map[string]any{
				"apiVersion": tc.gvr.GroupVersion().String(), "kind": tc.kind, "metadata": metadata,
				"spec": map[string]any{
					"count":    int64(9007199254740993),
					"keyed":    []any{map[string]any{"name": "worker", "enabled": true, "message": "after"}},
					"set":      []any{"new", "owned"},
					"atomic":   map[string]any{"unchanged": "kept as a unit", "message": "after"},
					"granular": map[string]any{"message": "after"},
				},
			}, body)
		})
	}
}

func TestNativeApplyCatalogScope(t *testing.T) {
	bindings, err := buildNativeTypes(t.Context(), nativeDiscovery{lists: []*metav1.APIResourceList{
		{GroupVersion: "v1", APIResources: []metav1.APIResource{
			{Name: "configmaps", Kind: "ConfigMap", Namespaced: true, Verbs: metav1.Verbs{"get", "patch"}},
			{Name: "namespaces", Kind: "Namespace", Verbs: metav1.Verbs{"get", "patch"}},
			{Name: "secrets", Kind: "Secret", Namespaced: true, Verbs: metav1.Verbs{"get", "patch"}},
			{Name: "pods", Kind: "Pod", Namespaced: true, Verbs: metav1.Verbs{"get", "update"}},
		}},
	}})
	require.NoError(t, err)
	selected := []string{"selected"}
	namespaceScope := resourcev2.QueryScope{{Dimension: "namespace", Match: resourcev2.ScopeOneOf, Values: &selected}}
	snapshot, err := (&kubernetesProvider{}).assembleNativeCatalog(t.Context(), "apply-test", nil, bindings, nil, namespaceScope)
	require.NoError(t, err)
	applies := map[string]resourcev2.QueryScope{}
	for _, descriptor := range snapshot.catalog.Types {
		for _, capability := range descriptor.Capabilities {
			if capability.Operation == resourcev2.OperationApply {
				applies[descriptor.Type] = capability.Scope
			}
		}
	}
	require.Equal(t, map[string]resourcev2.QueryScope{
		"k8s:/configmaps": {
			{Dimension: "namespace", Match: resourcev2.ScopeOneOf, Values: &selected},
			{Dimension: "name", Match: resourcev2.ScopeAny},
		},
		"k8s:/namespaces": {{Dimension: "name", Match: resourcev2.ScopeAny}},
	}, applies)
}

func TestNativeApplyRefusesUnprovedIntent(t *testing.T) {
	t.Run("legacy registration controls the whole core API prefix", func(t *testing.T) {
		fixture := newNativeApplyTestFixture(t, schema.GroupVersionResource{Version: "v2", Resource: "configmaps"}, "ConfigMap", "team")
		fixture.registration.Store(nativeApplyTestRemote)
		_, err := (&kubernetesProvider{}).applyNativeManifest(t.Context(), fixture.client, fixture.binding, fixture.request)
		require.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
		require.Equal(t, int32(1), fixture.requests.Load())
		require.Empty(t, fixture.patches)
	})

	gvr := schema.GroupVersionResource{Group: "apply.example", Version: "v1", Resource: "widgets"}
	for _, tc := range []struct {
		name, code string
		change     func(*testing.T, *nativeApplyTestFixture)
		apiReads   int32
	}{
		{"aggregated API", "UNSUPPORTED", func(_ *testing.T, f *nativeApplyTestFixture) { f.registration.Store(nativeApplyTestRemote) }, 1},
		{"registration forbidden", "UNSUPPORTED", func(_ *testing.T, f *nativeApplyTestFixture) { f.registration.Store(nativeApplyTestDenied) }, 1},
		{"unqualified 404", "UNSUPPORTED", func(_ *testing.T, f *nativeApplyTestFixture) {
			f.registration.Store(nativeApplyTestUnqualifiedNotFound)
		}, 1},
		{"obsolete representation", "RESET_REQUIRED", func(_ *testing.T, f *nativeApplyTestFixture) { f.request.Representation.Revision = "stale" }, 0},
		{"revision changed", "CONFLICT", func(t *testing.T, f *nativeApplyTestFixture) {
			f.request.ExpectedRevision = "stale"
			f.request.Input = withoutNativeApplyDraftRevision(t, f.request.Input)
		}, 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fixture := newNativeApplyTestFixture(t, gvr, "Widget", "team")
			tc.change(t, fixture)
			_, err := (&kubernetesProvider{}).applyNativeManifest(t.Context(), fixture.client, fixture.binding, fixture.request)
			require.Equal(t, tc.code, resourcev2.ErrorCode(err))
			require.Equal(t, tc.apiReads, fixture.requests.Load())
			require.Empty(t, fixture.patches)
		})
	}

	fixture := newNativeApplyTestFixture(t, gvr, "Widget", "team")
	p := &kubernetesProvider{}
	preview, err := p.applyNativeManifest(t.Context(), fixture.client, fixture.binding, fixture.request)
	require.NoError(t, err)
	fixture.atomicMap.Store(true)
	commit := fixture.request
	commit.Mode, commit.IntentDigest = resourcev2.ApplyCommit, preview.IntentDigest
	_, err = p.applyNativeManifest(t.Context(), fixture.client, fixture.binding, commit)
	require.Equal(t, "CONFLICT", resourcev2.ErrorCode(err))
	require.Len(t, fixture.patches, 1, "changed topology must not reach PATCH")
}

func withoutNativeApplyDraftRevision(t *testing.T, input resourcev2.Value) resourcev2.Value {
	t.Helper()
	body, err := resourcev2.NativeFromValue(input)
	require.NoError(t, err)
	unstructured.RemoveNestedField(body.(map[string]any), "metadata", "resourceVersion")
	input, err = resourcev2.ValueFromNative(body)
	require.NoError(t, err)
	return input
}

func TestNativeApplyRejectsProjectedObject(t *testing.T) {
	p := &kubernetesProvider{}
	gvr := schema.GroupVersionResource{Version: "v1", Resource: "secrets"}
	secret := newNativeApplyTestFixture(t, gvr, "Secret", "team")
	require.Nil(t, p.nativeRegistration(secret.request.Route, secret.binding).Apply)
	_, err := p.applyNativeManifest(t.Context(), secret.client, secret.binding, secret.request)
	require.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
	require.Zero(t, secret.requests.Load())

	gvr.Resource = "configmaps"
	model := newNativeApplyTestFixture(t, gvr, "ConfigMap", "team")
	id := resourcers.ModelRepresentationPrefix + "v1"
	rep := resourcev2.Representation{ID: id, Revision: id}
	model.binding.Descriptor.Representations = append(model.binding.Descriptor.Representations, rep)
	model.request.Representation = rep
	_, err = p.applyNativeManifest(t.Context(), model.client, model.binding, model.request)
	require.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
	require.Zero(t, model.requests.Load())
}

func TestNativeApplyPatchDoesNotReplay(t *testing.T) {
	gvr := schema.GroupVersionResource{Version: "v1", Resource: "namespaces"}
	for _, tc := range []struct {
		status int
		body   string
		code   string
	}{
		{429, `{"kind":"Status","apiVersion":"v1","status":"Failure","code":429}`, "RESOURCE_LIMIT"},
		{503, `{"kind":"Status","apiVersion":"v1","status":"Failure","code":503}`, "UNAVAILABLE"},
		{307, "", "UNAVAILABLE"},
		{200, "{invalid", "UNAVAILABLE"},
	} {
		t.Run(fmt.Sprint(tc.status), func(t *testing.T) {
			var count atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				if count.Add(1) == 1 {
					w.Header().Set("Location", "/wrong-target")
					w.Header().Set("Retry-After", "0")
					w.WriteHeader(tc.status)
					_, _ = io.WriteString(w, tc.body)
					return
				}
				w.WriteHeader(http.StatusTeapot)
			}))
			defer server.Close()
			client := &clients.ClientSet{RESTConfig: &rest.Config{Host: server.URL}, HTTPClient: server.Client()}
			_, err := nativeApplyPatch(context.Background(), client, gvr, "", "test", []byte(`{}`), false)
			require.Equal(t, tc.code, resourcev2.ErrorCode(err))
			require.Equal(t, int32(1), count.Load())
		})
	}
}

func TestNativeApplyDoesNotDiscloseProtectedAnnotations(t *testing.T) {
	gvr := nativeApplyIntentTestGVR
	t.Run("authored annotation", func(t *testing.T) {
		fixture := newNativeApplyTestFixture(t, gvr, "Widget", "team")
		live := fixture.live.Load()
		draft := live.DeepCopy()
		draft.SetAnnotations(map[string]string{"KuBeCtL.KuBeRnEtEs.Io/LaSt-ApPlIeD-cOnFiGuRaTiOn": "protected"})
		req := nativeApplyTestRequest(t, gvr, live, draft)
		result, err := (&kubernetesProvider{}).applyNativeManifest(t.Context(), fixture.client, fixture.binding, req)
		require.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
		require.Zero(t, result)
		require.Zero(t, fixture.requests.Load())
	})
	t.Run("live annotation in an embedded document", func(t *testing.T) {
		fixture := newNativeApplyTestFixture(t, gvr, "Widget", "team")
		live := fixture.live.Load().DeepCopy()
		spec := live.Object["spec"].(map[string]any)
		item := spec["keyed"].([]any)[0].(map[string]any)
		item["metadata"] = map[string]any{"annotations": map[string]any{"sample.example/Access.Key": ""}}
		fixture.live.Store(live)
		result, err := (&kubernetesProvider{}).applyNativeManifest(t.Context(), fixture.client, fixture.binding, fixture.request)
		require.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
		require.Zero(t, result)
		require.Empty(t, fixture.patches)
	})
	t.Run("admission adds protected annotation", func(t *testing.T) {
		fixture := newNativeApplyTestFixture(t, gvr, "Widget", "team")
		p := &kubernetesProvider{}
		prediction := fixture.live.Load().DeepCopy()
		prediction.SetAnnotations(map[string]string{"sample.example/REGISTRY_AUTH_CONFIG": "protected"})
		fixture.prediction.Store(prediction)
		result, err := p.applyNativeManifest(t.Context(), fixture.client, fixture.binding, fixture.request)
		require.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
		require.Zero(t, result)
		require.Len(t, fixture.patches, 1)
		require.Equal(t, metav1.DryRunAll, (<-fixture.patches).query.Get("dryRun"))

		safe := prediction.DeepCopy()
		safe.SetAnnotations(map[string]string{"sample.example/AUTH_CONFIG_FILE": "token path"})
		fixture.prediction.Store(safe)
		preview, err := p.applyNativeManifest(t.Context(), fixture.client, fixture.binding, fixture.request)
		require.NoError(t, err)
		require.NotEmpty(t, preview.IntentDigest)
		fixture.prediction.Store(prediction)
		req := fixture.request
		req.Mode, req.IntentDigest = resourcev2.ApplyCommit, preview.IntentDigest
		result, err = p.applyNativeManifest(t.Context(), fixture.client, fixture.binding, req)
		require.Equal(t, "UNAVAILABLE", resourcev2.ErrorCode(err))
		require.Zero(t, result)
		require.Len(t, fixture.patches, 2)
		require.Equal(t, metav1.DryRunAll, (<-fixture.patches).query.Get("dryRun"))
		require.Empty(t, (<-fixture.patches).query.Get("dryRun"))
	})
}
