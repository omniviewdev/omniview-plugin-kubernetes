package resourcers

import (
	"encoding/json"
	"testing"

	"github.com/omniviewdev/plugin-sdk/pkg/link"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	k8scorev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// The values of the objects below are synthetic, and each is a value of its kind as the SDK writes it.
const (
	keyGroupWeb    = "sg-0a1b2c3d4e5f60001"
	keyGroupShared = "sg-0a1b2c3d4e5f60002"
	keyGroupEdge   = "sg-0a1b2c3d4e5f60003"
	keyCertRSA     = "arn:aws:acm:eu-west-1:111122223333:certificate/11111111-2222-3333-4444-555555555555"
	keyCertECDSA   = "arn:aws:acm:eu-west-1:111122223333:certificate/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
	keySharedHost  = "k8s-shared-0a1b2c3d4e-1234567890.eu-west-1.elb.amazonaws.com"
	keyEdgeHost    = "edge-nlb-5a4b3c2d1e.elb.eu-west-1.amazonaws.com"
)

const (
	keyIngressType = "k8s:networking.k8s.io/ingresses"
	keyServiceType = "k8s:/services"
)

// usesKey is a reference that a resource makes under `uses`, which is how the host reads the keys of an Ingress and of a Service.
func usesKey(kind, value string) link.Key {
	return link.Key{Kind: kind, Value: value, Relationship: "uses"}
}

// keyIngressBody is the body of an Ingress as the API server sends it: the object the API types make, encoded as they encode it, with the host names its status gives its load balancer.
func keyIngressBody(t *testing.T, annotations map[string]string, status ...networkingv1.IngressLoadBalancerIngress) []byte {
	t.Helper()
	ingress := networkingv1.Ingress{
		TypeMeta:   metav1.TypeMeta{APIVersion: "networking.k8s.io/v1", Kind: "Ingress"},
		ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "shop", Annotations: annotations},
		Status:     networkingv1.IngressStatus{LoadBalancer: networkingv1.IngressLoadBalancerStatus{Ingress: status}},
	}
	body, err := json.Marshal(ingress)
	require.NoError(t, err)
	return body
}

// keyServiceBody is the body of a Service as the API server sends it.
func keyServiceBody(t *testing.T, serviceType k8scorev1.ServiceType, annotations map[string]string, status ...k8scorev1.LoadBalancerIngress) []byte {
	t.Helper()
	service := k8scorev1.Service{
		TypeMeta:   metav1.TypeMeta{APIVersion: "v1", Kind: "Service"},
		ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "shop", Annotations: annotations},
		Spec:       k8scorev1.ServiceSpec{Type: serviceType},
		Status:     k8scorev1.ServiceStatus{LoadBalancer: k8scorev1.LoadBalancerStatus{Ingress: status}},
	}
	body, err := json.Marshal(service)
	require.NoError(t, err)
	return body
}

// readKeys reads the keys of a body as the host reads them, with the SDK's reader of keys and the declarations of the type, and counts what the body holds that no key was made of.
func readKeys(t *testing.T, token string, body []byte) ([]link.Key, map[link.Drop]int) {
	t.Helper()
	declared, found := KeyTable()[token]
	require.True(t, found, "%s declares no key", token)
	extractor, err := link.NewExtractor(link.Core(), declared)
	require.NoError(t, err)
	left := map[link.Drop]int{}
	keys := extractor.Extract(body, nil, func(drop link.Drop) { left[drop]++ })
	return keys, left
}

func TestAnIngressReferencesTheGroupsTheCertificatesAndTheLoadBalancerItsAnnotationsAndItsStatusName(t *testing.T) {
	body := keyIngressBody(t, map[string]string{
		"alb.ingress.kubernetes.io/group.name":      "shared",
		"alb.ingress.kubernetes.io/scheme":          "internet-facing",
		"alb.ingress.kubernetes.io/security-groups": keyGroupWeb + ", " + keyGroupShared,
		"alb.ingress.kubernetes.io/certificate-arn": keyCertRSA + "," + keyCertECDSA,
	}, networkingv1.IngressLoadBalancerIngress{Hostname: keySharedHost})

	keys, left := readKeys(t, keyIngressType, body)

	assert.Equal(t, []link.Key{
		usesKey(link.KindAWSVPCID, keyGroupWeb), usesKey(link.KindAWSVPCID, keyGroupShared),
		usesKey(link.KindAWSARN, keyCertRSA), usesKey(link.KindAWSARN, keyCertECDSA),
		usesKey(link.KindAWSELBDNS, keySharedHost),
	}, keys, "each value of a comma list is a key, with the space around it removed")
	assert.Empty(t, left)
}

func TestAnIngressThatNamesNoGroupNoCertificateAndNoLoadBalancerHoldsNoKey(t *testing.T) {
	for name, body := range map[string][]byte{
		"no annotation and no status":        keyIngressBody(t, nil),
		"annotations of other controllers":   keyIngressBody(t, map[string]string{"nginx.ingress.kubernetes.io/rewrite-target": "/", "kubernetes.io/ingress.class": "nginx"}),
		"annotations with nothing listed":    keyIngressBody(t, map[string]string{"alb.ingress.kubernetes.io/security-groups": "", "alb.ingress.kubernetes.io/certificate-arn": " , "}),
		"an address that has no host name":   keyIngressBody(t, nil, networkingv1.IngressLoadBalancerIngress{IP: "203.0.113.7"}),
		"a status that is not yet filled in": []byte(`{"metadata":{"name":"web","namespace":"shop"},"spec":{}}`),
	} {
		keys, left := readKeys(t, keyIngressType, body)
		assert.Empty(t, keys, name)
		assert.Empty(t, left, name)
	}
}

// The Ingresses of one IngressGroup are served by one load balancer, which the controller writes into the status of each of them: each refers to it. The controller cannot reconcile a group whose members list different
// security groups, so the members of a group carry one list; what it lets them differ in is the certificates they add (it merges them), and that is all that differs here.
func TestTheIngressesOfOneGroupEachReferenceTheLoadBalancerAndTheGroupsTheyShare(t *testing.T) {
	member := func(certificates string) []byte {
		annotations := map[string]string{
			"alb.ingress.kubernetes.io/group.name":      "shared",
			"alb.ingress.kubernetes.io/security-groups": keyGroupWeb + "," + keyGroupShared,
		}
		if certificates != "" {
			annotations["alb.ingress.kubernetes.io/certificate-arn"] = certificates
		}
		return keyIngressBody(t, annotations, networkingv1.IngressLoadBalancerIngress{Hostname: keySharedHost})
	}

	web, _ := readKeys(t, keyIngressType, member(keyCertRSA))
	api, _ := readKeys(t, keyIngressType, member(""))

	assert.Equal(t, []link.Key{
		usesKey(link.KindAWSVPCID, keyGroupWeb), usesKey(link.KindAWSVPCID, keyGroupShared),
		usesKey(link.KindAWSARN, keyCertRSA), usesKey(link.KindAWSELBDNS, keySharedHost),
	}, web)
	assert.Equal(t, []link.Key{
		usesKey(link.KindAWSVPCID, keyGroupWeb), usesKey(link.KindAWSVPCID, keyGroupShared), usesKey(link.KindAWSELBDNS, keySharedHost),
	}, api)
}

// The annotation allows a name where it allows an identifier. A name is no value of the kind of the identifiers of groups: it makes no key, and the host counts it, by kind, as unresolved.
func TestAGroupNamedByItsNameAndNotItsIdentifierMakesNoKeyAndIsCountedAsUnresolved(t *testing.T) {
	body := keyIngressBody(t, map[string]string{
		"alb.ingress.kubernetes.io/security-groups": keyGroupShared + ",my-named-group, web-tier",
	})

	keys, left := readKeys(t, keyIngressType, body)

	assert.Equal(t, []link.Key{usesKey(link.KindAWSVPCID, keyGroupShared)}, keys)
	assert.Equal(t, map[link.Drop]int{{Kind: link.KindAWSVPCID, Reason: link.DropUnresolved}: 2}, left)
}

// An address that names no host (a cluster with no cloud gives an IP) is no key, and the addresses beside it that do name one still are.
func TestAnAddressWithNoHostNameMakesNoKeyAndTheOnesBesideItStillDo(t *testing.T) {
	body := keyIngressBody(t, nil,
		networkingv1.IngressLoadBalancerIngress{IP: "203.0.113.7"},
		networkingv1.IngressLoadBalancerIngress{Hostname: keySharedHost},
		networkingv1.IngressLoadBalancerIngress{Hostname: keyEdgeHost},
	)

	keys, left := readKeys(t, keyIngressType, body)

	assert.Equal(t, []link.Key{usesKey(link.KindAWSELBDNS, keySharedHost), usesKey(link.KindAWSELBDNS, keyEdgeHost)}, keys)
	assert.Empty(t, left)
}

func TestAServiceReferencesTheGroupsTheCertificatesAndTheLoadBalancerItsAnnotationsAndItsStatusName(t *testing.T) {
	body := keyServiceBody(t, k8scorev1.ServiceTypeLoadBalancer, map[string]string{
		"service.beta.kubernetes.io/aws-load-balancer-type":            "external",
		"service.beta.kubernetes.io/aws-load-balancer-security-groups": keyGroupEdge,
		"service.beta.kubernetes.io/aws-load-balancer-ssl-cert":        keyCertRSA + "," + keyCertECDSA,
	}, k8scorev1.LoadBalancerIngress{Hostname: keyEdgeHost})

	keys, left := readKeys(t, keyServiceType, body)

	assert.Equal(t, []link.Key{
		usesKey(link.KindAWSVPCID, keyGroupEdge),
		usesKey(link.KindAWSARN, keyCertRSA), usesKey(link.KindAWSARN, keyCertECDSA),
		usesKey(link.KindAWSELBDNS, keyEdgeHost),
	}, keys, "the host name of a network load balancer is written in the other form")
	assert.Empty(t, left)
}

func TestAServiceThatIsNotBehindALoadBalancerHoldsNoKey(t *testing.T) {
	for name, body := range map[string][]byte{
		"a cluster IP":                keyServiceBody(t, k8scorev1.ServiceTypeClusterIP, map[string]string{"prometheus.io/scrape": "true"}),
		"a load balancer of no cloud": keyServiceBody(t, k8scorev1.ServiceTypeLoadBalancer, nil, k8scorev1.LoadBalancerIngress{IP: "203.0.113.7"}),
	} {
		keys, left := readKeys(t, keyServiceType, body)
		assert.Empty(t, keys, name)
		assert.Empty(t, left, name)
	}
}
