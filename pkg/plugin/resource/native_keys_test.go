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
	keysGroupWeb    = "sg-0a1b2c3d4e5f60001"
	keysGroupShared = "sg-0a1b2c3d4e5f60002"
	keysGroupEdge   = "sg-0a1b2c3d4e5f60003"
	keysCertRSA     = "arn:aws:acm:eu-west-1:111122223333:certificate/11111111-2222-3333-4444-555555555555"
	keysCertECDSA   = "arn:aws:acm:eu-west-1:111122223333:certificate/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
	keysSharedARN   = "arn:aws:elasticloadbalancing:eu-west-1:111122223333:loadbalancer/app/k8s-shared-0a1b2c3d4e/50dc6c495c0c9188"
	keysSharedHost  = "k8s-shared-0a1b2c3d4e-1234567890.eu-west-1.elb.amazonaws.com"
	keysEdgeARN     = "arn:aws:elasticloadbalancing:eu-west-1:111122223333:loadbalancer/net/edge-nlb/3b2a1c0d9e8f7a6b"
	keysEdgeHost    = "edge-nlb-5a4b3c2d1e.elb.eu-west-1.amazonaws.com"
	keysOrphanHost  = "orphan-nlb-0123456789.elb.eu-west-1.amazonaws.com"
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

func TestNativeCatalogDeclaresKeysThatTheHostAdmits(t *testing.T) {
	linktest.Validate(t, keysCatalog(t, keysIdentity("6f1c9a52-3b7e-4d08-9c4e-0a1b2c3d4e5f")))
}

// An Ingress and the resources of the cloud that its keys name are joined by the rules a host derives from the declarations: a reference under `uses` links to the resources that hold the value. The keys of
// each Kubernetes object are read from its body through the catalog the plugin serves, and what the cloud holds is what its plugin declares for the types of groups, certificates and load balancers.
func TestTheKeysTheCatalogDeclaresJoinIngressesAndServicesToTheResourcesOfTheCloudThatHoldThem(t *testing.T) {
	catalog := keysCatalog(t, nil)
	read := func(token string, body []byte) []linktest.Key {
		keys := linktest.Keys(t, catalog, token, body)
		held := make([]linktest.Key, len(keys))
		for i, key := range keys {
			held[i] = linktest.Key{Key: key}
		}
		return held
	}
	kubernetes := func(id, typ string, keys []linktest.Key) linktest.Resource {
		return linktest.Resource{ID: id, Plugin: "kubernetes", Environment: "cluster", Type: typ, Scope: "shop", Name: id, Keys: keys}
	}
	cloud := func(id, typ string, held ...link.Key) linktest.Resource {
		keys := make([]linktest.Key, len(held))
		for i, key := range held {
			keys[i] = linktest.Key{Key: key}
		}
		return linktest.Resource{ID: id, Plugin: "aws", Environment: "account", Type: typ, Name: id, Keys: keys}
	}
	holds := func(kind, value string) link.Key { return link.Key{Kind: kind, Value: value} }
	resources := []linktest.Resource{
		// Two Ingresses of one IngressGroup, which share the load balancer their status names.
		kubernetes("web", "ingresses", read("k8s:networking.k8s.io/ingresses", keysIngressBody(t, map[string]string{
			"alb.ingress.kubernetes.io/group.name":      "shared",
			"alb.ingress.kubernetes.io/security-groups": keysGroupWeb + ", " + keysGroupShared,
			"alb.ingress.kubernetes.io/certificate-arn": keysCertRSA + "," + keysCertECDSA,
		}, keysSharedHost))),
		kubernetes("api", "ingresses", read("k8s:networking.k8s.io/ingresses", keysIngressBody(t, map[string]string{
			"alb.ingress.kubernetes.io/group.name":      "shared",
			"alb.ingress.kubernetes.io/security-groups": keysGroupShared + ",my-named-group",
		}, keysSharedHost))),
		kubernetes("edge", "services", read("k8s:/services", keysServiceBody(t, map[string]string{
			"service.beta.kubernetes.io/aws-load-balancer-security-groups": keysGroupEdge,
			"service.beta.kubernetes.io/aws-load-balancer-ssl-cert":        keysCertRSA,
		}, keysEdgeHost))),
		// A Service whose load balancer no resource that is recorded holds.
		kubernetes("orphan", "services", read("k8s:/services", keysServiceBody(t, nil, keysOrphanHost))),

		cloud("sg-web", "securitygroups", holds(link.KindAWSVPCID, keysGroupWeb)),
		cloud("sg-shared", "securitygroups", holds(link.KindAWSVPCID, keysGroupShared)),
		cloud("sg-edge", "securitygroups", holds(link.KindAWSVPCID, keysGroupEdge)),
		cloud("cert-rsa", "certificates", holds(link.KindAWSARN, keysCertRSA)),
		cloud("cert-ecdsa", "certificates", holds(link.KindAWSARN, keysCertECDSA)),
		cloud("alb-shared", "loadbalancers", holds(link.KindAWSARN, keysSharedARN), holds(link.KindAWSELBDNS, keysSharedHost)),
		cloud("nlb-edge", "loadbalancers", holds(link.KindAWSARN, keysEdgeARN), holds(link.KindAWSELBDNS, keysEdgeHost)),
	}
	usesRule := func(kind string) linktest.Rule {
		return linktest.Rule{
			Name: "uses " + kind, Join: linktest.RuleReference, Kind: kind, Relationship: "uses", Sense: linktest.SenseForward, Strength: link.Strong,
		}
	}
	groups, arns, balancers := usesRule(link.KindAWSVPCID), usesRule(link.KindAWSARN), usesRule(link.KindAWSELBDNS)
	made := func(rule linktest.Rule, from, to, value string) linktest.Link {
		return linktest.Link{
			From: from, To: to, Relationship: "uses", Sense: linktest.SenseForward,
			Via: linktest.Via{Kind: rule.Kind, Value: value, Rule: rule.Name, Strength: link.Strong},
		}
	}
	want := linktest.Expectation{
		At: 1,
		Links: []linktest.Link{
			made(groups, "web", "sg-web", keysGroupWeb), made(groups, "web", "sg-shared", keysGroupShared),
			made(arns, "web", "cert-rsa", keysCertRSA), made(arns, "web", "cert-ecdsa", keysCertECDSA),
			made(balancers, "web", "alb-shared", keysSharedHost),
			made(groups, "api", "sg-shared", keysGroupShared), made(balancers, "api", "alb-shared", keysSharedHost),
			made(groups, "edge", "sg-edge", keysGroupEdge), made(arns, "edge", "cert-rsa", keysCertRSA),
			made(balancers, "edge", "nlb-edge", keysEdgeHost),
		},
		Dangling: []linktest.Dangling{{Rule: balancers.Name, Count: 1}},
	}
	joined := linktest.Case{
		Name: "ingresses and services of the cluster, and the cloud", Joins: []linktest.Join{linktest.JoinStore},
		Rules: []linktest.Rule{groups, arns, balancers},
	}
	world := linktest.Scenario{Name: "a cluster with load balancers", Resources: resources}

	got := linktest.Evaluate(t, joined, world, want)

	require.Empty(t, linktest.Differences(want, got), "a reference that names a name, and a load balancer that nobody holds, make no link")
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
