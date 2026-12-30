package resource

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	resourceplugin "github.com/omniviewdev/plugin-sdk/pkg/resource/v2/plugin"
	"github.com/omniviewdev/plugin-sdk/pkg/resource/v2/resourcetest"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"go.uber.org/zap/zaptest/observer"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	utiljson "k8s.io/apimachinery/pkg/util/json"
)

const (
	writeDeployments  = "/apis/apps/v1/namespaces/checkout/deployments"
	writeStatefulSets = "/apis/apps/v1/namespaces/checkout/statefulsets"
	writeSecrets      = "/api/v1/namespaces/checkout/secrets"
	writeConfigMaps   = "/api/v1/namespaces/checkout/configmaps"
	writeServices     = "/api/v1/namespaces/checkout/services"
)

// writeAPI is an API server as far as a write needs one: it reads an object, replaces it when the body names the
// version it stores, creates one, and answers a dry run without storing anything, the way kube-apiserver does. A
// write that changes nothing keeps the version, and a write of a Secret's data records who owns the keys that
// changed, in the answer of a dry run too; an immutable Secret refuses such a write.
// It keeps objects as their JSON, records every object request, and refuses any verb but GET, PUT and POST.
type writeAPI struct {
	mu      sync.Mutex
	version string // What /version says. Empty: the path is not found.
	objects map[string][]byte
	seen    []writeRequest
	// afterRead is what another writer does once the next read of a path has been answered. It happens once.
	afterRead map[string]func(map[string]any)
	// refuse is the answer to a write of a path: to its dry run alone when dryRunOnly, to every write otherwise.
	refuse     map[string]metav1.Status
	dryRunOnly bool
	// server is what the server makes of the object a write of a path sends: what it defaults, drops or keeps.
	server map[string]func(stored, next map[string]any)
	// readAs changes the answer of a read of a path, and nothing stored.
	readAs map[string]func(map[string]any)
	// unknown are the members of an object of a path that its kind does not have ("spec.replcias"). The server drops them, or refuses the write where it asks
	// for strict validation. A server with ignoresFieldValidation is older than that option.
	unknown                map[string][]string
	ignoresFieldValidation bool
	// ignoresDryRun are the path prefixes of a server that stores what it was asked only to try.
	ignoresDryRun []string
	// apiServices is what the list of APIServices says, by "group/version": the service that serves it, empty
	// for the API server itself. A nil map is a list that cannot be read.
	apiServices map[string]string
	// apiServicesStatus, when not zero, is what the list of APIServices fails with.
	apiServicesStatus int
	// definitions are the names of the CustomResourceDefinitions the metadata list says.
	definitions []string
}

type writeRequest struct {
	Method string
	Path   string
	Query  url.Values
	Body   map[string]any
}

func newWriteAPI(version string) *writeAPI {
	return &writeAPI{version: version, objects: map[string][]byte{}, refuse: map[string]metav1.Status{}, afterRead: map[string]func(map[string]any){},
		server: map[string]func(stored, next map[string]any){}, readAs: map[string]func(map[string]any){}}
}

func writeObject(t testing.TB, data []byte) map[string]any {
	object := map[string]any{}
	assert.NoError(t, utiljson.Unmarshal(data, &object))
	return object
}

// put stores an object with the identity the path names, at version 3.
func (api *writeAPI) put(t testing.TB, path, apiVersion, kind string, members map[string]any) {
	t.Helper()
	object := map[string]any{"apiVersion": apiVersion, "kind": kind}
	metadata := map[string]any{}
	for name, value := range members {
		if name == "metadata" {
			metadata = value.(map[string]any)
			continue
		}
		object[name] = value
	}
	metadata["name"] = path[strings.LastIndexByte(path, '/')+1:]
	if strings.Contains(path, "/namespaces/") {
		metadata["namespace"] = "checkout"
	}
	metadata["uid"] = "web-uid"
	metadata["resourceVersion"] = "3"
	object["metadata"] = metadata
	data, err := json.Marshal(object)
	require.NoError(t, err)
	api.mu.Lock()
	defer api.mu.Unlock()
	api.objects[path] = data
}

func (api *writeAPI) stored(t testing.TB, path string) map[string]any {
	t.Helper()
	api.mu.Lock()
	defer api.mu.Unlock()
	require.Contains(t, api.objects, path)
	return writeObject(t, api.objects[path])
}

func (api *writeAPI) requests() []writeRequest {
	api.mu.Lock()
	defer api.mu.Unlock()
	return slices.Clone(api.seen)
}

func (api *writeAPI) reset() {
	api.mu.Lock()
	defer api.mu.Unlock()
	api.seen = nil
}

// methods is the methods of the requests seen, in order.
func (api *writeAPI) methods() []string {
	var methods []string
	for _, request := range api.requests() {
		methods = append(methods, request.Method)
	}
	return methods
}

var writeDiscovery = map[string]metav1.APIResourceList{
	"/api/v1": {GroupVersion: "v1", APIResources: []metav1.APIResource{
		{Name: "configmaps", Kind: "ConfigMap", Namespaced: true, Verbs: metav1.Verbs{"get", "create", "update"}},
		{Name: "secrets", Kind: "Secret", Namespaced: true, Verbs: metav1.Verbs{"get", "create", "update"}},
		{Name: "pods", Kind: "Pod", Namespaced: true, Verbs: metav1.Verbs{"create", "update", "delete"}},
		{Name: "services", Kind: "Service", Namespaced: true, Verbs: metav1.Verbs{"get", "update"}},
	}},
	"/apis/apps/v1": {GroupVersion: "apps/v1", APIResources: []metav1.APIResource{
		{Name: "deployments", Kind: "Deployment", Namespaced: true, Verbs: metav1.Verbs{"get", "create", "update", "delete"}},
		{Name: "statefulsets", Kind: "StatefulSet", Namespaced: true, Verbs: metav1.Verbs{"get", "update"}},
		{Name: "statefulsets/status", Kind: "StatefulSet", Namespaced: true, Verbs: metav1.Verbs{"get", "update"}},
	}},
	"/apis/certificates.k8s.io/v1": {GroupVersion: "certificates.k8s.io/v1", APIResources: []metav1.APIResource{
		{Name: "certificatesigningrequests", Kind: "CertificateSigningRequest", Verbs: metav1.Verbs{"get", "update"}},
	}},
	"/apis/cert-manager.io/v1": {GroupVersion: "cert-manager.io/v1", APIResources: []metav1.APIResource{
		{Name: "certificates", Kind: "Certificate", Namespaced: true, Verbs: metav1.Verbs{"get", "create", "update"}},
	}},
	"/apis/pkg.crossplane.io/v1": {GroupVersion: "pkg.crossplane.io/v1", APIResources: []metav1.APIResource{
		{Name: "providerrevisions", Kind: "ProviderRevision", Verbs: metav1.Verbs{"get", "create", "update"}},
	}},
}

const (
	apiServicesPath = "/apis/apiregistration.k8s.io/v1/apiservices"
	definitionsPath = "/apis/apiextensions.k8s.io/v1/customresourcedefinitions"
)

// discover answers the reads a catalog is made from, beside the discovery the fixture of the transport serves.
func (api *writeAPI) discover(r *http.Request) (any, bool) {
	if list, ok := writeDiscovery[r.URL.Path]; ok {
		return list, true
	}
	if r.URL.Path == "/version" && api.version != "" {
		return map[string]string{"major": "1", "minor": "34", "gitVersion": api.version}, true
	}
	if r.URL.Query().Get("watch") == "true" {
		return nil, false
	}
	api.mu.Lock()
	defer api.mu.Unlock()
	switch r.URL.Path {
	case apiServicesPath:
		if api.apiServices == nil {
			return nil, false
		}
		items := []any{}
		for groupVersion, service := range api.apiServices {
			group, version, grouped := strings.Cut(groupVersion, "/")
			if !grouped {
				group, version = "", groupVersion
			}
			spec := map[string]any{"group": group, "version": version}
			if service != "" {
				spec["service"] = map[string]any{"name": service, "namespace": "system"}
			}
			items = append(items, map[string]any{"apiVersion": "apiregistration.k8s.io/v1", "kind": "APIService",
				"metadata": map[string]any{"name": version + "." + group}, "spec": spec})
		}
		return map[string]any{"apiVersion": "apiregistration.k8s.io/v1", "kind": "APIServiceList", "metadata": map[string]any{}, "items": items}, true
	case definitionsPath:
		items := []any{}
		for _, name := range api.definitions {
			items = append(items, map[string]any{"apiVersion": "meta.k8s.io/v1", "kind": "PartialObjectMetadata", "metadata": map[string]any{"name": name}})
		}
		return map[string]any{"apiVersion": "meta.k8s.io/v1", "kind": "PartialObjectMetadataList", "metadata": map[string]any{}, "items": items}, true
	}
	return nil, false
}

// decode does what kube-apiserver does of the members of a body that the kind does not have, before it looks at anything else: it refuses them all in one
// sentence, or drops them.
func (api *writeAPI) decode(path, validation string, body map[string]any) (metav1.Status, bool) {
	var said []string
	for _, field := range api.unknown[path] {
		members := strings.Split(field, ".")
		if _, found, _ := unstructured.NestedFieldNoCopy(body, members...); found {
			said = append(said, "unknown field "+strconv.Quote(field))
			unstructured.RemoveNestedField(body, members...)
		}
	}
	if len(said) == 0 || validation != metav1.FieldValidationStrict || api.ignoresFieldValidation {
		return metav1.Status{}, false
	}
	return strictRefusal(strings.Join(said, ", ")), true
}

func strictRefusal(said string) metav1.Status {
	return metav1.Status{Code: http.StatusBadRequest, Reason: metav1.StatusReasonBadRequest,
		Message: `Deployment in version "v1" cannot be handled as a Deployment: strict decoding error: ` + said}
}

func servesObjects(path string) bool {
	return strings.Contains(path, "/namespaces/checkout/") || strings.HasPrefix(path, definitionsPath+"/") ||
		strings.HasPrefix(path, "/apis/certificates.k8s.io/v1/certificatesigningrequests/") ||
		strings.HasPrefix(path, "/apis/pkg.crossplane.io/v1/providerrevisions")
}

// own does what the server does of a write of an object's data: it records the manager of the keys that changed,
// and refuses the change of an immutable Secret.
func own(path string, was, next map[string]any) (metav1.Status, bool) {
	if !strings.Contains(path, "/secrets/") {
		return metav1.Status{}, false
	}
	before, _ := was["data"].(map[string]any)
	after, _ := next["data"].(map[string]any)
	owned := map[string]any{}
	for key, value := range after {
		if held, ok := before[key]; !ok || held != value {
			owned["f:"+key] = map[string]any{}
		}
	}
	for key := range before {
		if _, ok := after[key]; !ok {
			owned["f:"+key] = map[string]any{}
		}
	}
	if len(owned) == 0 {
		return metav1.Status{}, false
	}
	if was["immutable"] == true {
		return metav1.Status{Code: http.StatusUnprocessableEntity, Reason: metav1.StatusReasonInvalid, Message: "data: Forbidden: field is immutable when `immutable` is set"}, true
	}
	next["metadata"].(map[string]any)["managedFields"] = []any{map[string]any{"manager": "fixture", "operation": "Update", "apiVersion": "v1",
		"time": "2026-01-02T03:04:05Z", "fieldsType": "FieldsV1", "fieldsV1": map[string]any{"f:data": owned}}}
	return metav1.Status{}, false
}

func (api *writeAPI) hook(t *testing.T) func(http.ResponseWriter, *http.Request) bool {
	return func(w http.ResponseWriter, r *http.Request) bool {
		w.Header().Set("Content-Type", "application/json")
		answer := func(code int, object any) {
			w.WriteHeader(code)
			assert.NoError(t, json.NewEncoder(w).Encode(object))
		}
		api.mu.Lock()
		status := api.apiServicesStatus
		api.mu.Unlock()
		if status != 0 && r.URL.Path == apiServicesPath && r.URL.Query().Get("watch") != "true" {
			answer(status, metav1.Status{TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "Status"}, Status: metav1.StatusFailure, Code: int32(status)})
			return true
		}
		if document, ok := api.discover(r); ok {
			answer(http.StatusOK, document)
			return true
		}
		if !servesObjects(r.URL.Path) {
			w.Header().Del("Content-Type")
			return false
		}
		data, err := io.ReadAll(r.Body)
		if !assert.NoError(t, err) {
			return true
		}
		// The record of a request is decoded apart from the body the fixture goes on to change.
		var body, sent map[string]any
		if len(data) != 0 {
			body, sent = writeObject(t, data), writeObject(t, data)
		}
		api.mu.Lock()
		defer api.mu.Unlock()
		api.seen = append(api.seen, writeRequest{Method: r.Method, Path: r.URL.Path, Query: r.URL.Query(), Body: sent})
		fail := func(status metav1.Status) {
			status.TypeMeta = metav1.TypeMeta{APIVersion: "v1", Kind: "Status"}
			status.Status = metav1.StatusFailure
			answer(int(status.Code), status)
		}
		path := r.URL.Path
		if r.Method == http.MethodPost {
			name, _ := body["metadata"].(map[string]any)["name"].(string)
			path += "/" + name
		}
		stored, found := api.objects[path]
		switch r.Method {
		case http.MethodGet:
			if !found {
				fail(metav1.Status{Code: http.StatusNotFound, Reason: metav1.StatusReasonNotFound, Message: "not found"})
				return true
			}
			if as := api.readAs[path]; as != nil {
				object := writeObject(t, stored)
				as(object)
				answer(http.StatusOK, object)
				return true
			}
			answer(http.StatusOK, json.RawMessage(stored))
			if change := api.afterRead[path]; change != nil {
				delete(api.afterRead, path)
				object := writeObject(t, stored)
				change(object)
				api.objects[path], err = json.Marshal(object)
				assert.NoError(t, err)
			}
		case http.MethodDelete:
			if refusal, refused := api.refuse[path]; refused {
				fail(refusal)
				return true
			}
			delete(api.objects, path)
			answer(http.StatusOK, json.RawMessage(stored))
		case http.MethodPut, http.MethodPost:
			dryRun := r.URL.Query().Get("dryRun") == metav1.DryRunAll &&
				!slices.ContainsFunc(api.ignoresDryRun, func(prefix string) bool { return strings.HasPrefix(path, prefix) })
			if refusal, refused := api.refuse[path]; refused && (dryRun || !api.dryRunOnly) {
				fail(refusal)
				return true
			}
			if refusal, refused := api.decode(path, r.URL.Query().Get("fieldValidation"), body); refused {
				fail(refusal)
				return true
			}
			metadata := body["metadata"].(map[string]any)
			if r.Method == http.MethodPut {
				old := writeObject(t, stored)
				was := old["metadata"].(map[string]any)
				version, _ := metadata["resourceVersion"].(string)
				if version != "" && version != was["resourceVersion"] {
					fail(metav1.Status{Code: http.StatusConflict, Reason: metav1.StatusReasonConflict, Message: "the object has been modified; secret-value"})
					return true
				}
				if behave := api.server[path]; behave != nil {
					behave(old, body)
				}
				if refusal, refused := own(path, old, body); refused {
					fail(refusal)
					return true
				}
				metadata["resourceVersion"] = was["resourceVersion"]
				if !reflect.DeepEqual(old, body) {
					next, _ := strconv.Atoi(was["resourceVersion"].(string))
					metadata["resourceVersion"] = strconv.Itoa(next + 1)
				}
			} else {
				metadata["uid"] = "new-uid"
				metadata["resourceVersion"] = "1"
			}
			written, err := json.Marshal(body)
			assert.NoError(t, err)
			if !dryRun {
				api.objects[path] = written
			}
			answer(http.StatusOK, json.RawMessage(written))
		default:
			fail(metav1.Status{Code: http.StatusMethodNotAllowed, Reason: metav1.StatusReasonMethodNotAllowed, Message: "the fixture serves no " + r.Method})
		}
		return true
	}
}

// writeHarness is the plugin over gRPC, connected to a writeAPI.
type writeHarness struct {
	api      *writeAPI
	provider *kubernetesProvider
	client   *resourceplugin.Client
	route    resourcev2.AccessRoute
	catalog  resourcev2.Catalog
	ctx      context.Context
}

func startWrites(t *testing.T, api *writeAPI) writeHarness {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	t.Cleanup(cancel)
	provider, client, route, catalog := startFixtureTransport(t, ctx, api.hook(t))
	ctx = resourcev2.WithCatalogRevisionForRoute(ctx, catalog.Provider, route, catalog.Revision)
	return writeHarness{api: api, provider: provider, client: client, route: route, catalog: catalog, ctx: ctx}
}

func (h writeHarness) request(typ, name, operation string) resourcev2.MutationRequest {
	return resourcev2.MutationRequest{Route: h.route, Operation: operation, Reference: resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{
		Provider: h.catalog.Provider, Authority: "fixture-authority", Type: typ, ID: name,
		Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "checkout"}},
	}}}
}

func (h writeHarness) patch(typ, name string, changes ...resourcev2.FieldChange) resourcev2.MutationRequest {
	request := h.request(typ, name, "update")
	request.Patch = changes
	return request
}

func (h writeHarness) capability(t *testing.T, typ string, operation resourcev2.Operation) resourcev2.Capability {
	t.Helper()
	for _, served := range h.catalog.Types {
		if served.Type != typ {
			continue
		}
		for _, capability := range served.Capabilities {
			if capability.Operation == operation {
				return capability
			}
		}
	}
	require.Failf(t, "capability", "%s declares no %s", typ, operation)
	return resourcev2.Capability{}
}

func setChange(t *testing.T, value any, path ...string) resourcev2.FieldChange {
	t.Helper()
	converted := editorTestValue(t, value)
	return resourcev2.FieldChange{Path: path, Value: &converted}
}

func expectChange(t *testing.T, change resourcev2.FieldChange, value any) resourcev2.FieldChange {
	t.Helper()
	converted := editorTestValue(t, value)
	change.Expected = &converted
	return change
}

const (
	deploymentType  = "k8s:apps/deployments"
	statefulSetType = "k8s:apps/statefulsets"
	secretType      = "k8s:/secrets"
	configMapType   = "k8s:/configmaps"
	serviceType     = "k8s:/services"
)

func deploymentMembers() map[string]any {
	return map[string]any{"spec": map[string]any{"replicas": int64(3), "paused": false}, "metadata": map[string]any{"labels": map[string]any{"app": "web"}}}
}

func requireDryRunOption(t *testing.T, request writeRequest) {
	t.Helper()
	require.Equal(t, url.Values{"dryRun": {metav1.DryRunAll}, "fieldValidation": {"Strict"}}, request.Query)
}

// The meaning of a patch is the SDK's, held by its own cases, each run as a patch of a stored object over gRPC.
func TestKubernetesPatchMeansWhatTheSDKSays(t *testing.T) {
	api := newWriteAPI("v1.34.0")
	h := startWrites(t, api)
	path := writeDeployments + "/web"
	resourcetest.CheckPatchHandler(t, func(body resourcev2.Value, patch []resourcev2.FieldChange) (resourcev2.Value, error) {
		native, err := resourcev2.NativeFromValue(body)
		require.NoError(t, err)
		native, err = nativeMutationJSON(native)
		require.NoError(t, err)
		api.put(t, path, "apps/v1", "Deployment", native.(map[string]any))
		before := api.stored(t, path)
		api.reset()
		_, err = h.client.MutatePatch(h.ctx, h.patch(deploymentType, "web", patch...))
		after := api.stored(t, path)
		if err != nil {
			require.Equal(t, before, after, "a refused patch changes nothing")
			require.Equal(t, []string{http.MethodGet}, api.methods(), "a refused patch is one read and no write")
			return resourcev2.Value{}, err
		}
		require.Equal(t, []string{http.MethodGet, http.MethodPut}, api.methods(), "a patch is one read and one write")
		delete(after, "apiVersion")
		delete(after, "kind")
		delete(after, "metadata")
		value, err := resourcev2.ValueFromNative(after)
		require.NoError(t, err)
		return asStoredTimes(value, body), nil
	})
}

// asStoredTimes gives a text of the answer the kind timestamp where the object the case stored had one: JSON has no
// kind for a time, so a server holds it as text.
func asStoredTimes(got, stored resourcev2.Value) resourcev2.Value {
	if stored.Kind == "timestamp" && got.Kind == "string" {
		a, errA := time.Parse(time.RFC3339Nano, got.String)
		b, errB := time.Parse(time.RFC3339Nano, stored.Timestamp)
		if errA == nil && errB == nil && a.Equal(b) {
			return stored
		}
	}
	for name, member := range got.Map {
		if was, ok := stored.Map[name]; ok {
			got.Map[name] = asStoredTimes(member, was)
		}
	}
	return got
}

func TestKubernetesWriteCapabilitiesNeedAServerThatDoesADryRun(t *testing.T) {
	for _, version := range []string{"", "v1.12.0", "v1.17.9", "v1.27.0", "v1.34.0"} {
		t.Run("server "+version, func(t *testing.T) {
			api := newWriteAPI(version)
			h := startWrites(t, api)
			serves := version == "v1.27.0" || version == "v1.34.0"
			create := h.capability(t, deploymentType, resourcev2.OperationCreate)
			require.Equal(t, serves, create.DryRun)
			require.False(t, create.Patch)
			update := h.capability(t, deploymentType, resourcev2.OperationMutationUpdate)
			require.Equal(t, serves, update.DryRun)
			require.Equal(t, serves, update.Patch)
			remove := h.capability(t, deploymentType, resourcev2.OperationDelete)
			require.False(t, remove.DryRun)
			require.False(t, remove.Patch)
			// A patch reads the object first: a kind that serves no get takes none.
			blind := h.capability(t, "k8s:/pods", resourcev2.OperationMutationUpdate)
			require.False(t, blind.Patch)
			require.Equal(t, serves, blind.DryRun)
			if serves {
				return
			}
			api.put(t, writeDeployments+"/web", "apps/v1", "Deployment", deploymentMembers())
			request := h.patch(deploymentType, "web", setChange(t, int64(5), "spec", "replicas"))
			_, err := h.client.MutatePatch(h.ctx, request)
			require.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
			request.DryRun = true
			_, err = h.client.MutateDryRun(h.ctx, request)
			require.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
			require.Empty(t, api.requests(), "nothing is sent to a server that is not known to honour a dry run")
		})
	}
}

func TestKubernetesDryRunWritesNothing(t *testing.T) {
	api := newWriteAPI("v1.34.0")
	h := startWrites(t, api)
	path := writeDeployments + "/web"
	whole := func(name string, replicas int64) resourcev2.Value {
		return editorTestValue(t, map[string]any{"apiVersion": "apps/v1", "kind": "Deployment",
			"metadata": map[string]any{"name": name, "namespace": "checkout", "uid": "web-uid", "resourceVersion": "3"},
			"spec":     map[string]any{"replicas": replicas}})
	}
	replicas := func(record resourcev2.Record) string { return record.Body.Map["spec"].Map["replicas"].Int }

	t.Run("an update of the whole object", func(t *testing.T) {
		api.put(t, path, "apps/v1", "Deployment", deploymentMembers())
		before := api.stored(t, path)
		api.reset()
		request := h.request(deploymentType, "web", "update")
		request.Input, request.DryRun = whole("web", 5), true
		record, err := h.client.MutateDryRun(h.ctx, request)
		require.NoError(t, err)
		require.Equal(t, "5", replicas(record))
		require.Equal(t, []string{http.MethodPut}, api.methods(), "the verb of the write it tries")
		requireDryRunOption(t, api.requests()[0])
		require.Equal(t, before, api.stored(t, path))

		// The write itself is the same request, with no dry run.
		api.reset()
		request.DryRun = false
		_, err = h.client.Mutate(h.ctx, request)
		require.NoError(t, err)
		require.Equal(t, []string{http.MethodPut}, api.methods())
		require.Equal(t, url.Values{"fieldValidation": {"Strict"}}, api.requests()[0].Query)
	})
	t.Run("a create", func(t *testing.T) {
		api.reset()
		request := h.request(deploymentType, "fresh", "create")
		object := whole("fresh", 2)
		delete(object.Map["metadata"].Map, "uid")
		delete(object.Map["metadata"].Map, "resourceVersion")
		request.Input, request.DryRun = object, true
		record, err := h.client.MutateDryRun(h.ctx, request)
		require.NoError(t, err)
		require.Equal(t, "2", replicas(record))
		require.Equal(t, []string{http.MethodPost}, api.methods())
		requireDryRunOption(t, api.requests()[0])
		api.mu.Lock()
		defer api.mu.Unlock()
		require.NotContains(t, api.objects, writeDeployments+"/fresh")
	})
	t.Run("a patch", func(t *testing.T) {
		api.put(t, path, "apps/v1", "Deployment", deploymentMembers())
		before := api.stored(t, path)
		api.reset()
		request := h.patch(deploymentType, "web", expectChange(t, setChange(t, int64(5), "spec", "replicas"), int64(3)))
		request.DryRun = true
		record, err := h.client.MutateDryRun(h.ctx, request)
		require.NoError(t, err)
		require.Equal(t, "5", replicas(record))
		require.Equal(t, []string{http.MethodGet, http.MethodPut}, api.methods())
		requireDryRunOption(t, api.requests()[1])
		require.Equal(t, "3", api.requests()[1].Body["metadata"].(map[string]any)["resourceVersion"])
		require.Equal(t, before, api.stored(t, path))
	})
	t.Run("a webhook that cannot try a change", func(t *testing.T) {
		api.put(t, path, "apps/v1", "Deployment", deploymentMembers())
		api.mu.Lock()
		api.dryRunOnly = true
		api.refuse[path] = metav1.Status{Code: http.StatusBadRequest, Reason: metav1.StatusReasonBadRequest,
			Message: `admission webhook "guard.example.com" does not support dry run`}
		api.mu.Unlock()
		defer func() {
			api.mu.Lock()
			defer api.mu.Unlock()
			delete(api.refuse, path)
		}()
		for _, request := range []resourcev2.MutationRequest{
			func() resourcev2.MutationRequest {
				r := h.request(deploymentType, "web", "update")
				r.Input, r.DryRun = whole("web", 5), true
				return r
			}(),
			func() resourcev2.MutationRequest {
				r := h.patch(deploymentType, "web", setChange(t, int64(5), "spec", "replicas"))
				r.DryRun = true
				return r
			}(),
		} {
			api.reset()
			_, err := h.client.MutateDryRun(h.ctx, request)
			require.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
			var typed *resourcev2.ResourceOperationError
			require.ErrorAs(t, err, &typed)
			require.Equal(t, "An admission webhook of the cluster does not support a dry run, so the cluster cannot check this change without making it.", typed.Message)
			for _, sent := range api.requests() {
				if sent.Method != http.MethodGet {
					require.Equal(t, []string{metav1.DryRunAll}, sent.Query["dryRun"], "a refused dry run is never tried as a write")
				}
			}
		}
	})
}

func TestKubernetesPatchNeverWritesOverAnotherChange(t *testing.T) {
	api := newWriteAPI("v1.34.0")
	h := startWrites(t, api)
	path := writeDeployments + "/web"
	start := func() resourcev2.MutationRequest {
		api.put(t, path, "apps/v1", "Deployment", deploymentMembers())
		api.reset()
		return h.patch(deploymentType, "web", setChange(t, int64(5), "spec", "replicas"))
	}

	t.Run("a change between the read and the write", func(t *testing.T) {
		request := start()
		api.mu.Lock()
		api.afterRead[path] = func(object map[string]any) {
			object["spec"].(map[string]any)["replicas"] = int64(9)
			object["metadata"].(map[string]any)["resourceVersion"] = "4"
		}
		api.mu.Unlock()
		_, err := h.client.MutatePatch(h.ctx, request)
		require.Equal(t, "CONFLICT", resourcev2.ErrorCode(err))
		require.NotContains(t, err.Error(), "secret-value")
		require.Equal(t, []string{http.MethodGet, http.MethodPut}, api.methods(), "no second try")
		require.Equal(t, int64(9), api.stored(t, path)["spec"].(map[string]any)["replicas"])
	})
	t.Run("a revision that is not the stored one", func(t *testing.T) {
		request := start()
		request.ExpectedRevision = mutationToken("2")
		_, err := h.client.MutatePatch(h.ctx, request)
		require.Equal(t, "CONFLICT", resourcev2.ErrorCode(err))
		require.Equal(t, []string{http.MethodGet}, api.methods())
	})
	t.Run("another object of the same name", func(t *testing.T) {
		request := start()
		request.Reference.Incarnation = mutationToken("old-uid")
		_, err := h.client.MutatePatch(h.ctx, request)
		require.Equal(t, "RESET_REQUIRED", resourcev2.ErrorCode(err))
		require.Equal(t, []string{http.MethodGet}, api.methods())
	})
	t.Run("a patch of the identity or the revision", func(t *testing.T) {
		for _, change := range []resourcev2.FieldChange{
			setChange(t, "", "metadata", "resourceVersion"),
			{Path: resourcev2.FieldPath{"metadata", "resourceVersion"}, Remove: true},
			setChange(t, "4", "metadata", "resourceVersion"),
			setChange(t, "other", "metadata", "uid"),
			setChange(t, "other", "metadata", "name"),
			setChange(t, "other", "metadata", "namespace"),
			setChange(t, int64(7), "metadata", "generation"),
			setChange(t, "2020-01-01T00:00:00Z", "metadata", "creationTimestamp"),
			setChange(t, map[string]any{"labels": map[string]any{}}, "metadata"),
			{Path: resourcev2.FieldPath{"metadata"}, Remove: true},
			setChange(t, "apps/v2", "apiVersion"),
			setChange(t, "Other", "kind"),
		} {
			start()
			before := api.stored(t, path)
			_, err := h.client.MutatePatch(h.ctx, h.patch(deploymentType, "web", change, setChange(t, int64(5), "spec", "replicas")))
			require.Equal(t, "INVALID_REQUEST", resourcev2.ErrorCode(err), "%v", change.Path)
			require.Equal(t, []string{http.MethodGet}, api.methods(), "%v", change.Path)
			require.Equal(t, before, api.stored(t, path))
		}
	})
	t.Run("a patch of a status the cluster writes", func(t *testing.T) {
		statefulSet := writeStatefulSets + "/db"
		api.put(t, statefulSet, "apps/v1", "StatefulSet", map[string]any{"status": map[string]any{"replicas": int64(1)}})
		api.reset()
		_, err := h.client.MutatePatch(h.ctx, h.patch(statefulSetType, "db", setChange(t, int64(2), "status", "replicas")))
		require.Equal(t, "INVALID_REQUEST", resourcev2.ErrorCode(err), "the server would ignore the change and apply the rest")
		require.Empty(t, api.requests())
	})
	t.Run("a number the cluster cannot hold", func(t *testing.T) {
		request := start()
		value := resourcev2.Value{Kind: "uint64", Uint: "18446744073709551615"}
		request.Patch = []resourcev2.FieldChange{{Path: resourcev2.FieldPath{"spec", "replicas"}, Value: &value}}
		_, err := h.client.MutatePatch(h.ctx, request)
		require.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
		require.NotContains(t, api.methods(), http.MethodPut)
	})
	t.Run("a user who may read and patch, and may not update", func(t *testing.T) {
		request := start()
		api.mu.Lock()
		api.dryRunOnly = false
		api.refuse[path] = metav1.Status{Code: http.StatusForbidden, Reason: metav1.StatusReasonForbidden, Message: `User "u" cannot update resource "deployments"`}
		api.mu.Unlock()
		defer func() {
			api.mu.Lock()
			defer api.mu.Unlock()
			delete(api.refuse, path)
		}()
		_, err := h.client.MutatePatch(h.ctx, request)
		require.Equal(t, "FORBIDDEN", resourcev2.ErrorCode(err))
		require.Equal(t, []string{http.MethodGet, http.MethodPut}, api.methods(), "no other verb is tried")
	})
}

// A Secret's record holds no value, whatever wrote or tried it, and nothing that says why a write failed holds one.
func TestKubernetesWritesOfASecretSayNoValue(t *testing.T) {
	core, logs := observer.New(zap.DebugLevel)
	t.Cleanup(zap.ReplaceGlobals(zap.New(core)))
	api := newWriteAPI("v1.34.0")
	h := startWrites(t, api)
	path := writeSecrets + "/credentials"
	held := base64.StdEncoding.EncodeToString([]byte("hunter2"))
	added := base64.StdEncoding.EncodeToString([]byte("s3cr3t-new"))
	applied := `{"stringData":{"password":"hunter2"}}`
	start := func() {
		api.put(t, path, "v1", "Secret", map[string]any{"type": "Opaque", "data": map[string]any{"password": held},
			"metadata": map[string]any{"labels": map[string]any{"app": "web"}, "annotations": map[string]any{"kubectl.kubernetes.io/last-applied-configuration": applied}}})
		api.reset()
	}
	requireNoValue := func(t *testing.T, said any) {
		t.Helper()
		text := fmt.Sprintf("%v", said)
		if encoded, err := json.Marshal(said); err == nil {
			text += string(encoded)
		}
		for _, value := range []string{"hunter2", held, "s3cr3t-new", added} {
			require.NotContains(t, text, value)
		}
	}

	for _, dryRun := range []bool{true, false} {
		t.Run(fmt.Sprintf("a patch, dry run %v", dryRun), func(t *testing.T) {
			start()
			request := h.patch(secretType, "credentials", setChange(t, added, "data", "token"),
				expectChange(t, setChange(t, "api", "metadata", "labels", "app"), "web"))
			request.DryRun = dryRun
			write := h.client.MutatePatch
			if dryRun {
				write = h.client.MutateDryRun
			}
			record, err := write(h.ctx, request)
			require.NoError(t, err)
			requireNoValue(t, record)
			require.Equal(t, "10", record.Body.Map["data"].Map["token"].Map["size"].Int)
			sent := api.requests()[1].Body["data"].(map[string]any)
			require.Equal(t, map[string]any{"password": held, "token": added}, sent, "the write keeps what the record does not show")
		})
	}
	t.Run("an expectation of what no read sends", func(t *testing.T) {
		for _, path := range [][]string{
			{"data", "password"}, {"data"}, {"stringData", "password"},
			{"metadata"}, {"metadata", "annotations"}, {"metadata", "annotations", "kubectl.kubernetes.io/last-applied-configuration"},
		} {
			start()
			// The guess is right, and the answer must not say so.
			request := h.patch(secretType, "credentials", expectChange(t, resourcev2.FieldChange{Path: path, Remove: true}, held))
			_, err := h.client.MutatePatch(h.ctx, request)
			require.Equal(t, "INVALID_REQUEST", resourcev2.ErrorCode(err), "%v", path)
			require.Equal(t, []string{resourcev2.FieldPath(path).Pointer()}, resourcetest.Pointers(err), "%v", path)
			require.Empty(t, api.requests(), "%v: the object is not read, so no answer depends on it", path)
			requireNoValue(t, err)
		}
	})
	t.Run("a conflict names places only", func(t *testing.T) {
		start()
		request := h.patch(secretType, "credentials", expectChange(t, setChange(t, added, "metadata", "labels", "app"), "other"))
		_, err := h.client.MutatePatch(h.ctx, request)
		require.Equal(t, "CONFLICT", resourcev2.ErrorCode(err))
		require.Equal(t, []string{"/metadata/labels/app"}, resourcetest.Pointers(err))
		requireNoValue(t, err)
		var typed *resourcev2.ResourceOperationError
		require.ErrorAs(t, err, &typed)
		requireNoValue(t, typed.Fields)
	})
	t.Run("what the cluster says of a refusal", func(t *testing.T) {
		start()
		api.mu.Lock()
		api.refuse[path] = metav1.Status{Code: http.StatusUnprocessableEntity, Reason: metav1.StatusReasonInvalid, Message: "invalid: hunter2 " + added}
		api.mu.Unlock()
		defer func() {
			api.mu.Lock()
			defer api.mu.Unlock()
			delete(api.refuse, path)
		}()
		_, err := h.client.MutatePatch(h.ctx, h.patch(secretType, "credentials", setChange(t, added, "data", "token")))
		require.Equal(t, "INVALID_REQUEST", resourcev2.ErrorCode(err))
		requireNoValue(t, err)
	})
	require.NotEmpty(t, logs.All())
	for _, entry := range logs.All() {
		requireNoValue(t, entry.Message)
		requireNoValue(t, entry.ContextMap())
	}
}

// A ConfigMap's record is what a read of it sends, values and all.
func TestKubernetesPatchOfAConfigMapAnswersWhatAReadSends(t *testing.T) {
	api := newWriteAPI("v1.34.0")
	h := startWrites(t, api)
	api.put(t, writeConfigMaps+"/settings", "v1", "ConfigMap", map[string]any{"data": map[string]any{"mode": "old"}})
	record, err := h.client.MutatePatch(h.ctx, h.patch(configMapType, "settings", expectChange(t, setChange(t, "new", "data", "mode"), "old")))
	require.NoError(t, err)
	require.Equal(t, "new", record.Body.Map["data"].Map["mode"].String)
}
