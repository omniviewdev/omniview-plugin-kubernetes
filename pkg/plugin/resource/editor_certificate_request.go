package resource

import (
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/base64"
	"encoding/pem"
	"fmt"
	"slices"
	"strings"
	"time"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	certificatesv1 "k8s.io/api/certificates/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// What a certificate request asks for, read from the request itself (`spec.request`), for the page and for the host's question: whoever approves one decides who
// somebody is to the cluster. The values are the requester's own words; the host draws them as such.

const (
	unreadableRequest = "Cannot be read: not a certificate signing request"
	nothingAsked      = "None"
)

// The names of a certificate's subject, and the extension that holds its other names (RFC 5280).
var (
	commonNameID     = asn1.ObjectIdentifier{2, 5, 4, 3}
	subjectAltNameID = asn1.ObjectIdentifier{2, 5, 29, 17}
)

// decidedFacts are the facts that a decision is given, so that the host's question says them, and is refused where they are not what the request asks for.
var decidedFacts = []string{"subject", "groups", "names", "requestor", "warning"}

func parseCertificateRequest(encoded []byte) (*x509.CertificateRequest, bool) {
	block, _ := pem.Decode(encoded)
	if block == nil {
		return nil, false
	}
	parsed, err := x509.ParseCertificateRequest(block.Bytes)
	return parsed, err == nil
}

// commonNames are all of them: a certificate's one name is the last, and a reader of it may take another.
func commonNames(subject pkix.Name) []string {
	var names []string
	for _, attribute := range subject.Names {
		if value, ok := attribute.Value.(string); ok && attribute.Type.Equal(commonNameID) {
			names = append(names, value)
		}
	}
	return names
}

// otherNames says whether the request names something of a kind that is not listed here (a user principal name, a directory name).
func otherNames(request *x509.CertificateRequest) bool {
	for _, extension := range request.Extensions {
		if !extension.Id.Equal(subjectAltNameID) {
			continue
		}
		var names []asn1.RawValue
		if _, err := asn1.Unmarshal(extension.Value, &names); err != nil {
			return true
		}
		// Mail, DNS, URI and IP are the four that are read.
		if slices.ContainsFunc(names, func(name asn1.RawValue) bool { return !slices.Contains([]int{1, 2, 6, 7}, name.Tag) }) {
			return true
		}
	}
	return false
}

// warningOf is what a person must not miss: an identity that rules the cluster, or is one of its own parts.
func warningOf(names []string, groups []string) string {
	var said []string
	if slices.Contains(groups, "system:masters") {
		said = append(said, "system:masters: full control of the cluster, which no role can take away")
	}
	if slices.Contains(groups, "kubeadm:cluster-admins") {
		said = append(said, "kubeadm:cluster-admins: full control of the cluster")
	}
	if slices.Contains(groups, "system:nodes") || slices.ContainsFunc(names, func(name string) bool { return strings.HasPrefix(name, "system:node:") }) {
		said = append(said, "The identity of a node")
	}
	if slices.ContainsFunc(names, func(name string) bool {
		return slices.Contains([]string{"system:apiserver", "system:kube-apiserver", "system:kube-controller-manager", "system:kube-scheduler", "system:kube-proxy"}, name)
	}) {
		said = append(said, "The identity of a control plane component")
	}
	return strings.Join(said, "; ")
}

func orElse(values []string, none string) string {
	if len(values) == 0 {
		return none
	}
	return strings.Join(values, ", ")
}

// requestFacts are the facts of the PEM request, with what its object says beside it.
func requestFacts(encoded []byte, usages []string, requestor, duration string) map[string]string {
	facts := map[string]string{"subject": unreadableRequest, "groups": unreadableRequest, "names": unreadableRequest, "usages": orElse(usages, nothingAsked), "requestor": requestor, "duration": duration}
	if requestor == "" {
		facts["requestor"] = "Not recorded"
	}
	parsed, ok := parseCertificateRequest(encoded)
	if !ok {
		return facts
	}
	var names []string
	for _, name := range parsed.DNSNames {
		names = append(names, "DNS "+name)
	}
	for _, address := range parsed.IPAddresses {
		names = append(names, "IP "+address.String())
	}
	for _, address := range parsed.EmailAddresses {
		names = append(names, "email "+address)
	}
	for _, uri := range parsed.URIs {
		names = append(names, "URI "+uri.String())
	}
	if otherNames(parsed) {
		names = append(names, "names of another kind")
	}
	common := commonNames(parsed.Subject)
	facts["subject"] = orElse(common, nothingAsked)
	facts["groups"] = orElse(parsed.Subject.Organization, nothingAsked)
	facts["names"] = orElse(names, nothingAsked)
	if warning := warningOf(common, parsed.Subject.Organization); warning != "" {
		facts["warning"] = warning
	}
	return facts
}

func signingRequestFacts(request *certificatesv1.CertificateSigningRequest) map[string]string {
	usages := make([]string, len(request.Spec.Usages))
	for i, usage := range request.Spec.Usages {
		usages[i] = string(usage)
	}
	duration := "The signer's default"
	if seconds := request.Spec.ExpirationSeconds; seconds != nil {
		if length := time.Duration(*seconds) * time.Second; length%(24*time.Hour) == 0 && length > 0 {
			days := int(length / (24 * time.Hour))
			duration = fmt.Sprintf("%d days", days)
			if days == 1 {
				duration = "1 day"
			}
		} else {
			duration = length.String()
		}
	}
	return requestFacts(request.Spec.Request, usages, request.Spec.Username, duration)
}

// issuerRequestFacts reads cert-manager's, whose usages have a default and which may ask for a certificate that signs others.
func issuerRequestFacts(request *unstructured.Unstructured) map[string]string {
	text, _, _ := unstructured.NestedString(request.Object, "spec", "request")
	encoded, _ := base64.StdEncoding.DecodeString(text)
	usages, _, _ := unstructured.NestedStringSlice(request.Object, "spec", "usages")
	if len(usages) == 0 {
		usages = []string{"digital signature", "key encipherment (default)"}
	}
	if authority, _, _ := unstructured.NestedBool(request.Object, "spec", "isCA"); authority {
		usages = append(usages, "certificate authority")
	}
	requestor, _, _ := unstructured.NestedString(request.Object, "spec", "username")
	duration, _, _ := unstructured.NestedString(request.Object, "spec", "duration")
	if duration == "" {
		duration = "The issuer's default"
	}
	return requestFacts(encoded, usages, requestor, duration)
}

// saidFacts checks that what the question listed is what the request asks for.
func saidFacts(request resourcev2.ActionRequest, facts map[string]string) error {
	for _, name := range decidedFacts {
		if request.Input.Map[name].String != facts[name] {
			return resourcev2.NewError("CONFLICT", "Certificate request changed")
		}
	}
	return nil
}

func factsValue(facts map[string]string) (resourcev2.Value, error) {
	out := make(map[string]any, len(facts))
	for name, value := range facts {
		out[name] = value
	}
	return resourcev2.ValueFromNative(out)
}
