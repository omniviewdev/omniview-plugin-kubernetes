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
	"unicode"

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

// The names of a certificate's subject, and the extensions that hold its other names, what its key may do and whether it is an authority (RFC 5280).
var (
	commonNameID       = asn1.ObjectIdentifier{2, 5, 4, 3}
	subjectAltNameID   = asn1.ObjectIdentifier{2, 5, 29, 17}
	keyUsageID         = asn1.ObjectIdentifier{2, 5, 29, 15}
	basicConstraintsID = asn1.ObjectIdentifier{2, 5, 29, 19}
)

// The warnings of a request, each a parameter of its own so that the question lists each on a line. No schema declares them: the question's Details list every declared parameter that was not sent, as "not set".
// The question labels such a parameter by its name, and lists what is sent in the order of the names, where a capital comes first.
var warningParams = []string{"Warning", "Warning 2", "Warning 3", "Warning 4", "Warning 5", "Warning 6"}

// decidedFacts are the facts that a decision is given, so that the host's question says them, and is refused where they are not what the request asks for.
var decidedFacts = append([]string{"cn", "groups", "names", "requestor", "usages", "duration"}, warningParams...)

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

// asksToSign says whether the request's own extensions ask for a certificate that signs others: an authority, or a key that signs certificates.
func asksToSign(request *x509.CertificateRequest) bool {
	return slices.ContainsFunc(request.Extensions, func(extension pkix.Extension) bool {
		switch {
		case extension.Id.Equal(basicConstraintsID):
			var constraints struct {
				IsCA    bool `asn1:"optional"`
				PathLen int  `asn1:"optional"`
			}
			_, err := asn1.Unmarshal(extension.Value, &constraints)
			return err != nil || constraints.IsCA
		case extension.Id.Equal(keyUsageID):
			var usage asn1.BitString
			_, err := asn1.Unmarshal(extension.Value, &usage)
			return err != nil || usage.At(5) == 1
		default:
			return false
		}
	})
}

// warningsOf is what a person must not miss, a few words each: an identity that rules the cluster, is one of its parts or has the rights of one, and a certificate that signs others.
func warningsOf(names, groups []string, signs bool) []string {
	var said []string
	warn := func(is bool, words string) {
		if is {
			said = append(said, "⚠ "+words)
		}
	}
	named := func(match func(string) bool) bool { return slices.ContainsFunc(names, match) }
	warn(slices.Contains(groups, "system:masters"), "system:masters: full control")
	warn(slices.Contains(groups, "kubeadm:cluster-admins"), "kubeadm:cluster-admins: full control")
	warn(slices.Contains(groups, "system:nodes") || named(func(name string) bool { return strings.HasPrefix(name, "system:node:") }), "A node's identity")
	warn(named(func(name string) bool {
		return slices.Contains([]string{"system:apiserver", "system:kube-apiserver", "system:kube-controller-manager", "system:kube-scheduler", "system:kube-proxy"}, name)
	}), "A control plane identity")
	warn(named(func(name string) bool { return strings.HasPrefix(name, "system:serviceaccount:") }) || slices.ContainsFunc(groups, func(group string) bool { return strings.HasPrefix(group, "system:serviceaccounts") }),
		"A service account's rights")
	warn(signs, "May sign other certificates")
	return said
}

// seen is a requester's words with every character that draws nothing, or that turns the words about, written out.
func seen(words string) string {
	if strings.IndexFunc(words, func(r rune) bool { return !unicode.IsPrint(r) }) < 0 {
		return words
	}
	var out strings.Builder
	for _, r := range words {
		if unicode.IsPrint(r) {
			out.WriteRune(r)
		} else {
			fmt.Fprintf(&out, "<U+%04X>", r)
		}
	}
	return out.String()
}

func orElse(values []string, none string) string {
	if len(values) == 0 {
		return none
	}
	return seen(strings.Join(values, ", "))
}

// requestFacts are the facts of the PEM request, with what its object says beside it. `authority` is set where the object asks for one.
func requestFacts(encoded []byte, usages []string, authority bool, requestor, duration string) map[string]string {
	facts := map[string]string{"cn": unreadableRequest, "groups": unreadableRequest, "names": unreadableRequest, "usages": orElse(usages, nothingAsked), "requestor": seen(requestor), "duration": seen(duration)}
	if requestor == "" {
		facts["requestor"] = "Not recorded"
	}
	signs := authority || slices.Contains(usages, "cert sign")
	var warnings []string
	parsed, ok := parseCertificateRequest(encoded)
	if !ok {
		facts["unreadable"] = "true"
		warnings = append([]string{"⚠ The request cannot be read"}, warningsOf(nil, nil, signs)...)
	} else {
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
		// The question lists parameters by the order of their names, and whom the certificate is for is read early.
		facts["cn"] = orElse(common, nothingAsked)
		facts["groups"] = orElse(parsed.Subject.Organization, nothingAsked)
		facts["names"] = orElse(names, nothingAsked)
		// The page opens a long list name by name. A name may hold a comma, and none a line break: each is written out ([seen]).
		each := make([]string, len(names))
		for i, name := range names {
			each[i] = seen(name)
		}
		facts["nameList"] = strings.Join(each, "\n")
		warnings = warningsOf(common, parsed.Subject.Organization, signs || asksToSign(parsed))
	}
	for i, warning := range warnings {
		facts[warningParams[i]] = warning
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
	return requestFacts(request.Spec.Request, usages, false, request.Spec.Username, duration)
}

// issuerRequestFacts reads cert-manager's, whose usages have a default and which may ask for a certificate that signs others.
func issuerRequestFacts(request *unstructured.Unstructured) map[string]string {
	text, _, _ := unstructured.NestedString(request.Object, "spec", "request")
	encoded, _ := base64.StdEncoding.DecodeString(text)
	usages, _, _ := unstructured.NestedStringSlice(request.Object, "spec", "usages")
	if len(usages) == 0 {
		usages = []string{"digital signature", "key encipherment (default)"}
	}
	authority, _, _ := unstructured.NestedBool(request.Object, "spec", "isCA")
	if authority {
		usages = append(usages, "certificate authority")
	}
	requestor, _, _ := unstructured.NestedString(request.Object, "spec", "username")
	duration, _, _ := unstructured.NestedString(request.Object, "spec", "duration")
	if duration == "" {
		duration = "The issuer's default"
	}
	return requestFacts(encoded, usages, authority, requestor, duration)
}

// saidFacts checks that what the question listed is what the request asks for and nothing else, and that what is approved could be read.
func saidFacts(request resourcev2.ActionRequest, facts map[string]string) error {
	for name, value := range request.Input.Map {
		// Words alone, and of what was read alone: a list or a number compares below as no words, and the question shows it.
		if value.Kind != "string" || name != "resourceVersion" && (!slices.Contains(decidedFacts, name) || facts[name] == "") {
			return resourcev2.NewError("INVALID_REQUEST", "A decision takes no such parameter")
		}
	}
	for _, name := range decidedFacts {
		if request.Input.Map[name].String != facts[name] {
			return resourcev2.NewError("CONFLICT", "Certificate request changed")
		}
	}
	if request.Action == certificateApproveAction && facts["unreadable"] != "" {
		return resourcev2.NewError("INVALID_REQUEST", "The request cannot be read, so it cannot be approved")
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
