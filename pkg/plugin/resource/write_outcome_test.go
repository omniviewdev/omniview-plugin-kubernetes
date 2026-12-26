package resource

import (
	"context"
	"crypto/x509"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/utils/tie"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	appsv1 "k8s.io/api/apps/v1"
	certificatesv1 "k8s.io/api/certificates/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/kubernetes/scheme"
	clienttesting "k8s.io/client-go/testing"
)

// unknownOutcome says whether err tells the host that what was asked may have been done.
func unknownOutcome(err error) bool {
	var unknown interface{ ActionOutcomeUnknown() bool }
	return errors.As(err, &unknown) && unknown.ActionOutcomeUnknown()
}

// brokenWrites are the answers of a cluster to a write: what broke after it may have been made, and its own refusal.
var brokenWrites = map[string]struct {
	answer  error
	unknown bool
}{
	"the reply is cut":  {errors.New("read: connection reset by peer"), true},
	"a server error":    {apierrors.NewInternalError(errors.New("etcd")), true},
	"a server timeout":  {apierrors.NewServerTimeout(schema.GroupResource{Resource: "pods"}, "update", 1), true},
	"a request timeout": {context.DeadlineExceeded, true},
	"forbidden":         {apierrors.NewForbidden(schema.GroupResource{Resource: "pods"}, "native-name", errors.New("no")), false},
	"too many requests": {apierrors.NewTooManyRequests("slow down", 1), false},
	// What the plugin refused itself never left it: the cluster guard, and a login that is not there.
	"refused by the cluster guard": {tie.RefuseRequest(httptest.NewRequest(http.MethodPost, "https://cluster", nil), errClusterChanged), false},
	"refused for want of a login":  {tie.RefuseRequest(httptest.NewRequest(http.MethodPost, "https://cluster", nil), resourcev2.NewError("UNAUTHORIZED", "The credential of this connection is not available.")), false},
}

func TestAMutationSaysWhenItsOutcomeIsNotKnown(t *testing.T) {
	for name, broken := range brokenWrites {
		for _, operation := range []string{"create", "update", "delete"} {
			t.Run(name+"/"+operation, func(t *testing.T) {
				backend := boundaryClient()
				if operation != "create" {
					backend = boundaryClient(boundaryObject("native-name", "selected"))
				}
				backend.PrependReactor(operation, "pods", func(clienttesting.Action) (bool, runtime.Object, error) {
					return true, nil, broken.answer
				})
				_, err := NativeMutate(context.Background(), nil, backend, boundaryGVR, "Pod", true, []string{operation}, boundaryMutation(t, operation), boundaryRepresentation())
				require.Error(t, err)
				require.Equal(t, broken.unknown, unknownOutcome(err), "%v", err)
			})
		}
	}
}

// A reply that cannot be read after the write was stored says nothing of whether it was.
func TestAReplyThatCannotBeReadAfterTheWriteIsUnknown(t *testing.T) {
	backend := boundaryClient()
	backend.PrependReactor("create", "pods", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, boundaryObject("", "selected"), nil
	})
	_, err := NativeMutate(context.Background(), nil, backend, boundaryGVR, "Pod", true, []string{"create"}, boundaryMutation(t, "create"), boundaryRepresentation())
	require.Error(t, err)
	require.True(t, unknownOutcome(err), "%v", err)
}

func TestAnEditorWriteSaysWhenItsOutcomeIsNotKnown(t *testing.T) {
	csr := &certificatesv1.CertificateSigningRequest{ObjectMeta: metav1.ObjectMeta{Name: "csr", ResourceVersion: "7"}, Spec: certificatesv1.CertificateSigningRequestSpec{Request: certificateRequestPEM(t, x509.CertificateRequest{})}}
	pod := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "selected", UID: "uid-1", ResourceVersion: "3"}}
	account := &corev1.ServiceAccount{ObjectMeta: metav1.ObjectMeta{Name: "build", Namespace: "selected", UID: "uid-2"}}
	scoped := []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "selected"}}
	writes := map[string]struct {
		verb, resource string
		object         runtime.Object
		binding        nativeType
		request        resourcev2.ActionRequest
	}{
		"approve": {
			"update", "certificatesigningrequests", csr, editorTestBinding("certificates.k8s.io", "v1", "certificatesigningrequests", "CertificateSigningRequest", false),
			resourcev2.ActionRequest{Reference: resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{ID: "csr"}}, Action: certificateApproveAction,
				Input: editorTestValue(t, map[string]any{"resourceVersion": "7", "subject": "None", "groups": "None", "names": "None", "usages": "None", "requestor": "Not recorded", "duration": "The signer's default"})},
		},
		"evict": {
			"create", "pods", pod, editorTestBinding("", "v1", "pods", "Pod", true),
			resourcev2.ActionRequest{Reference: resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{ID: "web", Scope: scoped}}, Action: "kubernetes.pod-eviction.v1",
				Input: editorTestValue(t, map[string]any{"metadata": map[string]any{"name": "web"}})},
		},
		"token": {
			"create", "serviceaccounts", account, editorTestBinding("", "v1", "serviceaccounts", "ServiceAccount", true),
			resourcev2.ActionRequest{Reference: resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{ID: "build", Scope: scoped}}, Action: "kubernetes.service-account-token.v1",
				Input: editorTestValue(t, map[string]any{"apiVersion": "authentication.k8s.io/v1", "kind": "TokenRequest", "spec": map[string]any{}})},
		},
	}
	for name, write := range writes {
		for answer, broken := range brokenWrites {
			t.Run(name+"/"+answer, func(t *testing.T) {
				client := fake.NewSimpleClientset(write.object)
				reached := false
				client.PrependReactor(write.verb, write.resource, func(action clienttesting.Action) (bool, runtime.Object, error) {
					if action.GetSubresource() == "" {
						return false, nil, nil
					}
					reached = true
					return true, nil, broken.answer
				})
				binding := write.binding
				binding.Subresources = map[string]metav1.APIResource{
					"approval": {Verbs: metav1.Verbs{"update"}}, "eviction": {Verbs: metav1.Verbs{"create"}}, "token": {Verbs: metav1.Verbs{"create"}},
				}
				_, err := editorAction(context.Background(), &clients.ClientSet{KubeClient: client}, binding, write.request)
				require.Error(t, err)
				require.True(t, reached, "%v", err)
				require.Equal(t, broken.unknown, unknownOutcome(err), "%v", err)
			})
		}
	}
}

func TestAScaleAndADataUpdateSayWhenTheirOutcomeIsNotKnown(t *testing.T) {
	for answer, broken := range brokenWrites {
		t.Run("scale/"+answer, func(t *testing.T) {
			backend := dynamicfake.NewSimpleDynamicClient(scheme.Scheme, &appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "selected"}})
			backend.PrependReactor("update", "deployments", func(clienttesting.Action) (bool, runtime.Object, error) { return true, nil, broken.answer })
			request := resourcev2.ActionRequest{Reference: resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{ID: "web"}}, Action: editorScaleUpdate,
				Input: editorTestValue(t, map[string]any{"apiVersion": "autoscaling/v1", "kind": "Scale", "metadata": map[string]any{"name": "web", "resourceVersion": "3"}, "spec": map[string]any{"replicas": int64(2)}})}
			_, err := editorScale(context.Background(), &clients.ClientSet{DynamicClient: backend}, editorTestBinding("apps", "v1", "deployments", "Deployment", true), request, "selected")
			require.Error(t, err)
			require.Equal(t, broken.unknown, unknownOutcome(editorSafeError(err)), "%v", err)
			// What may have been done is not told as rejected.
			if broken.unknown {
				require.NotContains(t, editorSafeError(err).Error(), "rejected")
			}
		})
	}
}

func TestADataUpdateSaysWhenItsOutcomeIsNotKnown(t *testing.T) {
	for answer, broken := range brokenWrites {
		t.Run(answer, func(t *testing.T) {
			client := fake.NewSimpleClientset(sampleConfigMap())
			client.PrependReactor("update", "configmaps", func(clienttesting.Action) (bool, runtime.Object, error) { return true, nil, broken.answer })
			request := configUpdate(t, map[string]any{"resourceVersion": "7", "changes": []any{change("set", "greeting", map[string]any{"value": "hi", "encoding": "text", "base": map[string]any{"value": "hello", "encoding": "text"}})}})
			_, err := call(t, configToken, &clients.ClientSet{KubeClient: client}, request)
			require.Error(t, err)
			require.Equal(t, broken.unknown, unknownOutcome(err), "%v", err)
		})
	}
}

// A Pod with two disruption budgets is refused by the eviction with a 500: nothing was evicted.
func TestAnEvictionRefusedForTwoBudgetsIsNotUnknown(t *testing.T) {
	pod := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "selected", UID: "uid-1", ResourceVersion: "3"}}
	client := fake.NewSimpleClientset(pod)
	client.PrependReactor("create", "pods", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewInternalError(errors.New("etcd"))
	})
	answer := &apierrors.StatusError{ErrStatus: metav1.Status{Status: metav1.StatusFailure, Code: http.StatusInternalServerError, Message: "This pod has more than one PodDisruptionBudget, which the eviction subresource does not support."}}
	client.PrependReactor("create", "pods", func(clienttesting.Action) (bool, runtime.Object, error) { return true, nil, answer })
	binding := editorTestBinding("", "v1", "pods", "Pod", true)
	binding.Subresources = map[string]metav1.APIResource{"eviction": {Verbs: metav1.Verbs{"create"}}}
	_, err := editorAction(context.Background(), &clients.ClientSet{KubeClient: client}, binding, resourcev2.ActionRequest{
		Reference: resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{ID: "web", Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "selected"}}}},
		Action:    "kubernetes.pod-eviction.v1", Input: editorTestValue(t, map[string]any{"metadata": map[string]any{"name": "web"}}),
	})
	require.Error(t, err)
	require.False(t, unknownOutcome(err), "%v", err)
}
