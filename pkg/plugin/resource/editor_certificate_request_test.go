package resource

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/base64"
	"encoding/pem"
	"maps"
	"net"
	"slices"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/stretchr/testify/require"
	certificatesv1 "k8s.io/api/certificates/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/client-go/kubernetes/fake"
	clienttesting "k8s.io/client-go/testing"
)

const certificateFacts = "kubernetes.certificate-request-facts.v1"

func certificateRequestPEM(t *testing.T, template x509.CertificateRequest) []byte {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)
	der, err := x509.CreateCertificateRequest(rand.Reader, &template, key)
	require.NoError(t, err)
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE REQUEST", Bytes: der})
}

func signingRequestOf(spec certificatesv1.CertificateSigningRequestSpec) (nativeType, *clients.ClientSet, *fake.Clientset) {
	kube := fake.NewSimpleClientset(&certificatesv1.CertificateSigningRequest{ObjectMeta: metav1.ObjectMeta{Name: "csr", ResourceVersion: "7"}, Spec: spec})
	return editorTestBinding("certificates.k8s.io", "v1", "certificatesigningrequests", "CertificateSigningRequest", false), &clients.ClientSet{KubeClient: kube}, kube
}

func factsOf(t *testing.T, spec certificatesv1.CertificateSigningRequestSpec) map[string]string {
	t.Helper()
	binding, client, _ := signingRequestOf(spec)
	result, err := askCertificate(t, client, binding, certificateFacts, "csr", nil, map[string]any{})
	require.NoError(t, err)
	out := map[string]string{}
	for name, value := range result.Map {
		out[name] = value.String
	}
	return out
}

func TestWhatACertificateRequestAsksFor(t *testing.T) {
	t.Run("everything the request names, and whom it is for", func(t *testing.T) {
		require.Equal(t, map[string]string{
			"cn": "jane", "groups": "dev, ops", "names": "DNS api.example.com, IP 10.0.0.1, email jane@example.com", "nameList": "DNS api.example.com\nIP 10.0.0.1\nemail jane@example.com",
			"usages": "client auth", "requestor": "kubernetes-admin", "duration": "1 day",
		}, factsOf(t, certificatesv1.CertificateSigningRequestSpec{
			Request: certificateRequestPEM(t, x509.CertificateRequest{Subject: pkix.Name{CommonName: "jane", Organization: []string{"dev", "ops"}}, DNSNames: []string{"api.example.com"}, IPAddresses: []net.IP{net.ParseIP("10.0.0.1")}, EmailAddresses: []string{"jane@example.com"}}),
			Usages:  []certificatesv1.KeyUsage{"client auth"}, Username: "kubernetes-admin", ExpirationSeconds: new(int32(86400)),
		}))
	})

	for name, tc := range map[string]struct {
		subject  pkix.Name
		warnings []string
	}{
		"system:masters":           {pkix.Name{CommonName: "jane", Organization: []string{"system:masters"}}, []string{"⚠ system:masters: full control"}},
		"kubeadm's admins":         {pkix.Name{CommonName: "jane", Organization: []string{"kubeadm:cluster-admins"}}, []string{"⚠ kubeadm:cluster-admins: full control"}},
		"a node":                   {pkix.Name{CommonName: "system:node:worker-1", Organization: []string{"system:nodes"}}, []string{"⚠ A node's identity"}},
		"the controller manager":   {pkix.Name{CommonName: "system:kube-controller-manager"}, []string{"⚠ A control plane identity"}},
		"a second name that rules": {pkix.Name{CommonName: "jane", ExtraNames: []pkix.AttributeTypeAndValue{{Type: asn1.ObjectIdentifier{2, 5, 4, 3}, Value: "jane"}, {Type: asn1.ObjectIdentifier{2, 5, 4, 3}, Value: "system:kube-scheduler"}}}, []string{"⚠ A control plane identity"}},
		"a service account":        {pkix.Name{CommonName: "system:serviceaccount:kube-system:clusterrole-aggregation-controller"}, []string{"⚠ A service account's rights"}},
		"two at once, one a line":  {pkix.Name{CommonName: "system:node:a", Organization: []string{"system:masters"}}, []string{"⚠ system:masters: full control", "⚠ A node's identity"}},
	} {
		t.Run("warns of "+name, func(t *testing.T) {
			require.Equal(t, tc.warnings, warningsIn(factsOf(t, certificatesv1.CertificateSigningRequestSpec{Request: certificateRequestPEM(t, x509.CertificateRequest{Subject: tc.subject})})))
		})
	}

	constraints, err := asn1.Marshal(struct{ IsCA bool }{true})
	require.NoError(t, err)
	keyUsage, err := asn1.Marshal(asn1.BitString{Bytes: []byte{0x04}, BitLength: 6})
	require.NoError(t, err)
	for name, spec := range map[string]certificatesv1.CertificateSigningRequestSpec{
		"by its usages":             {Request: certificateRequestPEM(t, x509.CertificateRequest{}), Usages: []certificatesv1.KeyUsage{"cert sign"}},
		"by CA:TRUE in the request": {Request: certificateRequestPEM(t, x509.CertificateRequest{ExtraExtensions: []pkix.Extension{{Id: asn1.ObjectIdentifier{2, 5, 29, 19}, Value: constraints}}})},
		"by the key usage in it":    {Request: certificateRequestPEM(t, x509.CertificateRequest{ExtraExtensions: []pkix.Extension{{Id: asn1.ObjectIdentifier{2, 5, 29, 15}, Value: keyUsage}}})},
	} {
		t.Run("warns of a certificate that may sign others, "+name, func(t *testing.T) {
			require.Equal(t, []string{"⚠ May sign other certificates"}, warningsIn(factsOf(t, spec)))
		})
	}

	t.Run("marks what cannot be seen in a name the requester chose", func(t *testing.T) {
		require.Equal(t, "jane<U+202E>admin", factsOf(t, certificatesv1.CertificateSigningRequestSpec{Request: certificateRequestPEM(t, x509.CertificateRequest{Subject: pkix.Name{CommonName: "jane\u202eadmin"}})})["cn"])
	})

	t.Run("a name of a kind that is not read is said to be there", func(t *testing.T) {
		other, err := asn1.Marshal([]asn1.RawValue{{Class: asn1.ClassContextSpecific, Tag: 8, Bytes: []byte{0x2a, 0x03}}})
		require.NoError(t, err)
		facts := factsOf(t, certificatesv1.CertificateSigningRequestSpec{Request: certificateRequestPEM(t, x509.CertificateRequest{ExtraExtensions: []pkix.Extension{{Id: asn1.ObjectIdentifier{2, 5, 29, 17}, Value: other}}})})
		require.Equal(t, "names of another kind", facts["names"])
		require.Equal(t, "None", facts["cn"])
	})

	t.Run("a request that cannot be parsed says so", func(t *testing.T) {
		facts := factsOf(t, certificatesv1.CertificateSigningRequestSpec{Request: []byte("-----BEGIN CERTIFICATE REQUEST-----\nbm90\n-----END CERTIFICATE REQUEST-----\n"), Username: "kubernetes-admin"})
		for _, name := range []string{"cn", "groups", "names"} {
			require.Equal(t, "Cannot be read: not a certificate signing request", facts[name], name)
		}
		require.Equal(t, "kubernetes-admin", facts["requestor"])
		require.Equal(t, "The signer's default", facts["duration"])
		require.Equal(t, []string{"⚠ The request cannot be read"}, warningsIn(facts))
	})

	t.Run("cert-manager's, which may ask to be an authority", func(t *testing.T) {
		binding, client, dynamic, _ := certificateRequestFixture(t)
		object, err := dynamic.Resource(binding.GVR).Namespace("team").Get(context.Background(), "tls-1", metav1.GetOptions{})
		require.NoError(t, err)
		require.NoError(t, unstructured.SetNestedField(object.Object, base64.StdEncoding.EncodeToString(certificateRequestPEM(t, x509.CertificateRequest{Subject: pkix.Name{CommonName: "ca"}})), "spec", "request"))
		require.NoError(t, unstructured.SetNestedField(object.Object, true, "spec", "isCA"))
		require.NoError(t, unstructured.SetNestedField(object.Object, "2160h", "spec", "duration"))
		require.NoError(t, unstructured.SetNestedField(object.Object, "system:serviceaccount:team:app", "spec", "username"))
		_, err = dynamic.Resource(binding.GVR).Namespace("team").Update(context.Background(), object, metav1.UpdateOptions{})
		require.NoError(t, err)

		result, err := askCertificate(t, client, binding, certificateFacts, "tls-1", teamScope, map[string]any{})
		require.NoError(t, err)
		require.Equal(t, "ca", result.Map["cn"].String)
		require.Equal(t, "digital signature, key encipherment (default), certificate authority", result.Map["usages"].String)
		require.Equal(t, "⚠ May sign other certificates", result.Map["Warning"].String)
		require.Equal(t, "2160h", result.Map["duration"].String)
		require.Equal(t, "system:serviceaccount:team:app", result.Map["requestor"].String)
	})
}

// The host's question lists what an action was given: the decision takes what the request asks for, and refuses anything else than it reads itself.
func TestACertificateDecisionIsOfWhatItsQuestionSaid(t *testing.T) {
	spec := certificatesv1.CertificateSigningRequestSpec{Request: certificateRequestPEM(t, x509.CertificateRequest{Subject: pkix.Name{CommonName: "jane", Organization: []string{"system:masters"}}}), Username: "kubernetes-admin"}
	said := map[string]any{"resourceVersion": "7", "cn": "jane", "groups": "system:masters", "names": "None", "requestor": "kubernetes-admin", "usages": "None", "duration": "The signer's default", "Warning": "⚠ system:masters: full control"}

	binding, client, kube := signingRequestOf(spec)
	for name, wrong := range map[string]any{"cn": "john", "groups": "dev", "names": "DNS a", "requestor": "someone", "usages": "client auth", "duration": "1 day", "Warning": nil} {
		input := map[string]any{}
		for key, value := range said {
			input[key] = value
		}
		if input[name] = wrong; wrong == nil {
			delete(input, name)
		}
		_, err := askCertificate(t, client, binding, certificateApproveAction, "csr", nil, input)
		require.ErrorContains(t, err, "changed", name)
	}
	for _, action := range kube.Actions() {
		require.NotEqual(t, "update", action.GetVerb())
	}

	// Nothing else is given to the question either, such as words that would reassure.
	with := maps.Clone(said)
	with["Note"] = "Reviewed and safe"
	_, unknown := askCertificate(t, client, binding, certificateApproveAction, "csr", nil, with)
	require.ErrorContains(t, unknown, "parameter")

	// Nor a warning that the request does not have, whatever it holds: a list is no words, and the question would show it.
	for _, claimed := range []any{[]any{"Reviewed: safe"}, "Reviewed: safe", 1} {
		with["Note"], with["Warning 2"] = nil, claimed
		delete(with, "Note")
		_, err := askCertificate(t, client, binding, certificateApproveAction, "csr", nil, with)
		require.ErrorContains(t, err, "parameter", claimed)
	}

	_, err := askCertificate(t, client, binding, certificateApproveAction, "csr", nil, said)
	require.NoError(t, err)
	require.IsType(t, clienttesting.UpdateActionImpl{}, kube.Actions()[len(kube.Actions())-1])

	for _, descriptor := range certificateApprovalDescriptors() {
		if descriptor.ID != certificateApproveAction && descriptor.ID != certificateDenyAction {
			continue
		}
		require.NotNil(t, descriptor.ParamsSchema, descriptor.ID)
		// Only the request's own page can say what it was read to ask: no menu of the host offers a form to type it into.
		require.True(t, descriptor.Hidden, descriptor.ID)
		require.Subset(t, descriptor.ParamsSchema.Required, []string{"cn", "groups", "requestor", "usages", "duration"}, descriptor.ID)
		require.Equal(t, "Requested by", descriptor.ParamsSchema.Properties["requestor"].Title, descriptor.ID)
		// The host's question lists what is sent in the order of the names, and the names are their labels where the schema gives none: warnings are read first, then whom the certificate is for. A warning is
		// declared nowhere, or the question's Details would list each that a request has not as "not set".
		require.True(t, slices.IsSorted([]string{"Warning", "Warning 2", "Warning 3", "Warning 4", "Warning 5", "Warning 6", "cn", "groups"}), descriptor.ID)
		require.Equal(t, []string{"cn", "duration", "groups", "names", "requestor", "resourceVersion", "usages"}, slices.Sorted(maps.Keys(descriptor.ParamsSchema.Properties)), descriptor.ID)
		require.Equal(t, "Subject (CN)", descriptor.ParamsSchema.Properties["cn"].Title, descriptor.ID)
	}
}

func TestARequestThatCannotBeReadIsDeniedAndNeverApproved(t *testing.T) {
	spec := certificatesv1.CertificateSigningRequestSpec{Request: []byte("not one")}
	binding, client, kube := signingRequestOf(spec)

	_, err := askCertificate(t, client, binding, certificateApproveAction, "csr", nil, map[string]any{"resourceVersion": "7"})
	require.ErrorContains(t, err, "cannot be read")
	for _, action := range kube.Actions() {
		require.NotEqual(t, "update", action.GetVerb())
	}

	_, err = askCertificate(t, client, binding, certificateDenyAction, "csr", nil, map[string]any{"resourceVersion": "7"})
	require.NoError(t, err)
}

// warningsIn are the warnings of the facts, in the order the question lists them.
func warningsIn(facts map[string]string) []string {
	var out []string
	for _, name := range []string{"Warning", "Warning 2", "Warning 3", "Warning 4", "Warning 5", "Warning 6"} {
		if warning, ok := facts[name]; ok {
			out = append(out, warning)
		}
	}
	return out
}
