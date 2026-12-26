package resource

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	authenticationv1 "k8s.io/api/authentication/v1"
	certificatesv1 "k8s.io/api/certificates/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	kubeclient "k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
	clienttesting "k8s.io/client-go/testing"
)

func editorTestBinding(group, version, plural, kind string, namespaced bool) nativeType {
	return nativeType{GVR: schema.GroupVersionResource{Group: group, Version: version, Resource: plural}, API: metav1.APIResource{Name: plural, Kind: kind, Namespaced: namespaced, Verbs: metav1.Verbs{"create", "list", "get", "update"}}, Descriptor: resourcev2.ResourceType{Type: "k8s:" + group + "/" + plural}, Subresources: map[string]metav1.APIResource{"approval": {Verbs: metav1.Verbs{"update"}}}}
}
func editorTestValue(t testing.TB, input any) resourcev2.Value {
	t.Helper()
	value, err := resourcev2.ValueFromNative(input)
	if err != nil {
		t.Fatal(err)
	}
	return value
}

func TestEditorCatalogSeparatesDiscoverableReadsFromRawProtocols(t *testing.T) {
	deployment := editorTestBinding("apps", "v1", "deployments", "Deployment", true)
	deployment.Subresources["scale"] = metav1.APIResource{Verbs: metav1.Verbs{"get", "update"}}
	role := editorTestBinding("rbac.authorization.k8s.io", "v1", "roles", "Role", true)
	revision := editorTestBinding("pkg.crossplane.io", "v1", "providerrevisions", "ProviderRevision", false)
	revision.API.Verbs = append(revision.API.Verbs, "patch")
	metrics := editorTestBinding("metrics.k8s.io", "v1beta1", "pods", "PodMetrics", true)
	certificateRequest := editorTestBinding("cert-manager.io", "v1", "certificaterequests", "CertificateRequest", true)
	certificateRequest.Subresources["status"] = metav1.APIResource{Verbs: metav1.Verbs{"update"}}

	for _, tc := range []struct {
		binding  nativeType
		id       string
		group    string
		order    int32
		scope    sdkaction.Scope
		effect   sdkaction.Effect
		hidden   bool
		confirms bool
	}{
		{deployment, scaleReplicasAction, "inspection", 20, sdkaction.ScopeInstance, sdkaction.EffectRead, false, false},
		{deployment, "kubernetes.scale.v1", "editor", 50, sdkaction.ScopeInstance, sdkaction.EffectRead, true, false},
		{deployment, "kubernetes.scale-update.v1", "editor", 60, sdkaction.ScopeInstance, sdkaction.EffectWrite, true, false},
		{role, "kubernetes.rbac-permissions.v1", "access", 10, sdkaction.ScopeInstance, sdkaction.EffectRead, false, false},
		{deployment, "kubernetes.workload-rbac-permissions.v1", "access", 20, sdkaction.ScopeInstance, sdkaction.EffectRead, false, false},
		{revision, "kubernetes.crossplane-revision-activation.v1", "editor", 40, sdkaction.ScopeInstance, sdkaction.EffectRead, true, false},
		{revision, "kubernetes.crossplane-apply.v1", "editor", 50, sdkaction.ScopeInstance, sdkaction.EffectDestructive, true, true},
		{metrics, "kubernetes.metrics.v1", "inspection", 10, sdkaction.ScopeType, sdkaction.EffectRead, true, false},
		// Who may approve a certificate request decides who gets a certificate: it is access, not editing.
		{certificateRequest, "kubernetes.cert-manager-approval.v1", "access", 60, sdkaction.ScopeInstance, sdkaction.EffectWrite, true, true},
	} {
		t.Run(tc.id, func(t *testing.T) {
			for _, descriptor := range editorActionDescriptors(tc.binding) {
				if descriptor.ID != tc.id {
					continue
				}
				require.Equal(t, tc.group, descriptor.Group)
				require.Equal(t, tc.order, descriptor.Order)
				require.Equal(t, tc.scope, descriptor.Scope)
				require.Equal(t, tc.effect, descriptor.Effect)
				require.Equal(t, tc.hidden, descriptor.Hidden)
				require.Equal(t, !tc.hidden, descriptor.AgentEligible())
				require.Equal(t, tc.confirms, descriptor.Confirmation != nil)
				return
			}
			t.Fatalf("%s has no action %s", tc.binding.Descriptor.Type, tc.id)
		})
	}
}

func TestEditorNamelessTokenReviewReturnsStatusWithoutBearer(t *testing.T) {
	client := fake.NewSimpleClientset()
	client.PrependReactor("create", "tokenreviews", func(action clienttesting.Action) (bool, runtime.Object, error) {
		review := action.(clienttesting.CreateAction).GetObject().(*authenticationv1.TokenReview)
		if review.Name != "" || review.Spec.Token != "private-bearer" {
			t.Fatal("request lost nameless review or token")
		}
		review.Status.Authenticated = true
		return true, review, nil
	})
	binding := editorTestBinding("authentication.k8s.io", "v1", "tokenreviews", "TokenReview", false)
	result, err := editorAction(context.Background(), &clients.ClientSet{KubeClient: client}, binding, resourcev2.ActionRequest{TypeTarget: &resourcev2.TypeActionTarget{}, Action: editorReview, Input: editorTestValue(t, map[string]any{"apiVersion": "authentication.k8s.io/v1", "kind": "TokenReview", "spec": map[string]any{"token": "private-bearer"}})})
	if err != nil {
		t.Fatal(err)
	}
	if _, exists := result.Map["spec"]; exists {
		t.Fatal("review echoed sensitive input")
	}
	if !result.Map["status"].Map["authenticated"].Bool {
		t.Fatal("real review status missing")
	}
}

func TestEditorCSRApprovalPreservesExistingConditions(t *testing.T) {
	current := &certificatesv1.CertificateSigningRequest{ObjectMeta: metav1.ObjectMeta{Name: "csr", ResourceVersion: "7"}, Status: certificatesv1.CertificateSigningRequestStatus{Conditions: []certificatesv1.CertificateSigningRequestCondition{{Type: "AdapterObserved", Status: "True"}}}}
	client := fake.NewSimpleClientset(current)
	binding := editorTestBinding("certificates.k8s.io", "v1", "certificatesigningrequests", "CertificateSigningRequest", false)
	_, err := editorAction(context.Background(), &clients.ClientSet{KubeClient: client}, binding, resourcev2.ActionRequest{Reference: resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{ID: "csr"}}, Action: "kubernetes.csr-approval.v1", Input: editorTestValue(t, map[string]any{"metadata": map[string]any{"name": "csr", "resourceVersion": "7"}, "status": map[string]any{"conditions": []any{map[string]any{"type": "Approved", "status": "True"}}}})})
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, action := range client.Actions() {
		if update, ok := action.(clienttesting.UpdateAction); ok {
			found = true
			if update.GetSubresource() != "approval" {
				t.Fatal("approval bypassed subresource")
			}
			body := update.GetObject().(*certificatesv1.CertificateSigningRequest)
			if len(body.Status.Conditions) != 2 || body.Status.Conditions[0].Type != "AdapterObserved" {
				t.Fatal("approval erased existing condition")
			}
		}
	}
	if !found {
		t.Fatal("approval never reached Kubernetes")
	}
}

func TestEditorSecretReferenceNegotiationNeverFallsBack(t *testing.T) {
	calls := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if !strings.Contains(r.Header.Get("Accept"), "as=Table") || strings.Contains(r.Header.Get("Accept"), ",application/json") {
			t.Error("unsafe Secret negotiation")
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"SecretList","items":[{"metadata":{"name":"credential"},"data":{"token":"private"}}]}`))
	}))
	defer server.Close()
	binding := editorTestBinding("", "v1", "secrets", "Secret", true)
	_, err := editorReferences(context.Background(), &clients.ClientSet{RESTConfig: &rest.Config{Host: server.URL}, HTTPClient: server.Client()}, binding, "ns", editorTestValue(t, map[string]any{"projection": "secretType"}))
	if err == nil || calls != 1 {
		t.Fatal("Secret lookup accepted full object or retried unsafely")
	}
}

func TestEditorCancelledReferenceDoesNotCallServer(t *testing.T) {
	calls := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { calls++ }))
	defer server.Close()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err := editorReferences(ctx, &clients.ClientSet{RESTConfig: &rest.Config{Host: server.URL}, HTTPClient: server.Client()}, editorTestBinding("", "v1", "secrets", "Secret", true), "ns", editorTestValue(t, map[string]any{}))
	if err == nil || calls != 0 {
		t.Fatal("cancelled lookup reached network")
	}
}

func TestEditorMetadataReferenceReturnsRealEmptyAndDeniedSeparately(t *testing.T) {
	denied := false
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Accept") != "application/json;as=PartialObjectMetadata;g=meta.k8s.io;v=v1" {
			t.Error("metadata negotiation missing")
		}
		if denied {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"apiVersion":"meta.k8s.io/v1","kind":"PartialObjectMetadataList","items":[]}`))
	}))
	defer server.Close()
	client := &clients.ClientSet{RESTConfig: &rest.Config{Host: server.URL}, HTTPClient: server.Client()}
	binding := editorTestBinding("", "v1", "secrets", "Secret", true)
	result, err := editorReferences(context.Background(), client, binding, "team", editorTestValue(t, map[string]any{}))
	if err != nil || len(result.Map["items"].List) != 0 {
		t.Fatal("empty list not returned honestly")
	}
	denied = true
	_, err = editorReferences(context.Background(), client, binding, "team", editorTestValue(t, map[string]any{}))
	if resourcev2.ErrorCode(err) != "FORBIDDEN" {
		t.Fatal("denial turned into empty list")
	}
}

func TestEditorActionsReportOnlyMissingRequiredClients(t *testing.T) {
	reviewBinding := editorTestBinding("authentication.k8s.io", "v1", "tokenreviews", "TokenReview", false)
	reviewRequest := resourcev2.ActionRequest{TypeTarget: &resourcev2.TypeActionTarget{}, Action: editorReview, Input: editorTestValue(t, map[string]any{"apiVersion": "authentication.k8s.io/v1", "kind": "TokenReview", "spec": map[string]any{"token": "private-bearer"}})}
	for _, client := range []*clients.ClientSet{nil, {}} {
		_, err := editorAction(context.Background(), client, reviewBinding, reviewRequest)
		if resourcev2.ErrorCode(err) != "UNAVAILABLE" {
			t.Fatal("missing typed client did not return safe unavailability")
		}
	}
	scaleBinding := editorTestBinding("apps", "v1", "deployments", "Deployment", true)
	scaleBinding.Subresources["scale"] = metav1.APIResource{Verbs: metav1.Verbs{"get"}}
	_, err := editorAction(context.Background(), &clients.ClientSet{KubeClient: fake.NewSimpleClientset()}, scaleBinding, resourcev2.ActionRequest{Reference: resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{ID: "deployment", Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "team"}}}}, Action: "kubernetes.scale.v1", Input: editorTestValue(t, map[string]any{})})
	if resourcev2.ErrorCode(err) != "UNAVAILABLE" {
		t.Fatal("missing dynamic client did not return safe unavailability")
	}
}

func editorTokenRequestFixture(t *testing.T) (nativeType, resourcev2.ActionRequest) {
	t.Helper()
	binding := editorTestBinding("", "v1", "serviceaccounts", "ServiceAccount", true)
	binding.Subresources["token"] = metav1.APIResource{Verbs: metav1.Verbs{"create"}}
	uid := "account-a"
	request := resourcev2.ActionRequest{Reference: resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{ID: "builder", Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "team"}}}, Incarnation: &uid}, Action: "kubernetes.service-account-token.v1", Input: editorTestValue(t, map[string]any{"apiVersion": "authentication.k8s.io/v1", "kind": "TokenRequest", "spec": map[string]any{"audiences": []any{"api"}}})}
	return binding, request
}

func TestEditorTokenRequestBindsUIDAcrossAccountReplacement(t *testing.T) {
	// Emulate the v1.35 TokenREST UID check with its default-on validation gate:
	// account A is replaced by B after GET but before token creation.
	liveUID := types.UID("account-a")
	var mu sync.Mutex
	gets, creates, minted := 0, 0, 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/namespaces/team/serviceaccounts/builder":
			gets++
			_ = json.NewEncoder(w).Encode(&corev1.ServiceAccount{TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "ServiceAccount"}, ObjectMeta: metav1.ObjectMeta{Name: "builder", Namespace: "team", UID: liveUID, ResourceVersion: "1"}})
			liveUID = "account-b"
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/namespaces/team/serviceaccounts/builder/token":
			creates++
			var body authenticationv1.TokenRequest
			if json.NewDecoder(r.Body).Decode(&body) != nil {
				t.Error("invalid typed token request")
				w.WriteHeader(400)
				return
			}
			if body.UID != "account-a" || body.Name != "builder" || body.Namespace != "team" {
				t.Error("token request lost observed service-account identity")
			}
			if body.UID != liveUID {
				w.WriteHeader(http.StatusConflict)
				_ = json.NewEncoder(w).Encode(&metav1.Status{TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "Status"}, Status: metav1.StatusFailure, Reason: metav1.StatusReasonConflict, Code: 409, Message: "service account UID differs"})
				return
			}
			minted++
			_ = json.NewEncoder(w).Encode(&authenticationv1.TokenRequest{})
		default:
			t.Error("unexpected token request route")
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	// This isolated HTTP fixture speaks JSON; production clients may negotiate
	// Kubernetes protobuf. Keep the fixture encoding explicit, not production-only.
	client, err := kubeclient.NewForConfig(&rest.Config{Host: server.URL, ContentConfig: rest.ContentConfig{ContentType: "application/json", AcceptContentTypes: "application/json"}})
	if err != nil {
		t.Fatal(err)
	}
	binding, request := editorTokenRequestFixture(t)
	_, err = editorAction(context.Background(), &clients.ClientSet{KubeClient: client}, binding, request)
	mu.Lock()
	defer mu.Unlock()
	if resourcev2.ErrorCode(err) != "CONFLICT" || gets != 1 || creates != 1 || minted != 0 {
		t.Fatal("account replacement minted a token, retried, or lost conflict")
	}
}

func TestEditorTokenRequestRejectsConflictingBodyUIDBeforeCreate(t *testing.T) {
	client := fake.NewSimpleClientset(&corev1.ServiceAccount{ObjectMeta: metav1.ObjectMeta{Name: "builder", Namespace: "team", UID: "account-a"}})
	binding, request := editorTokenRequestFixture(t)
	request.Input.Map["metadata"] = editorTestValue(t, map[string]any{"uid": "account-b"})
	_, err := editorAction(context.Background(), &clients.ClientSet{KubeClient: client}, binding, request)
	if resourcev2.ErrorCode(err) != "INVALID_REQUEST" {
		t.Fatal("conflicting token body UID accepted")
	}
	for _, action := range client.Actions() {
		if action.GetVerb() == "create" {
			t.Fatal("conflicting body UID reached token endpoint")
		}
	}
}

func TestEditorScaleReadAcceptsTypelessDTOUsingOnlyDynamicClient(t *testing.T) {
	dynamic := dynamicfake.NewSimpleDynamicClient(runtime.NewScheme())
	reads := 0
	dynamic.PrependReactor("get", "deployments", func(action clienttesting.Action) (bool, runtime.Object, error) {
		if action.GetSubresource() != "scale" {
			t.Error("scale read targeted parent instead of scale subresource")
			return false, nil, nil
		}
		reads++
		return true, &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "autoscaling/v1", "kind": "Scale",
			"metadata": map[string]any{"name": "deployment", "namespace": "team", "resourceVersion": "1"},
			"spec":     map[string]any{"replicas": int64(3)},
			"status":   map[string]any{"replicas": int64(0)},
		}}, nil
	})
	binding := editorTestBinding("apps", "v1", "deployments", "Deployment", true)
	binding.Subresources["scale"] = metav1.APIResource{Verbs: metav1.Verbs{"get"}}
	request := resourcev2.ActionRequest{Reference: resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{ID: "deployment", Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "team"}}}}, Action: "kubernetes.scale.v1", Input: editorTestValue(t, map[string]any{})}
	result, err := editorAction(context.Background(), &clients.ClientSet{DynamicClient: dynamic}, binding, request)
	if err != nil || reads != 1 || result.Map["spec"].Map["replicas"].Int != "3" {
		t.Fatal("typeless scale read DTO was rejected or misrouted")
	}

	request.Action = scaleReplicasAction
	result, err = editorAction(t.Context(), &clients.ClientSet{DynamicClient: dynamic}, binding, request)
	require.NoError(t, err)
	require.Equal(t, 2, reads, "each read resolves the scale subresource once")
	require.Equal(t, editorTestValue(t, map[string]any{"currentReplicas": int64(0), "desiredReplicas": int64(3)}), result)
}

func TestScaleReplicaReadRejectsMalformedCounts(t *testing.T) {
	binding := editorTestBinding("apps", "v1", "deployments", "Deployment", true)
	binding.Subresources["scale"] = metav1.APIResource{Verbs: metav1.Verbs{"get"}}
	request := resourcev2.ActionRequest{
		Action: scaleReplicasAction, Input: resourcev2.Value{Kind: "map"},
		Reference: resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{
			ID: "deployment", Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "team"}},
		}},
	}

	for _, tc := range []struct {
		name   string
		spec   any
		status any
	}{
		{"missing current", map[string]any{"replicas": int64(3)}, map[string]any{}},
		{"noninteger desired", map[string]any{"replicas": "private label"}, map[string]any{"replicas": int64(2)}},
		{"missing spec", nil, map[string]any{"replicas": int64(2)}},
		{"oversized desired", map[string]any{"replicas": int64(1 << 31)}, map[string]any{"replicas": int64(2)}},
		{"negative current", map[string]any{}, map[string]any{"replicas": int64(-1)}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dynamic := dynamicfake.NewSimpleDynamicClient(runtime.NewScheme())
			dynamic.PrependReactor("get", "deployments", func(action clienttesting.Action) (bool, runtime.Object, error) {
				require.Equal(t, "scale", action.GetSubresource())
				return true, &unstructured.Unstructured{Object: map[string]any{
					"apiVersion": "autoscaling/v1", "kind": "Scale", "spec": tc.spec, "status": tc.status,
				}}, nil
			})
			result, err := editorAction(t.Context(), &clients.ClientSet{DynamicClient: dynamic}, binding, request)
			require.Equal(t, "UNAVAILABLE", resourcev2.ErrorCode(err))
			require.NotContains(t, err.Error(), "private label")
			require.Zero(t, result, "invalid counts must not become zero or a partial result")
		})
	}
}

func TestEditorScaleUpdateRequiresDiscoveredVerbAndExactTarget(t *testing.T) {
	binding := editorTestBinding("apps", "v1", "deployments", "Deployment", true)
	binding.Subresources["scale"] = metav1.APIResource{Verbs: metav1.Verbs{"get"}}
	parent := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "apps/v1", "kind": "Deployment",
		"metadata": map[string]any{"name": "deployment", "namespace": "team", "uid": "live-uid", "resourceVersion": "7"},
	}}
	dynamic := dynamicfake.NewSimpleDynamicClient(runtime.NewScheme(), parent)
	client := &clients.ClientSet{DynamicClient: dynamic}
	body := func(name, namespace, revision string) resourcev2.Value {
		return editorTestValue(t, map[string]any{
			"apiVersion": "autoscaling/v1", "kind": "Scale",
			"metadata": map[string]any{"name": name, "namespace": namespace, "resourceVersion": revision},
			"spec":     map[string]any{"replicas": int64(5)},
		})
	}
	uid := "live-uid"
	request := resourcev2.ActionRequest{
		Action: "kubernetes.scale-update.v1",
		Reference: resourcev2.ResourceReference{
			Address: resourcev2.ResourceAddress{
				ID: "deployment", Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "team"}},
			},
			Incarnation: &uid,
		},
		Input: body("deployment", "team", "7"),
	}

	_, err := editorAction(t.Context(), client, binding, request)
	require.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
	require.Empty(t, dynamic.Actions(), "the read verb does not authorize scale updates")

	binding.Subresources["scale"] = metav1.APIResource{Verbs: metav1.Verbs{"get", "update"}}
	for _, tc := range []struct {
		name   string
		action string
		input  resourcev2.Value
	}{
		{"editor read with a valid write body", "kubernetes.scale.v1", request.Input},
		{"menu read with a valid write body", scaleReplicasAction, request.Input},
		{"write with a read body", request.Action, editorTestValue(t, map[string]any{})},
		{"no observed revision", request.Action, body("deployment", "team", "")},
		{"different name", request.Action, body("other", "team", "7")},
		{"different namespace", request.Action, body("deployment", "other", "7")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			bad := request
			bad.Action, bad.Input = tc.action, tc.input
			_, err := editorAction(t.Context(), client, binding, bad)
			require.Equal(t, "INVALID_REQUEST", resourcev2.ErrorCode(err))
			require.Empty(t, dynamic.Actions(), "invalid requests must not reach Kubernetes")
		})
	}

	stale := request
	staleUID := "deleted-uid"
	stale.Reference.Incarnation = &staleUID
	_, err = editorAction(t.Context(), client, binding, stale)
	require.Equal(t, "CONFLICT", resourcev2.ErrorCode(err))
	require.Len(t, dynamic.Actions(), 1)
	require.True(t, dynamic.Actions()[0].Matches("get", "deployments"))
	require.Empty(t, dynamic.Actions()[0].GetSubresource())

	dynamic.ClearActions()
	dynamic.PrependReactor("update", "deployments", func(action clienttesting.Action) (bool, runtime.Object, error) {
		return true, action.(clienttesting.UpdateAction).GetObject(), nil
	})
	result, err := editorAction(t.Context(), client, binding, request)
	require.NoError(t, err)
	require.Equal(t, "5", result.Map["spec"].Map["replicas"].Int)

	calls := dynamic.Actions()
	require.Len(t, calls, 2)
	require.True(t, calls[0].Matches("get", "deployments"))
	require.Empty(t, calls[0].GetSubresource())
	require.True(t, calls[1].Matches("update", "deployments"))
	update := calls[1].(clienttesting.UpdateAction)
	require.Equal(t, "scale", update.GetSubresource())
	require.Equal(t, "team", update.GetNamespace())
	scale := update.GetObject().(*unstructured.Unstructured)
	require.Equal(t, "deployment", scale.GetName())
	require.Equal(t, "7", scale.GetResourceVersion(), "Kubernetes must receive the observed version")
}

func TestEditorActionDTORejectsNonObjectWithoutAPICall(t *testing.T) {
	client := fake.NewSimpleClientset()
	binding := editorTestBinding("authentication.k8s.io", "v1", "tokenreviews", "TokenReview", false)
	_, err := editorAction(context.Background(), &clients.ClientSet{KubeClient: client}, binding, resourcev2.ActionRequest{TypeTarget: &resourcev2.TypeActionTarget{}, Action: editorReview, Input: editorTestValue(t, []any{})})
	if resourcev2.ErrorCode(err) != "INVALID_REQUEST" || len(client.Actions()) != 0 {
		t.Fatal("non-object request reached Kubernetes")
	}
}

// The host asks an action of the access group in its own window, whatever a page says, where the action declares that no agent may run it: these give a
// credential or widen who holds one, so each pins the three facts the host reads.
func TestActionsThatGrantAccessAreAskedByTheHost(t *testing.T) {
	account := editorTestBinding("", "v1", "serviceaccounts", "ServiceAccount", true)
	account.Subresources["token"] = metav1.APIResource{Verbs: metav1.Verbs{"create"}}
	request := editorTestBinding("certificates.k8s.io", "v1", "certificatesigningrequests", "CertificateSigningRequest", false)

	for id, binding := range map[string]nativeType{"kubernetes.service-account-token.v1": account, "kubernetes.csr-approval.v1": request} {
		t.Run(id, func(t *testing.T) {
			descriptors := editorActionDescriptors(binding)
			at := slices.IndexFunc(descriptors, func(d sdkaction.Descriptor) bool { return d.ID == id })
			require.NotEqual(t, -1, at)
			require.Equal(t, "access", descriptors[at].Group)
			require.NotNil(t, descriptors[at].Confirmation)
			require.False(t, descriptors[at].AgentEligible(), "Presentation.Agent is false")
			require.NotNil(t, descriptors[at].Presentation)
			require.False(t, *descriptors[at].Presentation.Agent)
		})
	}
}
