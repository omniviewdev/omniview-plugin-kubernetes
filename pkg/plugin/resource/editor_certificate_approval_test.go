package resource

import (
	"context"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"maps"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	authorizationv1 "k8s.io/api/authorization/v1"
	certificatesv1 "k8s.io/api/certificates/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	clienttesting "k8s.io/client-go/testing"
)

// grants answers the person's access reviews: allowed for exactly these "group/resource/subresource verb name", as RBAC matches a resource name, to the letter.
func grants(client *fake.Clientset, allowed ...string) {
	client.PrependReactor("create", "selfsubjectaccessreviews", func(action clienttesting.Action) (bool, runtime.Object, error) {
		review := action.(clienttesting.CreateAction).GetObject().(*authorizationv1.SelfSubjectAccessReview)
		asked := review.Spec.ResourceAttributes
		for _, one := range allowed {
			if one == asked.Group+"/"+asked.Resource+"/"+asked.Subresource+" "+asked.Verb+" "+asked.Name {
				review.Status.Allowed = true
			}
		}
		return true, review, nil
	})
}

// What cert-manager's own approver role grants: every issuer of a kind, by the wildcard name.
var certApprover = []string{"cert-manager.io/certificaterequests/status update ", "cert-manager.io/signers/ approve issuers.cert-manager.io/*"}

func certificateRequestFixture(t *testing.T, conditions ...any) (nativeType, *clients.ClientSet, *dynamicfake.FakeDynamicClient, *fake.Clientset) {
	t.Helper()
	binding := editorTestBinding("cert-manager.io", "v1", "certificaterequests", "CertificateRequest", true)
	binding.Subresources["status"] = metav1.APIResource{Verbs: metav1.Verbs{"update"}}
	object := &unstructured.Unstructured{Object: map[string]any{"apiVersion": "cert-manager.io/v1", "kind": "CertificateRequest", "metadata": map[string]any{"name": "tls-1", "namespace": "team", "resourceVersion": "7"}, "spec": map[string]any{"issuerRef": map[string]any{"name": "ca"}, "request": base64.StdEncoding.EncodeToString(certificateRequestPEM(t, x509.CertificateRequest{Subject: pkix.Name{CommonName: "app"}}))}, "status": map[string]any{"conditions": conditions}}}
	dynamic := dynamicfake.NewSimpleDynamicClient(runtime.NewScheme(), object)
	kube := fake.NewSimpleClientset()
	return binding, &clients.ClientSet{DynamicClient: dynamic, KubeClient: kube}, dynamic, kube
}

func askCertificate(t *testing.T, client *clients.ClientSet, binding nativeType, action, name string, scope []resourcev2.ScopeEntry, input map[string]any) (resourcev2.Value, error) {
	t.Helper()
	reference := resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{ID: name, Scope: scope}}
	// A decision that is given the version alone is given what the request asks for as the page reads it, just before.
	if (action == certificateApproveAction || action == certificateDenyAction) && len(input) == 1 {
		facts, err := editorAction(context.Background(), client, binding, resourcev2.ActionRequest{Action: certificateFactsAction, Reference: reference, Input: editorTestValue(t, map[string]any{})})
		require.NoError(t, err)
		for _, fact := range decidedFacts {
			if said, ok := facts.Map[fact]; ok {
				input = maps.Clone(input)
				input[fact] = said.String
			}
		}
	}
	return editorAction(context.Background(), client, binding, resourcev2.ActionRequest{Action: action, Reference: reference, Input: editorTestValue(t, input)})
}

var teamScope = []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "team"}}

func TestACertificateRequestIsApprovedAndDeniedByActionsOfTheirOwn(t *testing.T) {
	for action, decided := range map[string]string{"kubernetes.certificate-request-approve.v1": "Approved", "kubernetes.certificate-request-deny.v1": "Denied"} {
		t.Run(action, func(t *testing.T) {
			binding, client, dynamic, kube := certificateRequestFixture(t)
			grants(kube, certApprover...)

			_, err := askCertificate(t, client, binding, action, "tls-1", teamScope, map[string]any{"resourceVersion": "7"})
			require.NoError(t, err)

			result, err := dynamic.Resource(binding.GVR).Namespace("team").Get(context.Background(), "tls-1", metav1.GetOptions{})
			require.NoError(t, err)
			conditions, _, _ := unstructured.NestedSlice(result.Object, "status", "conditions")
			require.Len(t, conditions, 1)
			require.Equal(t, decided, conditions[0].(map[string]any)["type"])

			_, err = askCertificate(t, client, binding, action, "tls-1", teamScope, map[string]any{"resourceVersion": "7"})
			require.ErrorContains(t, err, "decided")
		})
	}

	t.Run("a signing request", func(t *testing.T) {
		current := &certificatesv1.CertificateSigningRequest{ObjectMeta: metav1.ObjectMeta{Name: "csr", ResourceVersion: "7"}, Spec: certificatesv1.CertificateSigningRequestSpec{Request: certificateRequestPEM(t, x509.CertificateRequest{Subject: pkix.Name{CommonName: "jane"}})}, Status: certificatesv1.CertificateSigningRequestStatus{Conditions: []certificatesv1.CertificateSigningRequestCondition{{Type: "AdapterObserved", Status: "True"}}}}
		kube := fake.NewSimpleClientset(current)
		binding := editorTestBinding("certificates.k8s.io", "v1", "certificatesigningrequests", "CertificateSigningRequest", false)

		_, err := askCertificate(t, &clients.ClientSet{KubeClient: kube}, binding, "kubernetes.certificate-request-deny.v1", "csr", nil, map[string]any{"resourceVersion": "7"})
		require.NoError(t, err)

		var updated *certificatesv1.CertificateSigningRequest
		for _, action := range kube.Actions() {
			if update, ok := action.(clienttesting.UpdateAction); ok {
				require.Equal(t, "approval", update.GetSubresource())
				updated = update.GetObject().(*certificatesv1.CertificateSigningRequest)
			}
		}
		require.NotNil(t, updated)
		require.Len(t, updated.Status.Conditions, 2)
		require.Equal(t, certificatesv1.CertificateDenied, updated.Status.Conditions[1].Type)
	})
}

// The page hides what the person may not do; where the cluster cannot be asked it shows it, and the write is the judge.
func TestWhetherThePersonMayDecideACertificateRequest(t *testing.T) {
	may := func(value resourcev2.Value) bool { return value.Map["approve"].Bool }
	const access = "kubernetes.certificate-request-access.v1"

	t.Run("an issuer's request", func(t *testing.T) {
		for name, tc := range map[string]struct {
			granted []string
			may     bool
		}{
			"every issuer by the wildcard": {certApprover, true},
			"this issuer alone":            {[]string{certApprover[0], "cert-manager.io/signers/ approve issuers.cert-manager.io/team.ca"}, true},
			"no signer":                    {certApprover[:1], false},
			"no write of the status":       {certApprover[1:], false},
		} {
			t.Run(name, func(t *testing.T) {
				binding, client, _, kube := certificateRequestFixture(t)
				grants(kube, tc.granted...)

				result, err := askCertificate(t, client, binding, access, "tls-1", teamScope, map[string]any{})
				require.NoError(t, err)
				require.Equal(t, tc.may, may(result))
			})
		}
	})

	t.Run("a signing request", func(t *testing.T) {
		current := &certificatesv1.CertificateSigningRequest{ObjectMeta: metav1.ObjectMeta{Name: "csr"}, Spec: certificatesv1.CertificateSigningRequestSpec{SignerName: "kubernetes.io/kube-apiserver-client"}}
		binding := editorTestBinding("certificates.k8s.io", "v1", "certificatesigningrequests", "CertificateSigningRequest", false)
		for name, tc := range map[string]struct {
			signer string
			may    bool
		}{"every signer of the domain": {"kubernetes.io/*", true}, "another signer": {"example.com/*", false}} {
			t.Run(name, func(t *testing.T) {
				kube := fake.NewSimpleClientset(current)
				grants(kube, "certificates.k8s.io/certificatesigningrequests/approval update ", "certificates.k8s.io/signers/ approve "+tc.signer)

				result, err := askCertificate(t, &clients.ClientSet{KubeClient: kube}, binding, access, "csr", nil, map[string]any{})
				require.NoError(t, err)
				require.Equal(t, tc.may, may(result))
			})
		}
	})
}

func TestAnIssuerRequestDecisionSaysWhenItsOutcomeIsNotKnown(t *testing.T) {
	for answer, broken := range brokenWrites {
		t.Run(answer, func(t *testing.T) {
			binding, client, dynamic, kube := certificateRequestFixture(t)
			grants(kube, certApprover...)
			dynamic.PrependReactor("update", "certificaterequests", func(clienttesting.Action) (bool, runtime.Object, error) {
				return true, nil, broken.answer
			})

			_, err := askCertificate(t, client, binding, certificateDenyAction, "tls-1", teamScope, map[string]any{"resourceVersion": "7"})

			require.Error(t, err)
			require.Equal(t, broken.unknown, unknownOutcome(err), "%v", err)
		})
	}
}
