package resource

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/resourcers"
	"github.com/omniviewdev/plugin-sdk/pkg/link"
	"github.com/omniviewdev/plugin-sdk/pkg/link/linktest"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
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

// keysCatalog is the catalog of a connection to a cluster that serves every type the plugin declares keys of: the Pods, Services, Ingresses, Nodes, PersistentVolumes and ServiceAccounts of the API, the kinds of the
// controllers of AWS that a cluster of EKS has (a TargetGroupBinding, an ENIConfig, a SecurityGroupPolicy), a kind of ACK and a kind of Crossplane, which only discovery finds, and a kind of a controller that makes
// nothing in AWS. identity is what the catalog observed of its cluster, and may be nil.
func keysCatalog(t *testing.T, identity *nativeIdentity) resourcev2.Catalog {
	t.Helper()
	t.Setenv("HELM_DRIVER", "secret")
	verbs := metav1.Verbs{"get", "list", "watch"}
	discovery := &fake.FakeDiscovery{Fake: &clienttesting.Fake{Resources: []*metav1.APIResourceList{
		{GroupVersion: "v1", APIResources: []metav1.APIResource{
			{Name: "pods", Kind: "Pod", Namespaced: true, Verbs: verbs},
			{Name: "services", Kind: "Service", Namespaced: true, Verbs: verbs},
			{Name: "nodes", Kind: "Node", Verbs: verbs},
			{Name: "persistentvolumes", Kind: "PersistentVolume", Verbs: verbs},
			{Name: "serviceaccounts", Kind: "ServiceAccount", Namespaced: true, Verbs: verbs},
		}},
		{GroupVersion: "networking.k8s.io/v1", APIResources: []metav1.APIResource{
			{Name: "ingresses", Kind: "Ingress", Namespaced: true, Verbs: verbs},
		}},
		{GroupVersion: "elbv2.k8s.aws/v1beta1", APIResources: []metav1.APIResource{
			{Name: "targetgroupbindings", Kind: "TargetGroupBinding", Namespaced: true, Verbs: verbs},
		}},
		{GroupVersion: "crd.k8s.amazonaws.com/v1alpha1", APIResources: []metav1.APIResource{
			{Name: "eniconfigs", Kind: "ENIConfig", Verbs: verbs},
		}},
		{GroupVersion: "vpcresources.k8s.aws/v1beta1", APIResources: []metav1.APIResource{
			{Name: "securitygrouppolicies", Kind: "SecurityGroupPolicy", Namespaced: true, Verbs: verbs},
		}},
		{GroupVersion: "source.toolkit.fluxcd.io/v1", APIResources: []metav1.APIResource{
			{Name: "ocirepositories", Kind: "OCIRepository", Namespaced: true, Verbs: verbs},
		}},
		{GroupVersion: "karpenter.sh/v1", APIResources: []metav1.APIResource{
			{Name: "nodeclaims", Kind: "NodeClaim", Verbs: verbs},
		}},
		{GroupVersion: keysACKGroup + "/v1alpha1", APIResources: []metav1.APIResource{
			{Name: "buckets", Kind: "Bucket", Namespaced: true, Verbs: verbs},
		}},
		{GroupVersion: keysCrossplaneGroup + "/v1beta1", APIResources: []metav1.APIResource{
			{Name: "buckets", Kind: "Bucket", Verbs: verbs},
		}},
		{GroupVersion: "cert-manager.io/v1", APIResources: []metav1.APIResource{
			{Name: "certificates", Kind: "Certificate", Namespaced: true, Verbs: verbs},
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

// The API groups of a controller of ACK and of a provider of Crossplane that make resources of AWS, each of a kind that a cluster serves.
const (
	keysACKGroup        = "s3.services.k8s.aws"
	keysCrossplaneGroup = "s3.aws.upbound.io"
)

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
	keysInstance      = "i-0a1b2c3d4e5f60001"
	keysVolume        = "vol-0a1b2c3d4e5f60001"
	keysVolumeOld     = "vol-0a1b2c3d4e5f60002"
	keysFileSystem    = "fs-0a1b2c3d4e5f60001"
	keysAccessPoint   = "fsap-0a1b2c3d4e5f60001"
	keysSubnet        = "subnet-0a1b2c3d4e5f60001"
	keysRole          = "arn:aws:iam::111122223333:role/shop-web-irsa"
	keysTargetGroup   = "arn:aws:elasticloadbalancing:eu-west-1:111122223333:targetgroup/k8s-shop-web-4f3a2b1c9d/9e8d7c6b5a4f3e2d"
	keysDigest        = "sha256:0a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9"
	keysRepository    = "111122223333.dkr.ecr.eu-west-1.amazonaws.com/shop/web"
	keysBucketAssets  = "arn:aws:s3:::shop-assets"
	keysBucketLogs    = "arn:aws:s3:::shop-logs"
	keysDatabaseHost  = "db.cluster-ab12cd34ef56.eu-west-1.rds.amazonaws.com"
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

// keysCloudCatalog is what the plugin of the cloud declares of the keys of the types that the objects of a cluster name: a security group, a subnet, an instance, a volume, a file system and an access point hold
// their identifier, a certificate, a role, a target group and a bucket their ARN, a repository its ARN and its URI, a load balancer its ARN and its DNS name, and a database cluster its ARN and its endpoint. This
// repository does not import that plugin, so its declarations are written out here. Its records are the JSON of what the API of the cloud returns, which names each member as the structures of the API do (GroupId,
// CertificateArn, LoadBalancerArn, DNSName), and the records below are made so; a bucket has no ARN in what the API returns, so its record holds the one that the plugin writes into it, `_Arn`.
func keysCloudCatalog() resourcev2.Catalog {
	return resourcev2.Catalog{Provider: "aws", Types: []resourcev2.ResourceType{
		{Type: "securitygroups", Keys: []link.KeyField{{Kind: link.KindAWSVPCID, Path: "GroupId"}}},
		{Type: "subnets", Keys: []link.KeyField{{Kind: link.KindAWSVPCID, Path: "SubnetId"}}},
		{Type: "certificates", Keys: []link.KeyField{{Kind: link.KindAWSARN, Path: "CertificateArn"}}},
		{Type: "loadbalancers", Keys: []link.KeyField{{Kind: link.KindAWSARN, Path: "LoadBalancerArn"}, {Kind: link.KindAWSELBDNS, Path: "DNSName"}}},
		{Type: "targetgroups", Keys: []link.KeyField{{Kind: link.KindAWSARN, Path: "TargetGroupArn"}}},
		{Type: "instances", Keys: []link.KeyField{{Kind: link.KindAWSEC2Instance, Path: "InstanceId"}}},
		{Type: "volumes", Keys: []link.KeyField{{Kind: link.KindAWSEBSVolume, Path: "VolumeId"}}},
		{Type: "filesystems", Keys: []link.KeyField{{Kind: link.KindAWSEFSFileSystem, Path: "FileSystemId"}}},
		{Type: "accesspoints", Keys: []link.KeyField{{Kind: link.KindAWSEFSAccessPoint, Path: "AccessPointId"}}},
		{Type: "roles", Keys: []link.KeyField{{Kind: link.KindAWSARN, Path: "Arn"}}},
		{Type: "repositories", Keys: []link.KeyField{{Kind: link.KindAWSARN, Path: "RepositoryArn"}, {Kind: link.KindOCIRepository, Path: "RepositoryUri"}}},
		{Type: "buckets", Keys: []link.KeyField{{Kind: link.KindAWSARN, Path: "_Arn"}}},
		{Type: "dbclusters", Keys: []link.KeyField{{Kind: link.KindAWSARN, Path: "DBClusterArn"}, {Kind: link.KindDNSName, Path: "Endpoint"}}},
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

// keysRules are the rules a host derives from what the types of the catalog declare: for each kind and relationship that a type refers to, a rule that joins the reference to the resources that hold the value, as strong
// as its kind is, and read from the resource that refers (a reference is held by its origin, which the plugin's own tests assert of each of its relationships).
func keysRules(t *testing.T, catalog resourcev2.Catalog) []linktest.Rule {
	t.Helper()
	var rules []linktest.Rule
	for _, typ := range catalog.Types {
		for _, field := range typ.Keys {
			name := field.Relationship + " " + field.Kind
			if field.Relationship == "" || slices.ContainsFunc(rules, func(rule linktest.Rule) bool { return rule.Name == name }) {
				continue
			}
			kind, known := link.Core().Lookup(field.Kind)
			require.True(t, known, "%s refers to the kind %s, which is no core kind", typ.Type, field.Kind)
			rules = append(rules, linktest.Rule{
				Name: name, Join: linktest.RuleReference, Kind: field.Kind, Relationship: field.Relationship, Sense: linktest.SenseForward, Strength: kind.Strength,
			})
		}
	}
	return rules
}

// keysLinkAs is the link that a reference of a resource of the cluster makes, under its relationship, to a resource of the cloud that holds the value: it reads from the resource that refers to the one that holds it.
func keysLinkAs(relationship, kind, from, to, value string) linktest.Link {
	return linktest.Link{
		From: from, To: to, Relationship: relationship, Sense: linktest.SenseForward,
		Via: linktest.Via{Kind: kind, Value: value, Rule: relationship + " " + kind, Strength: link.Strong},
	}
}

// keysLink is keysLinkAs for a reference under `uses`, which is how an Ingress and a Service refer to their load balancer.
func keysLink(kind, from, to, value string) linktest.Link {
	return keysLinkAs("uses", kind, from, to, value)
}

// keysJoin joins the resources by the rules that the types of the catalog of the cluster derive, at one instant, as the history of a host does when it reads, and fails t for any link or count that is not wanted.
func keysJoin(t *testing.T, kube resourcev2.Catalog, want linktest.Expectation, resources ...linktest.Resource) {
	t.Helper()
	joined := linktest.Case{Name: "the keys of a cluster and of its cloud", Joins: []linktest.Join{linktest.JoinStore}, Rules: keysRules(t, kube)}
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
		// An Ingress of an internal load balancer whose values are written in capitals where the SDK folds case: the service and the region of an ARN, and a host name. Its group is written as AWS writes it, in lower case.
		ingress("intranet", map[string]string{
			"alb.ingress.kubernetes.io/security-groups": keysGroupIntranet,
			"alb.ingress.kubernetes.io/certificate-arn": "arn:aws:ACM:EU-WEST-1:111122223333:certificate/11111111-2222-3333-4444-555555555555",
		}, strings.ToUpper(keysIntranetHost)+"."),
		// An Ingress that lists its groups in capitals. AWS writes its identifiers in lower case, so these are names, as the controller of the load balancer reads them: no group holds them, though two groups hold their
		// lower-case forms.
		ingress("shouting", map[string]string{"alb.ingress.kubernetes.io/security-groups": strings.ToUpper(keysGroupWeb) + ", sg-0A1B2C3D4E5F60004"}),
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

	keysJoin(t, kube, linktest.Expectation{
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

			keysJoin(t, kube, linktest.Expectation{
				At:    1,
				Links: []linktest.Link{keysLink(link.KindAWSELBDNS, "ingress", "balancer", form.dnsName)},
			}, ingress, balancer)
		})
	}
}

// The objects of a cluster that name what the cloud holds by a value are joined to it as their relationship says, and read from the object to the resource: a Node runs on its instance, a PersistentVolume is backed by its
// volume (by its file system and its access point when the driver is the one of EFS), a ServiceAccount authenticates with its role, a Pod uses the repository of its image, a TargetGroupBinding, an ENIConfig and a
// SecurityGroupPolicy use what they name, and the object of a controller of AWS manages what it made. The bodies have the shape of the objects of the estate of the host's proof, which the API server sends, and the records
// that of the API of the cloud. What the cluster does not refer to under these fields joins nothing: a Node of another cloud, the image of Docker Hub that the cloud holds no repository of, and a volume of another driver.
func TestTheKeysTheCatalogDeclaresJoinTheObjectsOfAClusterToTheResourcesOfTheCloudThatTheyNameInTheSenseOfEachRelationship(t *testing.T) {
	kube, cloud := keysCatalog(t, nil), keysCloudCatalog()
	object := func(id, token, body string) linktest.Resource {
		return keysResource(t, "kubernetes", kube, id, token, []byte(body))
	}
	held := func(id, token string, record []byte) linktest.Resource {
		return keysResource(t, "aws", cloud, id, token, record)
	}
	bucket := func(arn string) []byte {
		return keysRecord(t, map[string]any{"Name": arn[strings.LastIndex(arn, ":")+1:], "_Arn": arn})
	}

	resources := []linktest.Resource{
		object("node", "k8s:/nodes", `{"metadata":{"name":"ip-10-0-1-11.eu-west-1.compute.internal"},"spec":{"providerID":"aws:///eu-west-1a/`+keysInstance+`"}}`),
		object("node-of-gce", "k8s:/nodes", `{"metadata":{"name":"gke-node-1"},"spec":{"providerID":"gce://my-project/europe-west1-b/gke-node-1"}}`),
		object("disk", "k8s:/persistentvolumes", `{"metadata":{"name":"pvc-1"},"spec":{"csi":{"driver":"ebs.csi.aws.com","volumeHandle":"`+keysVolume+`","fsType":"ext4"}}}`),
		object("disk-in-tree", "k8s:/persistentvolumes", `{"metadata":{"name":"pvc-2"},"spec":{"awsElasticBlockStore":{"volumeID":"aws://eu-west-1a/`+keysVolumeOld+`","fsType":"ext4"}}}`),
		object("share", "k8s:/persistentvolumes", `{"metadata":{"name":"pvc-3"},"spec":{"csi":{"driver":"efs.csi.aws.com","volumeHandle":"`+keysFileSystem+`::`+keysAccessPoint+`"}}}`),
		object("disk-of-gce", "k8s:/persistentvolumes", `{"metadata":{"name":"pvc-4"},"spec":{"csi":{"driver":"pd.csi.storage.gke.io","volumeHandle":"projects/p/zones/z/disks/d"}}}`),
		object("web-account", "k8s:/serviceaccounts", `{"metadata":{"name":"web","namespace":"shop","annotations":{"eks.amazonaws.com/role-arn":"`+keysRole+`"}}}`),
		object("web-pod", "k8s:/pods", `{"metadata":{"name":"web-5d8f7c9b6d-x2k4p","namespace":"shop"},"spec":{"containers":[{"name":"web","image":"`+keysRepository+`:1.4.2"},{"name":"proxy","image":"nginx:1.25"}]},"status":{"containerStatuses":[{"name":"web","imageID":"`+keysRepository+`@`+keysDigest+`"}]}}`),
		object("bare-pod", "k8s:/pods", `{"metadata":{"name":"debug","namespace":"shop"},"spec":{"containers":[{"name":"debug","image":"`+keysRepository+`:1.4.2"}]}}`),
		object("database-pod", "k8s:/pods", `{"metadata":{"name":"db-1","namespace":"shop","ownerReferences":[{"apiVersion":"postgresql.cnpg.io/v1","kind":"Cluster","name":"db","controller":true}]},"spec":{"containers":[{"name":"postgres","image":"`+keysRepository+`:16"}]}}`),
		object("web-binding", "k8s:elbv2.k8s.aws/targetgroupbindings", `{"metadata":{"name":"web","namespace":"shop"},"spec":{"targetGroupARN":"`+keysTargetGroup+`","serviceRef":{"name":"web","port":8080}}}`),
		object("zone-a", "k8s:crd.k8s.amazonaws.com/eniconfigs", `{"metadata":{"name":"eu-west-1a"},"spec":{"subnet":"`+keysSubnet+`","securityGroups":["`+keysGroupWeb+`","`+keysGroupShared+`"]}}`),
		object("web-policy", "k8s:vpcresources.k8s.aws/securitygrouppolicies", `{"metadata":{"name":"web","namespace":"shop"},"spec":{"podSelector":{"matchLabels":{"app":"web"}},"securityGroups":{"groupIds":["`+keysGroupEdge+`"]}}}`),
		object("database", "k8s:/services", `{"metadata":{"name":"db","namespace":"shop"},"spec":{"type":"ExternalName","externalName":"`+keysDatabaseHost+`"}}`),
		object("assets-of-ack", "k8s:"+keysACKGroup+"/buckets", `{"metadata":{"name":"assets","namespace":"shop"},"status":{"ackResourceMetadata":{"arn":"`+keysBucketAssets+`"}}}`),
		object("logs-of-crossplane", "k8s:"+keysCrossplaneGroup+"/buckets", `{"metadata":{"name":"logs"},"status":{"atProvider":{"arn":"`+keysBucketLogs+`"}}}`),
		object("certificate", "k8s:cert-manager.io/certificates", `{"metadata":{"name":"web","namespace":"shop"},"status":{"arn":"`+keysBucketAssets+`"}}`),

		held("instance", "instances", keysRecord(t, map[string]any{"InstanceId": keysInstance, "InstanceType": "t3.medium"})),
		held("volume", "volumes", keysRecord(t, map[string]any{"VolumeId": keysVolume, "Size": 20})),
		held("volume-in-tree", "volumes", keysRecord(t, map[string]any{"VolumeId": keysVolumeOld, "Size": 8})),
		held("file-system", "filesystems", keysRecord(t, map[string]any{"FileSystemId": keysFileSystem})),
		held("access-point", "accesspoints", keysRecord(t, map[string]any{"AccessPointId": keysAccessPoint, "FileSystemId": keysFileSystem})),
		held("role", "roles", keysRecord(t, map[string]any{"Arn": keysRole, "RoleName": "shop-web-irsa"})),
		held("repository", "repositories", keysRecord(t, map[string]any{"RepositoryArn": "arn:aws:ecr:eu-west-1:111122223333:repository/shop/web", "RepositoryUri": keysRepository})),
		held("target-group", "targetgroups", keysRecord(t, map[string]any{"TargetGroupArn": keysTargetGroup})),
		held("subnet", "subnets", keysRecord(t, map[string]any{"SubnetId": keysSubnet, "VpcId": "vpc-0123456789abcdef0"})),
		held("sg-web", "securitygroups", keysGroupRecord(t, keysGroupWeb)),
		held("sg-shared", "securitygroups", keysGroupRecord(t, keysGroupShared)),
		held("sg-edge", "securitygroups", keysGroupRecord(t, keysGroupEdge)),
		held("bucket-assets", "buckets", bucket(keysBucketAssets)),
		held("bucket-logs", "buckets", bucket(keysBucketLogs)),
		held("database-cluster", "dbclusters", keysRecord(t, map[string]any{"DBClusterArn": "arn:aws:rds:eu-west-1:111122223333:cluster:shop", "Endpoint": keysDatabaseHost})),
	}
	strong := []linktest.Link{
		keysLinkAs("runs_on", link.KindAWSEC2Instance, "node", "instance", keysInstance),
		keysLinkAs("backed_by", link.KindAWSEBSVolume, "disk", "volume", keysVolume),
		keysLinkAs("backed_by", link.KindAWSEBSVolume, "disk-in-tree", "volume-in-tree", keysVolumeOld),
		keysLinkAs("backed_by", link.KindAWSEFSFileSystem, "share", "file-system", keysFileSystem),
		keysLinkAs("backed_by", link.KindAWSEFSAccessPoint, "share", "access-point", keysAccessPoint),
		keysLinkAs("authenticates_with", link.KindAWSARN, "web-account", "role", keysRole),
		keysLinkAs("uses", link.KindOCIRepository, "web-pod", "repository", keysRepository),
		keysLinkAs("uses", link.KindOCIRepository, "bare-pod", "repository", keysRepository),
		keysLinkAs("uses", link.KindOCIRepository, "database-pod", "repository", keysRepository),
		keysLinkAs("uses", link.KindAWSARN, "web-binding", "target-group", keysTargetGroup),
		keysLinkAs("uses", link.KindAWSVPCID, "zone-a", "subnet", keysSubnet),
		keysLinkAs("uses", link.KindAWSVPCID, "zone-a", "sg-web", keysGroupWeb),
		keysLinkAs("uses", link.KindAWSVPCID, "zone-a", "sg-shared", keysGroupShared),
		keysLinkAs("uses", link.KindAWSVPCID, "web-policy", "sg-edge", keysGroupEdge),
		keysLinkAs("manages", link.KindAWSARN, "assets-of-ack", "bucket-assets", keysBucketAssets),
		keysLinkAs("manages", link.KindAWSARN, "logs-of-crossplane", "bucket-logs", keysBucketLogs),
	}
	// The image of Docker Hub names a repository that no resource of the cloud holds, and none holds the digest the Pod runs.
	dangling := []linktest.Dangling{{Rule: "uses " + link.KindOCIDigest, Count: 1}, {Rule: "uses " + link.KindOCIRepository, Count: 1}}

	keysJoin(t, kube, linktest.Expectation{At: 1, Links: strong, Dangling: dangling}, resources...)

	// A host name that an ExternalName Service stands for is the endpoint of a database cluster, which is probably the same thing: the kind is shared and weak, so only a read that asks for weak links shows it.
	endpoint := keysLinkAs("exposes", link.KindDNSName, "database", "database-cluster", keysDatabaseHost)
	endpoint.Via.Strength = link.Weak
	keysJoin(t, kube, linktest.Expectation{At: 1, Mode: linktest.ModeAll, Links: append(slices.Clone(strong), endpoint), Dangling: dangling}, resources...)
}

// What the catalog gives a type is the row of the table, or, for a type the table has no row for, the keys of its API group: a kind of ACK and a kind of Crossplane that only discovery finds are read, and a kind of a
// controller that makes nothing in AWS is not. A catalog that declared a key the SDK refuses would not be admitted, and the connection would not start.
func TestTheCatalogGivesEachTypeTheKeysOfItsRowOrOfItsAPIGroup(t *testing.T) {
	catalog := keysCatalog(t, nil)
	declared := map[string][]link.KeyField{}
	for _, typ := range catalog.Types {
		declared[typ.Type] = typ.Keys
	}

	for token, fields := range resourcers.KeyTable() {
		require.Contains(t, declared, token, "the cluster serves %s", token)
		assert.Equal(t, fields, declared[token], token)
	}
	assert.Equal(t, resourcers.GroupKeys(keysACKGroup), declared["k8s:"+keysACKGroup+"/buckets"])
	assert.Equal(t, resourcers.GroupKeys(keysCrossplaneGroup), declared["k8s:"+keysCrossplaneGroup+"/buckets"])
	assert.NotEmpty(t, declared["k8s:"+keysACKGroup+"/buckets"])
	assert.NotEmpty(t, declared["k8s:"+keysCrossplaneGroup+"/buckets"])
	assert.Empty(t, declared["k8s:cert-manager.io/certificates"], "a controller that makes nothing in AWS declares no key")
	linktest.Validate(t, catalog)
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
