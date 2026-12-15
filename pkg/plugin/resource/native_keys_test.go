package resource

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/omniviewdev/plugin-sdk/pkg/link"
	"github.com/omniviewdev/plugin-sdk/pkg/link/linktest"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	k8scorev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/discovery/fake"
	clienttesting "k8s.io/client-go/testing"
)

// The keys the catalog declares are what a host that keeps history reads of the bodies of a connection and joins to the resources of other plugins that hold the same value (package link): the catalog is
// assembled by the provider the plugin starts, so that what it serves is what the host is given.

// keysCatalog is the catalog of a connection to a cluster that serves Pods, Services and Ingresses. identity is what the catalog observed of its cluster, and may be nil.
func keysCatalog(t *testing.T, identity *nativeIdentity) resourcev2.Catalog {
	t.Helper()
	t.Setenv("HELM_DRIVER", "secret")
	verbs := metav1.Verbs{"get", "list", "watch"}
	discovery := &fake.FakeDiscovery{Fake: &clienttesting.Fake{Resources: []*metav1.APIResourceList{
		{GroupVersion: "v1", APIResources: []metav1.APIResource{
			{Name: "pods", Kind: "Pod", Namespaced: true, Verbs: verbs},
			{Name: "services", Kind: "Service", Namespaced: true, Verbs: verbs},
		}},
		{GroupVersion: "networking.k8s.io/v1", APIResources: []metav1.APIResource{
			{Name: "ingresses", Kind: "Ingress", Namespaced: true, Verbs: verbs},
		}},
	}}}
	bindings, _, err := discoverNativeTypes(t.Context(), discovery)
	require.NoError(t, err)
	provider, err := newKubernetesProvider(zap.NewNop().Sugar(), func(string) {})
	require.NoError(t, err)
	t.Cleanup(func() { _ = provider.Close() })
	snapshot, err := provider.assembleNativeCatalog(t.Context(), "route", bindings, identity, nativeTestAny())
	require.NoError(t, err, "the catalog with its key declarations is not admitted")
	return snapshot.catalog
}

// keysIdentity is the identity of a cluster whose kube-system namespace has the UID.
func keysIdentity(uid string) *nativeIdentity {
	return &nativeIdentity{hint: &resourcev2.NativeAuthorityHint{Scheme: nativeClusterIdentityScheme, ID: uid, Continuity: resourcev2.ContinuityConnectionLocal}}
}

// The values below are synthetic, and each is a value of its kind as the SDK writes it.
const (
	keysGroupWeb      = "sg-0a1b2c3d4e5f60001"
	keysGroupShared   = "sg-0a1b2c3d4e5f60002"
	keysGroupEdge     = "sg-0a1b2c3d4e5f60003"
	keysGroupIntranet = "sg-0a1b2c3d4e5f60004"
	keysCertRSA       = "arn:aws:acm:eu-west-1:111122223333:certificate/11111111-2222-3333-4444-555555555555"
	keysCertECDSA     = "arn:aws:acm:eu-west-1:111122223333:certificate/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
	keysSharedARN     = "arn:aws:elasticloadbalancing:eu-west-1:111122223333:loadbalancer/app/k8s-shared-0a1b2c3d4e/50dc6c495c0c9188"
	keysSharedHost    = "k8s-shared-0a1b2c3d4e-1234567890.eu-west-1.elb.amazonaws.com"
	keysIntranetARN   = "arn:aws:elasticloadbalancing:eu-west-1:111122223333:loadbalancer/app/k8s-intranet-0a1b2c3d4e/6d1e4a2b7c9f3a85"
	keysIntranetHost  = "internal-k8s-intranet-0a1b2c3d4e-1234567890.eu-west-1.elb.amazonaws.com"
	keysEdgeARN       = "arn:aws:elasticloadbalancing:eu-west-1:111122223333:loadbalancer/net/edge-nlb/3b2a1c0d9e8f7a6b"
	keysEdgeHost      = "edge-nlb-5a4b3c2d1e.elb.eu-west-1.amazonaws.com"
	keysOrphanHost    = "orphan-nlb-0123456789.elb.eu-west-1.amazonaws.com"
)

func keysIngressBody(t *testing.T, annotations map[string]string, hostnames ...string) []byte {
	t.Helper()
	ingress := networkingv1.Ingress{
		TypeMeta:   metav1.TypeMeta{APIVersion: "networking.k8s.io/v1", Kind: "Ingress"},
		ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "shop", Annotations: annotations},
	}
	for _, hostname := range hostnames {
		ingress.Status.LoadBalancer.Ingress = append(ingress.Status.LoadBalancer.Ingress, networkingv1.IngressLoadBalancerIngress{Hostname: hostname})
	}
	body, err := json.Marshal(ingress)
	require.NoError(t, err)
	return body
}

func keysServiceBody(t *testing.T, annotations map[string]string, hostnames ...string) []byte {
	t.Helper()
	service := k8scorev1.Service{
		TypeMeta:   metav1.TypeMeta{APIVersion: "v1", Kind: "Service"},
		ObjectMeta: metav1.ObjectMeta{Name: "edge", Namespace: "shop", Annotations: annotations},
		Spec:       k8scorev1.ServiceSpec{Type: k8scorev1.ServiceTypeLoadBalancer},
	}
	for _, hostname := range hostnames {
		service.Status.LoadBalancer.Ingress = append(service.Status.LoadBalancer.Ingress, k8scorev1.LoadBalancerIngress{Hostname: hostname})
	}
	body, err := json.Marshal(service)
	require.NoError(t, err)
	return body
}

// keysCloudCatalog is what the plugin of the cloud declares of the keys of the types that the objects of a cluster name: a security group holds its identifier, a certificate its ARN, and a load balancer its ARN and
// its DNS name. This repository does not import that plugin, so its declarations are written out here. Its records are the JSON of what the API of the cloud returns, which names each member as the structures
// of the API do (GroupId, CertificateArn, LoadBalancerArn, DNSName), and the records below are made so.
func keysCloudCatalog() resourcev2.Catalog {
	return resourcev2.Catalog{Provider: "aws", Types: []resourcev2.ResourceType{
		{Type: "securitygroups", Keys: []link.KeyField{{Kind: link.KindAWSVPCID, Path: "GroupId"}}},
		{Type: "certificates", Keys: []link.KeyField{{Kind: link.KindAWSARN, Path: "CertificateArn"}}},
		{Type: "loadbalancers", Keys: []link.KeyField{{Kind: link.KindAWSARN, Path: "LoadBalancerArn"}, {Kind: link.KindAWSELBDNS, Path: "DNSName"}}},
	}}
}

// keysRecord is a record of the cloud: the members its API returns for the resource, and the region the record is read in.
func keysRecord(t *testing.T, members map[string]any) []byte {
	t.Helper()
	members["Region"] = "eu-west-1"
	body, err := json.Marshal(members)
	require.NoError(t, err)
	return body
}

func keysGroupRecord(t *testing.T, id string) []byte {
	t.Helper()
	return keysRecord(t, map[string]any{"GroupId": id, "GroupName": "k8s-shop", "OwnerId": "111122223333", "VpcId": "vpc-0123456789abcdef0"})
}

func keysCertificateRecord(t *testing.T, arn, algorithm string) []byte {
	t.Helper()
	return keysRecord(t, map[string]any{"CertificateArn": arn, "DomainName": "web.example.test", "KeyAlgorithm": algorithm, "Status": "ISSUED"})
}

// keysBalancerRecord is a load balancer as DescribeLoadBalancers returns it: its DNS name is the one its clients resolve, whatever its type and the addresses it serves (the API says the addresses in IpAddressType).
func keysBalancerRecord(t *testing.T, arn, dnsName, scheme, balancerType, addressType string) []byte {
	t.Helper()
	return keysRecord(t, map[string]any{
		"LoadBalancerArn": arn, "DNSName": dnsName, "Scheme": scheme, "Type": balancerType, "IpAddressType": addressType,
		"VpcId": "vpc-0123456789abcdef0", "State": map[string]any{"Code": "active"},
	})
}

// keysResource is a resource of a plugin, whose keys are the ones that the declarations of the catalog of its plugin read from its record.
func keysResource(t *testing.T, plugin string, catalog resourcev2.Catalog, id, token string, record []byte) linktest.Resource {
	t.Helper()
	keys := linktest.Keys(t, catalog, token, record)
	held := make([]linktest.Key, len(keys))
	for i, key := range keys {
		held[i] = linktest.Key{Key: key}
	}
	return linktest.Resource{ID: id, Plugin: plugin, Environment: plugin + "-env", Type: token, Name: id, Keys: held}
}

// keysRules are the rules a host derives from what the types declare: for each kind that a type refers to under `uses`, a rule that joins the reference to the resources that hold the value, strong, and read from
// the resource that refers.
func keysRules() []linktest.Rule {
	var rules []linktest.Rule
	for _, kind := range []string{link.KindAWSARN, link.KindAWSELBDNS, link.KindAWSVPCID} {
		rules = append(rules, linktest.Rule{
			Name: "uses " + kind, Join: linktest.RuleReference, Kind: kind, Relationship: "uses", Sense: linktest.SenseForward, Strength: link.Strong,
		})
	}
	return rules
}

// keysLink is the link that a reference of a resource of the cluster makes to a resource of the cloud that holds the value.
func keysLink(kind, from, to, value string) linktest.Link {
	return linktest.Link{
		From: from, To: to, Relationship: "uses", Sense: linktest.SenseForward,
		Via: linktest.Via{Kind: kind, Value: value, Rule: "uses " + kind, Strength: link.Strong},
	}
}

// keysJoin joins the resources by the rules at one instant, as the history of a host does when it reads, and fails t for any link or count that is not wanted.
func keysJoin(t *testing.T, want linktest.Expectation, resources ...linktest.Resource) {
	t.Helper()
	joined := linktest.Case{Name: "the keys of a cluster and of its cloud", Joins: []linktest.Join{linktest.JoinStore}, Rules: keysRules()}
	got := linktest.Evaluate(t, joined, linktest.Scenario{Name: "a cluster and its cloud", Resources: resources}, want)
	require.Empty(t, linktest.Differences(want, got))
}

func TestNativeCatalogDeclaresKeysThatTheHostAdmits(t *testing.T) {
	linktest.Validate(t, keysCatalog(t, keysIdentity("6f1c9a52-3b7e-4d08-9c4e-0a1b2c3d4e5f")))
}

// The objects of a cluster and the resources of the cloud that their keys name are joined by the rules a host derives from the declarations: a reference under `uses` links to the resources that hold the value. The
// keys of an object are read from its body through the catalog the plugin serves, and the keys of a resource of the cloud from its record through the declarations of its own plugin, each as the host reads them.
func TestTheKeysTheCatalogDeclaresJoinIngressesAndServicesToTheResourcesOfTheCloudThatHoldThem(t *testing.T) {
	kube, cloud := keysCatalog(t, nil), keysCloudCatalog()
	ingress := func(id string, annotations map[string]string, hostnames ...string) linktest.Resource {
		return keysResource(t, "kubernetes", kube, id, "k8s:networking.k8s.io/ingresses", keysIngressBody(t, annotations, hostnames...))
	}
	service := func(id string, annotations map[string]string, hostnames ...string) linktest.Resource {
		return keysResource(t, "kubernetes", kube, id, "k8s:/services", keysServiceBody(t, annotations, hostnames...))
	}
	held := func(id, token string, record []byte) linktest.Resource {
		return keysResource(t, "aws", cloud, id, token, record)
	}

	// The controller cannot reconcile an IngressGroup whose members list different security groups, so both members carry one list. It merges the certificates they add, and the members differ in those.
	groups := keysGroupWeb + ", " + keysGroupShared
	resources := []linktest.Resource{
		ingress("web", map[string]string{
			"alb.ingress.kubernetes.io/group.name":      "shared",
			"alb.ingress.kubernetes.io/security-groups": groups,
			"alb.ingress.kubernetes.io/certificate-arn": keysCertRSA + "," + keysCertECDSA,
		}, keysSharedHost),
		ingress("api", map[string]string{
			"alb.ingress.kubernetes.io/group.name":      "shared",
			"alb.ingress.kubernetes.io/security-groups": groups,
		}, keysSharedHost),
		// An Ingress of an internal load balancer whose values are written in capitals where the SDK folds case: the digits of an identifier, the service and the region of an ARN, and a host name.
		ingress("intranet", map[string]string{
			"alb.ingress.kubernetes.io/security-groups": "sg-0A1B2C3D4E5F60004",
			"alb.ingress.kubernetes.io/certificate-arn": "arn:aws:ACM:EU-WEST-1:111122223333:certificate/11111111-2222-3333-4444-555555555555",
		}, strings.ToUpper(keysIntranetHost)+"."),
		// An Ingress that lists a security group by its name beside one by its identifier.
		ingress("named", map[string]string{"alb.ingress.kubernetes.io/security-groups": keysGroupWeb + ",my-named-group"}),
		service("edge", map[string]string{
			"service.beta.kubernetes.io/aws-load-balancer-security-groups": keysGroupEdge,
			"service.beta.kubernetes.io/aws-load-balancer-ssl-cert":        keysCertRSA,
		}, keysEdgeHost),
		// A Service whose load balancer no resource that is recorded holds.
		service("orphan", nil, keysOrphanHost),

		held("sg-web", "securitygroups", keysGroupRecord(t, keysGroupWeb)),
		held("sg-shared", "securitygroups", keysGroupRecord(t, keysGroupShared)),
		held("sg-edge", "securitygroups", keysGroupRecord(t, keysGroupEdge)),
		held("sg-intranet", "securitygroups", keysGroupRecord(t, keysGroupIntranet)),
		held("cert-rsa", "certificates", keysCertificateRecord(t, keysCertRSA, "RSA_2048")),
		held("cert-ecdsa", "certificates", keysCertificateRecord(t, keysCertECDSA, "EC_prime256v1")),
		held("alb-shared", "loadbalancers", keysBalancerRecord(t, keysSharedARN, keysSharedHost, "internet-facing", "application", "dualstack")),
		held("alb-intranet", "loadbalancers", keysBalancerRecord(t, keysIntranetARN, keysIntranetHost, "internal", "application", "ipv4")),
		held("nlb-edge", "loadbalancers", keysBalancerRecord(t, keysEdgeARN, keysEdgeHost, "internet-facing", "network", "ipv4")),
	}

	keysJoin(t, linktest.Expectation{
		At: 1,
		Links: []linktest.Link{
			keysLink(link.KindAWSVPCID, "web", "sg-web", keysGroupWeb), keysLink(link.KindAWSVPCID, "web", "sg-shared", keysGroupShared),
			keysLink(link.KindAWSARN, "web", "cert-rsa", keysCertRSA), keysLink(link.KindAWSARN, "web", "cert-ecdsa", keysCertECDSA),
			keysLink(link.KindAWSELBDNS, "web", "alb-shared", keysSharedHost),
			keysLink(link.KindAWSVPCID, "api", "sg-web", keysGroupWeb), keysLink(link.KindAWSVPCID, "api", "sg-shared", keysGroupShared),
			keysLink(link.KindAWSELBDNS, "api", "alb-shared", keysSharedHost),
			keysLink(link.KindAWSVPCID, "intranet", "sg-intranet", keysGroupIntranet), keysLink(link.KindAWSARN, "intranet", "cert-rsa", keysCertRSA),
			keysLink(link.KindAWSELBDNS, "intranet", "alb-intranet", keysIntranetHost),
			keysLink(link.KindAWSVPCID, "named", "sg-web", keysGroupWeb),
			keysLink(link.KindAWSVPCID, "edge", "sg-edge", keysGroupEdge), keysLink(link.KindAWSARN, "edge", "cert-rsa", keysCertRSA),
			keysLink(link.KindAWSELBDNS, "edge", "nlb-edge", keysEdgeHost),
		},
		Dangling: []linktest.Dangling{{Rule: "uses " + link.KindAWSELBDNS, Count: 1}},
	}, resources...)
}

// An Ingress and a Service name their load balancer by the host name the controller wrote into their status, which is the DNS name that the API of the cloud reports for it: one value, read from the status of the
// object and from the record of the load balancer. It is one value in the forms the API reports one: of an Application and of a Network Load Balancer, of an internal one (whose name begins with internal-), of the
// partitions of China and of GovCloud, and of one that serves IPv6 as well (the API says so in IpAddressType, and does not add a prefix to the name). A name in capitals, with the dot of the DNS root, is the same name.
func TestAHostNameJoinsTheLoadBalancerWhoseDNSNameItIsInTheFormsTheCloudReportsIt(t *testing.T) {
	kube, cloud := keysCatalog(t, nil), keysCloudCatalog()
	for name, form := range map[string]struct {
		dnsName, status, scheme, balancerType, addressType string
	}{
		"an Application Load Balancer that serves IPv6 as well": {
			dnsName: keysSharedHost, scheme: "internet-facing", balancerType: "application", addressType: "dualstack",
		},
		"an internal Application Load Balancer, whose name begins internal-": {
			dnsName: keysIntranetHost, scheme: "internal", balancerType: "application", addressType: "ipv4",
		},
		"a Network Load Balancer, whose name has the other form": {
			dnsName: keysEdgeHost, scheme: "internet-facing", balancerType: "network", addressType: "ipv4",
		},
		"an Application Load Balancer of the partition of China": {
			dnsName: "k8s-web-0123456789-1234567890.cn-north-1.elb.amazonaws.com.cn", scheme: "internet-facing", balancerType: "application", addressType: "ipv4",
		},
		"a Network Load Balancer of the partition of China": {
			dnsName: "edge-nlb-5a4b3c2d1e.elb.cn-north-1.amazonaws.com.cn", scheme: "internet-facing", balancerType: "network", addressType: "ipv4",
		},
		"an Application Load Balancer of GovCloud": {
			dnsName: "k8s-web-0123456789-1234567890.us-gov-west-1.elb.amazonaws.com", scheme: "internet-facing", balancerType: "application", addressType: "ipv4",
		},
		"a name written in capitals with the dot of the DNS root": {
			dnsName: keysSharedHost, status: strings.ToUpper(keysSharedHost) + ".", scheme: "internet-facing", balancerType: "application", addressType: "ipv4",
		},
	} {
		t.Run(name, func(t *testing.T) {
			status := form.status
			if status == "" {
				status = form.dnsName
			}
			ingress := keysResource(t, "kubernetes", kube, "ingress", "k8s:networking.k8s.io/ingresses", keysIngressBody(t, nil, status))
			balancer := keysResource(t, "aws", cloud, "balancer", "loadbalancers", keysBalancerRecord(t, keysSharedARN, form.dnsName, form.scheme, form.balancerType, form.addressType))

			keysJoin(t, linktest.Expectation{
				At:    1,
				Links: []linktest.Link{keysLink(link.KindAWSELBDNS, "ingress", "balancer", form.dnsName)},
			}, ingress, balancer)
		})
	}
}

func TestTheCatalogOfAConnectionDeclaresItsClusterAsAKeyWhenTheUIDOfItsKubeSystemNamespaceIsOne(t *testing.T) {
	const uid = "6f1c9a52-3b7e-4d08-9c4e-0a1b2c3d4e5f"
	cluster := []link.ConnectionKey{{Kind: link.KindK8sCluster, Value: uid}}
	for name, c := range map[string]struct {
		identity *nativeIdentity
		want     []link.ConnectionKey
	}{
		"the UID of the namespace":                 {identity: keysIdentity(uid), want: cluster},
		"the same UID in capitals is the same key": {identity: keysIdentity(strings.ToUpper(uid)), want: cluster},
		"a UID that is no UUID":                    {identity: keysIdentity("cluster-1"), want: nil},
		"a cluster whose namespace was not read":   {identity: &nativeIdentity{}, want: nil},
		"a catalog that observed no identity":      {identity: nil, want: nil},
	} {
		catalog := keysCatalog(t, c.identity)

		require.Equal(t, c.want, catalog.ConnectionKeys, name)
		linktest.Validate(t, catalog)
	}
}
