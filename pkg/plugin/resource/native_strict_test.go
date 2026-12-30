package resource

import (
	"errors"
	"net/http"
	"strings"
	"testing"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

const misspelt = `The cluster rejected the resource request: unknown field "spec.replcias".`

// strictWrite is one way to send a Deployment whose spec has a member of its own, typo, that the kind does not have.
type strictWrite struct {
	name   string
	path   string
	exists bool
	send   func(h writeHarness, dryRun bool) error
}

func strictWrites(t *testing.T) []strictWrite {
	whole := func(name string, metadata map[string]any) resourcev2.Value {
		metadata["name"], metadata["namespace"] = name, "checkout"
		return editorTestValue(t, map[string]any{"apiVersion": "apps/v1", "kind": "Deployment", "metadata": metadata,
			"spec": map[string]any{"replicas": int64(5), "replcias": "sentinel-value-77d0"}})
	}
	send := func(h writeHarness, request resourcev2.MutationRequest, dryRun bool) error {
		request.DryRun = dryRun
		write := h.client.Mutate
		switch {
		case dryRun:
			write = h.client.MutateDryRun
		case request.Patch != nil:
			write = h.client.MutatePatch
		}
		_, err := write(h.ctx, request)
		return err
	}
	return []strictWrite{
		{"a create", writeDeployments + "/fresh", false, func(h writeHarness, dryRun bool) error {
			request := h.request(deploymentType, "fresh", "create")
			request.Input = whole("fresh", map[string]any{})
			return send(h, request, dryRun)
		}},
		{"an update of the whole object", writeDeployments + "/web", true, func(h writeHarness, dryRun bool) error {
			request := h.request(deploymentType, "web", "update")
			request.Input = whole("web", map[string]any{"uid": "web-uid", "resourceVersion": "3"})
			return send(h, request, dryRun)
		}},
		{"a patch", writeDeployments + "/web", true, func(h writeHarness, dryRun bool) error {
			return send(h, h.patch(deploymentType, "web", setChange(t, "sentinel-value-77d0", "spec", "replcias")), dryRun)
		}},
	}
}

// A member that the kind does not have is refused, in the same words by every write, and nothing is stored.
func TestKubernetesWriteOfAnUnknownFieldIsRefusedAndNamed(t *testing.T) {
	api := newWriteAPI("v1.34.0")
	h := startWrites(t, api)
	for _, write := range strictWrites(t) {
		api.unknown = map[string][]string{write.path: {"spec.replcias"}}
		for name, dryRun := range map[string]bool{"": false, ", tried": true} {
			t.Run(write.name+name, func(t *testing.T) {
				var before map[string]any
				if write.exists {
					api.put(t, write.path, "apps/v1", "Deployment", deploymentMembers())
					before = api.stored(t, write.path)
				}
				err := write.send(h, dryRun)
				var refused *resourcev2.ResourceOperationError
				require.ErrorAs(t, err, &refused)
				require.Equal(t, "INVALID_REQUEST", refused.Code)
				require.Equal(t, misspelt, refused.Message)
				require.Equal(t, map[string]string{"/spec/replcias": "unknown field"}, refused.Fields)
				require.NotContains(t, err.Error(), "sentinel-value")
				if !dryRun {
					require.True(t, resourcev2.IsWriteRefused(err), "nothing was written")
				}
				if write.exists {
					require.Equal(t, before, api.stored(t, write.path))
				} else {
					require.NotContains(t, api.objects, write.path)
				}
			})
		}
	}
}

// An API server from before the option does as it always did: it stores the object without the member.
func TestKubernetesWriteToAServerThatDoesNotKnowStrictValidationIsMade(t *testing.T) {
	api := newWriteAPI("v1.34.0")
	api.ignoresFieldValidation = true
	h := startWrites(t, api)
	for _, write := range strictWrites(t) {
		t.Run(write.name, func(t *testing.T) {
			api.unknown = map[string][]string{write.path: {"spec.replcias"}}
			if write.exists {
				api.put(t, write.path, "apps/v1", "Deployment", deploymentMembers())
			}
			require.NoError(t, write.send(h, false))
			require.NotContains(t, api.stored(t, write.path)["spec"], "replcias")
		})
	}
}

// A definition that keeps unknown members has none that the server refuses.
func TestKubernetesWriteOfAKindThatKeepsUnknownFieldsIsMade(t *testing.T) {
	api := newWriteAPI("v1.34.0")
	h := startWrites(t, api)
	request := h.request("k8s:cert-manager.io/certificates", "free", "create")
	request.Input = editorTestValue(t, map[string]any{"apiVersion": "cert-manager.io/v1", "kind": "Certificate",
		"metadata": map[string]any{"name": "free", "namespace": "checkout"}, "spec": map[string]any{"anything": map[string]any{"goes": "here"}}})
	_, err := h.client.Mutate(h.ctx, request)
	require.NoError(t, err)
	require.Equal(t, map[string]any{"anything": map[string]any{"goes": "here"}}, api.stored(t, writeCertificates+"/free")["spec"])
	require.Equal(t, "Strict", api.requests()[0].Query.Get("fieldValidation"))
}

// An object can hold a member that its kind has no more. A patch of another place is refused for it: the sentence names it, and no place of the patch is marked.
func TestKubernetesPatchOfAnObjectThatHoldsAnUnknownFieldNamesThatField(t *testing.T) {
	api := newWriteAPI("v1.34.0")
	h := startWrites(t, api)
	path := writeDeployments + "/web"
	api.put(t, path, "apps/v1", "Deployment", map[string]any{"spec": map[string]any{"replicas": int64(3), "replcias": int64(4)}})
	api.unknown = map[string][]string{path: {"spec.replcias"}}
	_, err := h.client.MutatePatch(h.ctx, h.patch(deploymentType, "web", setChange(t, int64(5), "spec", "replicas")))
	var refused *resourcev2.ResourceOperationError
	require.ErrorAs(t, err, &refused)
	require.Equal(t, misspelt, refused.Message)
	require.Empty(t, refused.Fields)
	require.Equal(t, []string{http.MethodGet, http.MethodPut}, api.methods())
}

func TestStrictRefusalSaysEachFieldAndNothingElseOfTheServers(t *testing.T) {
	deployments := schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"}
	for name, tc := range map[string]struct {
		message string
		said    string
		fields  map[string]string
	}{
		"several, one in a list, one under a secret's name": {
			strictRefusal(`unknown field "spec.template.spec.containers[1].imge", duplicate field "spec.replicas", unknown field "spec.secretKeyRef.nme"`).Message,
			`The cluster rejected the resource request: unknown field "spec.template.spec.containers[1].imge"; duplicate field "spec.replicas"; unknown field "spec.secretKeyRef.nme".`,
			map[string]string{"/spec/template/spec/containers/1/imge": "unknown field", "/spec/replicas": "duplicate", "/spec/secretKeyRef/nme": "unknown field"},
		},
		"a name that is no member's": {strictRefusal(`unknown field "spec.a sentence \"of\" words"`).Message, "The cluster rejected the resource request.", nil},
		"one that cannot be shown, beside one that can": {strictRefusal(`unknown field "spec.größe", unknown field "spec.replcias"`).Message,
			`The cluster rejected the resource request: unknown field "spec.replcias"; and another field that cannot be shown.`, map[string]string{"/spec/replcias": "unknown field"}},
		// A custom resource's names come as they are, a quotation mark too: no part of one is taken for a field.
		"several that cannot be shown": {strictRefusal(`unknown field "spec.a"b", unknown field "spec.a: b", unknown field "spec.` + strings.Repeat("x", 200) + `", unknown field "spec.c"`).Message,
			`The cluster rejected the resource request: unknown field "spec.c"; and 3 other fields that cannot be shown.`, map[string]string{"/spec/c": "unknown field"}},
		"the same field twice": {strictRefusal(`unknown field "spec.a", unknown field "spec.a", duplicate field "spec.a"`).Message,
			`The cluster rejected the resource request: unknown field "spec.a"; duplicate field "spec.a".`, map[string]string{"/spec/a": "unknown field"}},
		"more than a sentence holds": {strictRefusal(`unknown field "spec.` + strings.Repeat("x", 150) + `", unknown field "spec.` + strings.Repeat("y", 150) + `"`).Message,
			`The cluster rejected the resource request: unknown field "spec.` + strings.Repeat("x", 150) + `"; and another field that cannot be shown.`,
			map[string]string{"/spec/" + strings.Repeat("x", 150): "unknown field", "/spec/" + strings.Repeat("y", 150): "unknown field"}},
		"another bad request":    {`the object provided is unrecognized: sentinel: unknown field "spec.x"`, "The cluster rejected the resource request.", nil},
		"a webhook that says so": {`admission webhook "guard.example.com" denied the request: strict decoding error: unknown field "spec.x"`, `Admission webhook "guard.example.com" denied the request.`, nil},
	} {
		t.Run(name, func(t *testing.T) {
			status := metav1.Status{Status: metav1.StatusFailure, Code: http.StatusBadRequest, Reason: metav1.StatusReasonBadRequest, Message: tc.message}
			err := nativeRefusal(&apierrors.StatusError{ErrStatus: status}, deployments, nil)
			var refused *resourcev2.ResourceOperationError
			if !errors.As(err, &refused) {
				require.ErrorAs(t, classifyResourceError(err), &refused)
			}
			require.Equal(t, "INVALID_REQUEST", refused.Code)
			require.Equal(t, tc.said, refused.Message)
			require.Equal(t, tc.fields, refused.Fields)
		})
	}
}
