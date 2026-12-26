package resource

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	clienttesting "k8s.io/client-go/testing"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

func said(t *testing.T, err error) *resourcev2.ResourceOperationError {
	t.Helper()
	var out *resourcev2.ResourceOperationError
	require.ErrorAs(t, classifyResourceError(err), &out)
	return out
}

const noRight = `namespaces "default" is forbidden: User "dev@example.com" cannot delete resource "namespaces" in API group "" in the namespace "default"`

// A 403 that is no matter of the person's rights holds whoever sends the request: saying "you do not have permission" of it is false, and the server says why.
func TestOnlyARefusalOfARightIsSaidToBeOne(t *testing.T) {
	rbac := said(t, k8sStatusError(403, noRight))
	require.Equal(t, "FORBIDDEN", rbac.Code)
	require.Equal(t, "You do not have permission to perform this resource operation.", rbac.Message)
	require.NotEmpty(t, rbac.Suggestions)

	for _, sentence := range []string{
		`namespaces "default" is forbidden: this namespace may not be deleted`,
		`pods "web" is forbidden: exceeded quota: compute, requested: cpu=2, used: cpu=8, limited: cpu=8`,
		`admission webhook "policy.example.com" denied the request: deletions are frozen until Monday`,
	} {
		refused := said(t, k8sStatusError(403, sentence))
		// Not FORBIDDEN: a host words that class itself, and would show none of the server's sentence.
		require.Equal(t, "INVALID_REQUEST", refused.Code, sentence)
		require.Equal(t, "Request refused", refused.Title, sentence)
		require.Equal(t, sentence, refused.Message)
		require.Empty(t, refused.Suggestions, sentence)
	}
}

func TestARefusedAndAConflictingWriteSayWhatTheServerSaid(t *testing.T) {
	invalid := `Deployment.apps "web" is invalid: spec.replicas: Invalid value: -1: must be greater than or equal to 0`
	require.Equal(t, invalid, said(t, k8sStatusError(422, invalid)).Message)
	conflict := `Operation cannot be fulfilled on deployments.apps "web": the object has been modified; please apply your changes to the latest version and try again`
	refused := said(t, k8sStatusError(409, conflict))
	require.Equal(t, "CONFLICT", refused.Code)
	require.Equal(t, conflict, refused.Message)

	long := said(t, k8sStatusError(422, "no:\n\t"+strings.Repeat("é ", 600)+"\x00"))
	require.LessOrEqual(t, len(long.Message), 512)
	require.True(t, strings.HasPrefix(long.Message, "no: é é"))
	require.True(t, strings.HasSuffix(long.Message, "…"))
	require.Equal(t, "The cluster rejected the resource request.", said(t, k8sStatusError(422, "")).Message)
}

// A webhook can echo what it was sent.
func TestASentenceThatMayHoldASecretIsNotRepeated(t *testing.T) {
	for _, sentence := range []string{
		`Secret "db" is invalid: data[key]: Invalid value: "hunter2": must be base64`,
		`admission webhook "w" denied the request: password hunter2 is too short`,
		`admission webhook "w" denied the request: object {"data":{"key":"aHVudGVyMg=="}}`,
		`admission webhook "w" denied the request: env DB_URL=postgres://admin:hunter2@db:5432 is not allowed`,
		`admission webhook "w" denied the request: value Zm9vYmFyYmF6MTIzNDU2Nzg5MEFCQ0RFRkdISUpL is not allowed`,
		`Deployment.apps "web" is invalid: spec.template: Invalid value: map[string]string{"a":"hunter2"}: not allowed`,
	} {
		for code, fixed := range map[int32]string{
			403: "The cluster refused this request.",
			409: "The resource operation conflicts with the current cluster state.",
			422: "The cluster rejected the resource request.",
		} {
			refusal := sentence
			// A 403 is a rule's in this form; any other is taken for a right's, whose sentence is fixed anyway.
			if code == 403 {
				refusal = `pods "web" is forbidden: ` + sentence
			}
			require.Equal(t, fixed, said(t, k8sStatusError(code, refusal)).Message, refusal)
		}
	}
}

// A refusal of a save that names no field of it goes on to the classifier: it is not repeated where it quotes what was typed.
func TestARefusedPatchThatQuotesWhatWasTypedIsNotRepeated(t *testing.T) {
	configMaps := schema.GroupVersionResource{Version: "v1", Resource: "configmaps"}
	typed := resourcev2.Value{Kind: "string", String: "correct-horse"}
	patch := []resourcev2.FieldChange{{Path: resourcev2.FieldPath{"data", "key"}, Value: &typed}}
	for reason, repeated := range map[string]bool{"at least one owner is needed": true, "correct-horse is too short": false} {
		refused := said(t, nativeRefusal(k8sStatusError(422, reason), configMaps, patch))
		require.Equal(t, repeated, refused.Message == reason, "%q: %q", reason, refused.Message)
		require.NotContains(t, refused.Message, "correct-horse")
	}
}

// A proxy or an authorizer may word a refusal of a right in another way: it is not taken for a rule.
func TestA403OfAnUnknownFormIsARightsRefusal(t *testing.T) {
	require.Equal(t, "FORBIDDEN", said(t, k8sStatusError(403, "access denied by the proxy")).Code)
}

// A webhook that refuses a write of a Secret may quote a value with nothing around it that says what it is.
func TestARefusedWriteOfASecretRepeatsNothing(t *testing.T) {
	secrets := schema.GroupVersionResource{Version: "v1", Resource: "secrets"}
	object := boundaryObject("native-name", "selected")
	object.SetKind("Secret")
	backend := boundaryClient()
	backend.PrependReactor("get", "secrets", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, object, nil
	})
	backend.PrependReactor("delete", "secrets", func(clienttesting.Action) (bool, runtime.Object, error) {
		refusal := apierrors.NewForbidden(secrets.GroupResource(), "native-name", errors.New("no"))
		refusal.ErrStatus.Message = `admission webhook "w" denied the request: value hunter2 is in use`
		refusal.ErrStatus.Reason = metav1.StatusReasonForbidden
		return true, nil, refusal
	})
	request := boundaryMutation(t, "delete")
	request.Input = resourcev2.Value{Kind: "null"}

	_, err := NativeMutate(context.Background(), nil, backend, secrets, "Secret", true, []string{"delete"}, request, boundaryRepresentation())

	refused := said(t, err)
	require.Equal(t, "The cluster refused this request.", refused.Message)
}
