package resource

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/resource/v2/resourcetest"
	"github.com/omniviewdev/plugin-sdk/pkg/telemetry/registry"
	"github.com/omniviewdev/plugin-sdk/pkg/telemetry/telemetrytest"
	"github.com/stretchr/testify/require"
	"go.opentelemetry.io/otel"
	"go.uber.org/zap"
	"go.uber.org/zap/zaptest/observer"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

const (
	writeCertificates = "/apis/cert-manager.io/v1/namespaces/checkout/certificates"
	certificateType   = "k8s:cert-manager.io/certificates"
	signingRequest    = "/apis/certificates.k8s.io/v1/certificatesigningrequests/request"
)

// A patch or a dry run may set what no read sends: that is a write the person is allowed. Its answer must not say
// whether the value was the one already held, which the cluster says in what it computes: the owners of the
// changed keys, and the version.
func TestKubernetesAnswersOfASecretDoNotConfirmAGuess(t *testing.T) {
	api := newWriteAPI("v1.34.0")
	h := startWrites(t, api)
	path := writeSecrets + "/credentials"
	held := base64.StdEncoding.EncodeToString([]byte("hunter2"))
	wrong := base64.StdEncoding.EncodeToString([]byte("hunter3"))
	start := func(immutable bool) {
		api.put(t, path, "v1", "Secret", map[string]any{"type": "Opaque", "immutable": immutable, "data": map[string]any{"password": held}})
		api.reset()
	}
	whole := func(value string) resourcev2.MutationRequest {
		request := h.request(secretType, "credentials", "update")
		request.DryRun = true
		request.Input = editorTestValue(t, map[string]any{"apiVersion": "v1", "kind": "Secret", "type": "Opaque",
			"metadata": map[string]any{"name": "credentials", "namespace": "checkout"}, "data": map[string]any{"password": value}})
		return request
	}
	patched := func(dryRun bool) func(string) resourcev2.MutationRequest {
		return func(value string) resourcev2.MutationRequest {
			request := h.patch(secretType, "credentials", setChange(t, value, "data", "password"))
			request.DryRun = dryRun
			return request
		}
	}
	send := func(request resourcev2.MutationRequest) (resourcev2.Record, error) {
		switch {
		case request.DryRun:
			return h.client.MutateDryRun(h.ctx, request)
		case request.Patch != nil:
			return h.client.MutatePatch(h.ctx, request)
		}
		return h.client.Mutate(h.ctx, request)
	}
	cases := map[string]func(string) resourcev2.MutationRequest{
		"a patch": patched(false), "a dry run of a patch": patched(true), "a dry run of the whole object": whole,
	}
	for name, request := range cases {
		t.Run(name, func(t *testing.T) {
			var answers []string
			for _, guess := range []string{held, wrong} {
				start(false)
				record, err := send(request(guess))
				require.NoError(t, err)
				encoded, err := json.Marshal(record)
				require.NoError(t, err)
				answers = append(answers, string(encoded))
				require.Nil(t, record.SourceRevision)
				for _, omitted := range []string{"/metadata/managedFields", "/metadata/resourceVersion", "/metadata/generation"} {
					require.Contains(t, record.Coverage.Paths, omitted)
				}
				require.Nil(t, record.Derived)
			}
			require.Equal(t, answers[0], answers[1])
		})
		t.Run(name+" of an immutable Secret", func(t *testing.T) {
			var answers []string
			for _, guess := range []string{held, wrong} {
				start(true)
				_, err := send(request(guess))
				require.Equal(t, "INVALID_REQUEST", resourcev2.ErrorCode(err))
				var typed *resourcev2.ResourceOperationError
				require.ErrorAs(t, err, &typed)
				require.Equal(t, "This object is immutable, so a change under data that no read sends is neither tried nor made.", typed.Message)
				answers = append(answers, err.Error())
				require.Equal(t, []string{http.MethodGet}, api.methods(), "nothing is sent that could answer by the value")
			}
			require.Equal(t, answers[0], answers[1])
		})
	}
	t.Run("a label of an immutable Secret still changes", func(t *testing.T) {
		start(true)
		_, err := send(h.patch(secretType, "credentials", setChange(t, "web", "metadata", "labels", "app")))
		require.NoError(t, err)
	})
}

func TestKubernetesDeclaresNoDryRunOfAnotherServer(t *testing.T) {
	declared := func(t *testing.T, h writeHarness, typ string) bool {
		t.Helper()
		create := h.capability(t, typ, resourcev2.OperationCreate)
		update := h.capability(t, typ, resourcev2.OperationMutationUpdate)
		require.Equal(t, create.DryRun, update.DryRun)
		require.Equal(t, update.DryRun, update.Patch)
		return update.DryRun
	}
	const provider = "k8s:pkg.crossplane.io/providerrevisions"

	t.Run("an APIService that names a service", func(t *testing.T) {
		api := newWriteAPI("v1.34.0")
		api.apiServices = map[string]string{"v1": "", "apps/v1": "", "cert-manager.io/v1": "certificates-api", "pkg.crossplane.io/v1": ""}
		api.ignoresDryRun = []string{writeCertificates}
		h := startWrites(t, api)
		require.False(t, declared(t, h, certificateType))
		require.True(t, declared(t, h, deploymentType))
		require.True(t, declared(t, h, provider))
		api.put(t, writeCertificates+"/web", "cert-manager.io/v1", "Certificate", map[string]any{"spec": map[string]any{"secretName": "old"}})
		api.reset()
		request := h.patch(certificateType, "web", setChange(t, "new", "spec", "secretName"))
		request.DryRun = true
		_, err := h.client.MutateDryRun(h.ctx, request)
		require.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
		require.Empty(t, api.requests(), "a server that may store a dry run is sent none")
	})
	t.Run("APIServices that cannot be read", func(t *testing.T) {
		api := newWriteAPI("v1.34.0")
		api.definitions = []string{"certificates.cert-manager.io"}
		h := startWrites(t, api)
		require.True(t, declared(t, h, deploymentType), "the API server serves its own groups")
		require.True(t, declared(t, h, certificateType), "a definition is served by the API server")
		require.False(t, declared(t, h, provider), "a group that no table and no definition names may be anyone's")
	})
	t.Run("a refresh sees the change", func(t *testing.T) {
		api := newWriteAPI("v1.34.0")
		api.apiServices = map[string]string{"cert-manager.io/v1": ""}
		h := startWrites(t, api)
		require.True(t, declared(t, h, certificateType))
		previous, err := h.provider.snapshot(h.route)
		require.NoError(t, err)
		acquire := func() (*nativeCatalogSnapshot, bool) {
			var snapshot *nativeCatalogSnapshot
			var changed bool
			require.NoError(t, h.provider.WithClient(context.Background(), h.route, func(ctx context.Context, _ *clients.ClientSet) error {
				var err error
				snapshot, changed, err = h.provider.acquireNativeCatalog(ctx, h.route.Connection, previous.generation.client, previous, true)
				return err
			}))
			return snapshot, changed
		}
		_, changed := acquire()
		require.False(t, changed)
		fail := func(status int) {
			api.mu.Lock()
			defer api.mu.Unlock()
			api.apiServicesStatus = status
		}
		for _, status := range []int{http.StatusTooManyRequests, http.StatusInternalServerError} {
			fail(status)
			_, changed = acquire()
			require.False(t, changed, "a list that failed for a moment (%d) says nothing new", status)
		}
		fail(0)
		api.mu.Lock()
		api.apiServices["cert-manager.io/v1"] = "certificates-api"
		api.mu.Unlock()
		snapshot, changed := acquire()
		require.True(t, changed)
		require.NotEqual(t, previous.catalog.Revision, snapshot.catalog.Revision)

		// A list that the access rules now refuse is another matter: only what is known without it is declared.
		api.mu.Lock()
		api.apiServices["cert-manager.io/v1"] = ""
		api.mu.Unlock()
		fail(http.StatusForbidden)
		snapshot, changed = acquire()
		require.True(t, changed)
		for _, typ := range snapshot.catalog.Types {
			if typ.Type != certificateType {
				continue
			}
			for _, capability := range typ.Capabilities {
				require.False(t, capability.DryRun || capability.Patch)
			}
		}
	})
}

// A patch is all or nothing only where the server refuses a member it does not know.
func TestKubernetesPatchNeedsAServerThatChecksFields(t *testing.T) {
	for version, patch := range map[string]bool{"v1.18.0": false, "v1.23.0": false, "v1.26.9": false, "v1.27.0": true} {
		t.Run(version, func(t *testing.T) {
			h := startWrites(t, newWriteAPI(version))
			update := h.capability(t, deploymentType, resourcev2.OperationMutationUpdate)
			require.True(t, update.DryRun)
			require.Equal(t, patch, update.Patch)
		})
	}
}

// The update names its object by what the read answered, so an answer for another object is no base for one.
func TestKubernetesPatchChecksWhatItRead(t *testing.T) {
	api := newWriteAPI("v1.34.0")
	h := startWrites(t, api)
	path := writeDeployments + "/web"
	metadata := func(object map[string]any) map[string]any { return object["metadata"].(map[string]any) }
	for name, change := range map[string]func(map[string]any){
		"name":       func(o map[string]any) { metadata(o)["name"] = "other" },
		"namespace":  func(o map[string]any) { metadata(o)["namespace"] = "other" },
		"apiVersion": func(o map[string]any) { o["apiVersion"] = "apps/v2" },
		"kind":       func(o map[string]any) { o["kind"] = "DaemonSet" },
	} {
		t.Run(name, func(t *testing.T) {
			api.put(t, path, "apps/v1", "Deployment", deploymentMembers())
			api.put(t, writeDeployments+"/other", "apps/v1", "Deployment", deploymentMembers())
			api.readAs[path] = change
			api.reset()
			_, err := h.client.MutatePatch(h.ctx, h.patch(deploymentType, "web", setChange(t, int64(5), "spec", "replicas")))
			require.Equal(t, "PROVIDER_ERROR", resourcev2.ErrorCode(err))
			require.Equal(t, []string{http.MethodGet}, api.methods())
		})
	}
}

func TestKubernetesPatchOfANull(t *testing.T) {
	api := newWriteAPI("v1.34.0")
	api.apiServices = map[string]string{}
	definition := definitionsPath + "/certificates.cert-manager.io"
	h := startWrites(t, api)
	api.put(t, definition, "apiextensions.k8s.io/v1", "CustomResourceDefinition", map[string]any{"spec": map[string]any{"versions": []any{
		map[string]any{"name": "v1", "schema": map[string]any{"openAPIV3Schema": map[string]any{"type": "object", "properties": map[string]any{
			"spec": map[string]any{"type": "object", "properties": map[string]any{
				"secretName": map[string]any{"type": "string"},
				"issuer":     map[string]any{"type": "string", "nullable": true},
				"labels":     map[string]any{"type": "object", "additionalProperties": map[string]any{"type": "string", "nullable": true}},
			}},
		}}}},
	}}})
	deployment := writeDeployments + "/web"
	certificate := writeCertificates + "/web"
	start := func() {
		api.put(t, deployment, "apps/v1", "Deployment", deploymentMembers())
		api.put(t, certificate, "cert-manager.io/v1", "Certificate", map[string]any{"spec": map[string]any{"secretName": "tls", "issuer": "ca"}})
		api.reset()
	}
	refused := func(t *testing.T, typ string, change resourcev2.FieldChange, pointer string) {
		t.Helper()
		start()
		for _, dryRun := range []bool{false, true} {
			request := h.patch(typ, "web", change)
			request.DryRun = dryRun
			write := h.client.MutatePatch
			if dryRun {
				write = h.client.MutateDryRun
			}
			_, err := write(h.ctx, request)
			require.Equal(t, "INVALID_REQUEST", resourcev2.ErrorCode(err))
			require.Equal(t, []string{pointer}, resourcetest.Pointers(err))
		}
		require.NotContains(t, api.methods(), http.MethodPut)
	}
	// The server gives a Deployment without replicas one replica: a stored null is not to be had.
	refused(t, deploymentType, setChange(t, nil, "spec", "replicas"), "/spec/replicas")
	refused(t, deploymentType, setChange(t, map[string]any{"replicas": nil}, "spec"), "/spec")
	refused(t, certificateType, setChange(t, nil, "spec", "secretName"), "/spec/secretName")
	refused(t, certificateType, setChange(t, nil, "spec", "unknown"), "/spec/unknown")

	for _, change := range []resourcev2.FieldChange{setChange(t, nil, "spec", "issuer"), setChange(t, map[string]any{"a": nil}, "spec", "labels")} {
		start()
		_, err := h.client.MutatePatch(h.ctx, h.patch(certificateType, "web", change))
		require.NoError(t, err, "%v: the definition says a null is kept here", change.Path)
	}
	start()
	_, err := h.client.MutatePatch(h.ctx, h.patch(deploymentType, "web", resourcev2.FieldChange{Path: resourcev2.FieldPath{"spec", "replicas"}, Remove: true}))
	require.NoError(t, err)
	require.NotContains(t, api.requests()[1].Body["spec"], "replicas", "a removal stays a removal")
}

func TestKubernetesPatchRefusesWhatTheServerKeeps(t *testing.T) {
	api := newWriteAPI("v1.34.0")
	h := startWrites(t, api)
	path := writeDeployments + "/web"
	for _, change := range []resourcev2.FieldChange{
		setChange(t, "2026-01-02T03:04:05Z", "metadata", "deletionTimestamp"),
		setChange(t, int64(0), "metadata", "deletionGracePeriodSeconds"),
		setChange(t, []any{}, "metadata", "managedFields"),
		setChange(t, "/api/v1/web", "metadata", "selfLink"),
	} {
		api.put(t, path, "apps/v1", "Deployment", deploymentMembers())
		api.reset()
		_, err := h.client.MutatePatch(h.ctx, h.patch(deploymentType, "web", change))
		require.Equal(t, "INVALID_REQUEST", resourcev2.ErrorCode(err), "%v", change.Path)
		require.Equal(t, []string{change.Path.Pointer()}, resourcetest.Pointers(err))
		require.NotContains(t, api.methods(), http.MethodPut)
	}
	api.put(t, signingRequest, "certificates.k8s.io/v1", "CertificateSigningRequest", map[string]any{"spec": map[string]any{"signerName": "a"}})
	api.reset()
	request := h.patch("k8s:certificates.k8s.io/certificatesigningrequests", "request", setChange(t, "b", "spec", "signerName"))
	request.Reference.Address.Scope = nil
	_, err := h.client.MutatePatch(h.ctx, request)
	require.Equal(t, "INVALID_REQUEST", resourcev2.ErrorCode(err))
	require.Equal(t, []string{"/spec/signerName"}, resourcetest.Pointers(err))
	require.Empty(t, api.requests())
}

// An update of a whole object is held to what a patch is: what the server owns or keeps stays as it was read, whatever the catalog presented of it. What the body
// leaves out, the server keeps.
func TestKubernetesUpdateRefusesWhatTheServerKeeps(t *testing.T) {
	api := newWriteAPI("v1.34.0")
	h := startWrites(t, api)
	path := writeStatefulSets + "/web"
	stored := func() {
		api.put(t, path, "apps/v1", "StatefulSet", map[string]any{
			"metadata": map[string]any{"creationTimestamp": "2026-01-01T00:00:00Z", "generation": int64(2)},
			"spec":     map[string]any{"replicas": int64(3)},
			"status":   map[string]any{"replicas": int64(3), "conditions": []any{}, "selector": map[string]any{}, "load": 0.5},
		})
		api.reset()
	}
	body := func(change func(object, metadata map[string]any)) resourcev2.Value {
		metadata := map[string]any{"name": "web", "namespace": "checkout", "uid": "web-uid", "resourceVersion": "3",
			"creationTimestamp": "2026-01-01T00:00:00Z", "generation": int64(2)}
		object := map[string]any{"apiVersion": "apps/v1", "kind": "StatefulSet", "metadata": metadata,
			"spec": map[string]any{"replicas": int64(4)}, "status": map[string]any{"replicas": int64(3), "conditions": []any{}, "selector": map[string]any{}, "load": 0.5}}
		change(object, metadata)
		return editorTestValue(t, object)
	}
	send := func(dryRun bool, change func(object, metadata map[string]any)) error {
		request := h.request(statefulSetType, "web", "update")
		request.Input, request.DryRun = body(change), dryRun
		if dryRun {
			_, err := h.client.MutateDryRun(h.ctx, request)
			return err
		}
		_, err := h.client.Mutate(h.ctx, request)
		return err
	}

	for pointer, change := range map[string]func(object, metadata map[string]any){
		"/status":                              func(object, _ map[string]any) { object["status"] = map[string]any{"replicas": int64(0)} },
		"/metadata/managedFields":              func(_, metadata map[string]any) { metadata["managedFields"] = []any{map[string]any{}} },
		"/metadata/generation":                 func(_, metadata map[string]any) { metadata["generation"] = int64(9) },
		"/metadata/creationTimestamp":          func(_, metadata map[string]any) { metadata["creationTimestamp"] = "2020-01-01T00:00:00Z" },
		"/metadata/selfLink":                   func(_, metadata map[string]any) { metadata["selfLink"] = "/web" },
		"/metadata/deletionTimestamp":          func(_, metadata map[string]any) { metadata["deletionTimestamp"] = "2026-01-02T00:00:00Z" },
		"/metadata/deletionGracePeriodSeconds": func(_, metadata map[string]any) { metadata["deletionGracePeriodSeconds"] = int64(0) },
	} {
		for _, dryRun := range []bool{false, true} {
			stored()
			err := send(dryRun, change)
			require.Equal(t, "INVALID_REQUEST", resourcev2.ErrorCode(err), "%s, dry run %t", pointer, dryRun)
			require.Equal(t, []string{pointer}, resourcetest.Pointers(err))
			require.NotContains(t, api.methods(), http.MethodPut, pointer)
		}
	}

	stored()
	require.NoError(t, send(false, func(_, _ map[string]any) {}))
	require.EqualValues(t, 4, api.stored(t, path)["spec"].(map[string]any)["replicas"])
	stored()
	require.NoError(t, send(false, func(object, metadata map[string]any) {
		delete(object, "status")
		delete(metadata, "generation")
		delete(metadata, "creationTimestamp")
	}), "a member the body leaves out is not a change of it")

	// A body that names no revision is written under the one that was checked.
	unversioned := func(_, metadata map[string]any) { delete(metadata, "resourceVersion") }
	stored()
	require.NoError(t, send(false, unversioned))
	require.Equal(t, "3", api.requests()[1].Body["metadata"].(map[string]any)["resourceVersion"])
	stored()
	api.afterRead[path] = func(object map[string]any) { object["metadata"].(map[string]any)["resourceVersion"] = "4" }
	require.Equal(t, "CONFLICT", resourcev2.ErrorCode(send(false, unversioned)), "another writer came between the read and the write")

	// A body of another revision or another object than the one held is a conflict, before anything is written: what it says of the
	// server's places cannot be compared. The cluster takes "0" for no revision at all and would store the body.
	for name, change := range map[string]func(object, metadata map[string]any){
		"an older revision": func(_, metadata map[string]any) { metadata["resourceVersion"] = "2" },
		"revision zero": func(_, metadata map[string]any) {
			metadata["resourceVersion"], metadata["managedFields"] = "0", []any{map[string]any{}}
		},
		"another object": func(_, metadata map[string]any) { metadata["uid"] = "other-uid" },
	} {
		stored()
		require.Equal(t, "CONFLICT", resourcev2.ErrorCode(send(false, change)), name)
		require.NotContains(t, api.methods(), http.MethodPut, name)
	}
}

// The cluster may store a value in another form, or a default in place of what was removed. The write is made, so it
// is a success, and its answer is what was stored.
func TestKubernetesPatchAnswersWhatTheClusterStored(t *testing.T) {
	api := newWriteAPI("v1.34.0")
	h := startWrites(t, api)
	path := writeDeployments + "/web"
	spec := func(object map[string]any) map[string]any { return object["spec"].(map[string]any) }

	for name, test := range map[string]struct {
		server func(stored, next map[string]any)
		change resourcev2.FieldChange
		member string
		stored resourcev2.Value
	}{
		"a quantity in its canonical form": {
			func(_, next map[string]any) { spec(next)["cpu"] = "1" },
			setChange(t, "1000m", "spec", "cpu"), "cpu", resourcev2.Value{Kind: "string", String: "1"},
		},
		"the default of a removed field": {
			func(_, next map[string]any) { spec(next)["replicas"] = int64(1) },
			resourcev2.FieldChange{Path: resourcev2.FieldPath{"spec", "replicas"}, Remove: true}, "replicas", resourcev2.Value{Kind: "int64", Int: "1"},
		},
	} {
		t.Run(name, func(t *testing.T) {
			api.put(t, path, "apps/v1", "Deployment", deploymentMembers())
			api.server[path] = test.server
			api.reset()
			record, err := h.client.MutatePatch(h.ctx, h.patch(deploymentType, "web", test.change))
			require.NoError(t, err)
			require.Equal(t, test.stored, record.Body.Map["spec"].Map[test.member])
			require.Equal(t, []string{http.MethodGet, http.MethodPut}, api.methods())
		})
	}
}

func TestKubernetesDryRunIsNotTracedAsAWrite(t *testing.T) {
	reg, err := registry.LoadFile("../../../telemetry/registry.yaml")
	require.NoError(t, err)
	recorder := telemetrytest.NewRecorder()
	t.Cleanup(func() { _ = recorder.Close(context.Background()) })
	previous := otel.GetTracerProvider()
	otel.SetTracerProvider(recorder.TracerProvider())
	t.Cleanup(func() { otel.SetTracerProvider(previous) })
	core, logs := observer.New(zap.DebugLevel)
	t.Cleanup(zap.ReplaceGlobals(zap.New(core)))

	api := newWriteAPI("v1.34.0")
	h := startWrites(t, api)
	path := writeDeployments + "/web"
	api.put(t, path, "apps/v1", "Deployment", deploymentMembers())
	api.refuse[path] = metav1.Status{Code: http.StatusForbidden, Reason: metav1.StatusReasonForbidden}
	request := h.patch(deploymentType, "web", setChange(t, int64(5), "spec", "replicas"))
	request.DryRun = true
	_, err = h.client.MutateDryRun(h.ctx, request)
	require.Error(t, err)

	require.Zero(t, logs.FilterMessage("native resource mutation failed").Len(), "no write failed")
	failed := logs.FilterMessage("native resource dry run failed")
	require.NotZero(t, failed.Len())
	for _, entry := range failed.All() {
		require.Less(t, entry.Level, zap.ErrorLevel)
	}
	var dryRuns int
	for _, span := range recorder.Spans() {
		if span.Name() != "kubernetes.resource.update" {
			continue
		}
		for _, attribute := range span.Attributes() {
			if string(attribute.Key) == "dry_run" && attribute.Value.AsBool() {
				dryRuns++
				require.Empty(t, telemetrytest.CheckSpans(append(recorder.Spans()[:0:0], span), reg))
			}
		}
	}
	require.Equal(t, 1, dryRuns)
}
