package resourcers

import (
	"encoding/json"
	"strconv"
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
	keyInstance    = "i-0a1b2c3d4e5f60001"
	keyVolume      = "vol-0a1b2c3d4e5f60001"
	keyFileSystem  = "fs-0a1b2c3d4e5f60001"
	keyAccessPoint = "fsap-0a1b2c3d4e5f60001"
	keySubnet      = "subnet-0a1b2c3d4e5f60001"
	keyRole        = "arn:aws:iam::111122223333:role/shop-web-irsa"
	keyTargetGroup = "arn:aws:elasticloadbalancing:eu-west-1:111122223333:targetgroup/k8s-shop-web-4f3a2b1c9d/9e8d7c6b5a4f3e2d"
	keyRepository  = "111122223333.dkr.ecr.eu-west-1.amazonaws.com/shop/web"
	keyHubNginx    = "docker.io/library/nginx"
	keyBucketARN   = "arn:aws:s3:::shop-assets"
	keyDigest      = "sha256:0a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9"
)

const (
	keyIngressType     = "k8s:networking.k8s.io/ingresses"
	keyServiceType     = "k8s:/services"
	keyNodeType        = "k8s:/nodes"
	keyVolumeType      = "k8s:/persistentvolumes"
	keyAccountType     = "k8s:/serviceaccounts"
	keyPodType         = "k8s:/pods"
	keyBindingType     = "k8s:elbv2.k8s.aws/targetgroupbindings"
	keyENIConfigType   = "k8s:crd.k8s.amazonaws.com/eniconfigs"
	keyGroupPolicyType = "k8s:vpcresources.k8s.aws/securitygrouppolicies"
)

// The API groups of a controller of ACK and of a provider of Crossplane that make resources of AWS, each of a kind that a cluster serves.
const (
	keyACKGroup        = "s3.services.k8s.aws"
	keyCrossplaneGroup = "s3.aws.upbound.io"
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

// referenceKey is a reference that a resource makes under the relationship, which is how the host reads the keys of an object that names a resource of the cloud.
func referenceKey(relationship, kind, value string) link.Key {
	return link.Key{Kind: kind, Value: value, Relationship: relationship}
}

// unresolved is what a body leaves out when the values of a field are none of its kind: the count of them, by kind. A body that leaves nothing out gives a nil map.
func unresolved(kind string, count int) map[link.Drop]int {
	return map[link.Drop]int{{Kind: kind, Reason: link.DropUnresolved}: count}
}

// readKeys reads the keys of a body as the host reads them, with the SDK's reader of keys and the declarations of the type, and counts what the body holds that no key was made of.
func readKeys(t *testing.T, token string, body []byte) ([]link.Key, map[link.Drop]int) {
	t.Helper()
	declared, found := KeyTable()[token]
	require.True(t, found, "%s declares no key", token)
	return readDeclared(t, declared, body)
}

// readGroupKeys is readKeys for an object of a type that discovery found in an API group, which the rule of the group declares the keys of.
func readGroupKeys(t *testing.T, group string, body []byte) ([]link.Key, map[link.Drop]int) {
	t.Helper()
	declared := GroupKeys(group)
	require.NotEmpty(t, declared, "%s declares no key", group)
	return readDeclared(t, declared, body)
}

func readDeclared(t *testing.T, declared []link.KeyField, body []byte) ([]link.Key, map[link.Drop]int) {
	t.Helper()
	extractor, err := link.NewExtractor(link.Core(), declared)
	require.NoError(t, err)
	var left map[link.Drop]int
	keys := extractor.Extract(body, nil, func(drop link.Drop) {
		if left == nil {
			left = map[link.Drop]int{}
		}
		left[drop]++
	})
	return keys, left
}

// keyBody is the body of an object as the API server sends it: the JSON of the object the API types make.
func keyBody(t *testing.T, object any) []byte {
	t.Helper()
	body, err := json.Marshal(object)
	require.NoError(t, err)
	return body
}

func keyNodeBody(t *testing.T, providerID string) []byte {
	t.Helper()
	return keyBody(t, k8scorev1.Node{
		TypeMeta:   metav1.TypeMeta{APIVersion: "v1", Kind: "Node"},
		ObjectMeta: metav1.ObjectMeta{Name: "ip-10-0-1-11.eu-west-1.compute.internal"},
		Spec:       k8scorev1.NodeSpec{ProviderID: providerID},
	})
}

func keyVolumeBody(t *testing.T, source k8scorev1.PersistentVolumeSource) []byte {
	t.Helper()
	return keyBody(t, k8scorev1.PersistentVolume{
		TypeMeta:   metav1.TypeMeta{APIVersion: "v1", Kind: "PersistentVolume"},
		ObjectMeta: metav1.ObjectMeta{Name: "pvc-0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9"},
		Spec:       k8scorev1.PersistentVolumeSpec{PersistentVolumeSource: source},
	})
}

// keyCSI is the source of a volume that a CSI driver serves.
func keyCSI(driver, handle string) k8scorev1.PersistentVolumeSource {
	return k8scorev1.PersistentVolumeSource{CSI: &k8scorev1.CSIPersistentVolumeSource{Driver: driver, VolumeHandle: handle}}
}

func keyAccountBody(t *testing.T, annotations map[string]string) []byte {
	t.Helper()
	return keyBody(t, k8scorev1.ServiceAccount{
		TypeMeta:   metav1.TypeMeta{APIVersion: "v1", Kind: "ServiceAccount"},
		ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "shop", Annotations: annotations},
	})
}

// keyPodBody is the body of a Pod that runs the images as containers, and the images of its init containers, each of them named by its position. The status says what the kubelet resolved the images to.
func keyPodBody(t *testing.T, images, initImages []string, status ...k8scorev1.ContainerStatus) []byte {
	t.Helper()
	pod := k8scorev1.Pod{
		TypeMeta:   metav1.TypeMeta{APIVersion: "v1", Kind: "Pod"},
		ObjectMeta: metav1.ObjectMeta{Name: "web-5d8f7c9b6d-x2k4p", Namespace: "shop"},
		Status:     k8scorev1.PodStatus{ContainerStatuses: status},
	}
	for i, image := range images {
		pod.Spec.Containers = append(pod.Spec.Containers, k8scorev1.Container{Name: "container-" + strconv.Itoa(i), Image: image})
	}
	for i, image := range initImages {
		pod.Spec.InitContainers = append(pod.Spec.InitContainers, k8scorev1.Container{Name: "init-" + strconv.Itoa(i), Image: image})
	}
	return keyBody(t, pod)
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

// The annotation allows a name where it allows an identifier. A name is no value of the kind of the identifiers of groups: it makes no key, and the host counts it, by kind, as unresolved. Nor is an identifier written
// in capitals: AWS writes its identifiers in lower case, and the controller of the load balancer reads `SG-0123abcd` as the name of a group, which no group holds as its identifier.
func TestAGroupNamedByItsNameAndNotItsIdentifierMakesNoKeyAndIsCountedAsUnresolved(t *testing.T) {
	body := keyIngressBody(t, map[string]string{
		"alb.ingress.kubernetes.io/security-groups": keyGroupShared + ",my-named-group, web-tier, SG-0A1B2C3D4E5F60001, sg-0A1B2C3D4E5F60002",
	})

	keys, left := readKeys(t, keyIngressType, body)

	assert.Equal(t, []link.Key{usesKey(link.KindAWSVPCID, keyGroupShared)}, keys)
	assert.Equal(t, unresolved(link.KindAWSVPCID, 4), left)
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
	// The annotations and the status of a load balancer that a Service kept when it was one: the controller no longer acts on them, and the host names of the status are the old load balancer's.
	stale := map[string]string{
		"service.beta.kubernetes.io/aws-load-balancer-type":            "external",
		"service.beta.kubernetes.io/aws-load-balancer-security-groups": keyGroupEdge,
		"service.beta.kubernetes.io/aws-load-balancer-ssl-cert":        keyCertRSA,
	}
	old := k8scorev1.LoadBalancerIngress{Hostname: keyEdgeHost}
	for name, body := range map[string][]byte{
		"a cluster IP":                keyServiceBody(t, k8scorev1.ServiceTypeClusterIP, map[string]string{"prometheus.io/scrape": "true"}),
		"a load balancer of no cloud": keyServiceBody(t, k8scorev1.ServiceTypeLoadBalancer, nil, k8scorev1.LoadBalancerIngress{IP: "203.0.113.7"}),
		"a cluster IP that keeps the annotations and the status of a load balancer":     keyServiceBody(t, k8scorev1.ServiceTypeClusterIP, stale, old),
		"a node port that keeps the annotations and the status of a load balancer":      keyServiceBody(t, k8scorev1.ServiceTypeNodePort, stale, old),
		"a Service that has no type yet, with the annotations of a load balancer":       keyServiceBody(t, "", stale, old),
		"a cluster IP whose annotations are the stale groups, even the unresolved ones": keyServiceBody(t, k8scorev1.ServiceTypeClusterIP, map[string]string{"service.beta.kubernetes.io/aws-load-balancer-security-groups": "SG-0123abcd, web"}),
	} {
		keys, left := readKeys(t, keyServiceType, body)
		assert.Empty(t, keys, name)
		assert.Empty(t, left, "%s: a field that is not read counts nothing", name)
	}
}

// A Service that stands for a name names a host. The name is a DNS name, and one that no resource of the cloud holds as its endpoint joins nothing; it is shared and weak, so a host shows it only when asked for weak links.
func TestAnExternalNameServiceExposesTheHostNameItStandsFor(t *testing.T) {
	service := func(serviceType k8scorev1.ServiceType, name string) []byte {
		return keyBody(t, k8scorev1.Service{
			TypeMeta:   metav1.TypeMeta{APIVersion: "v1", Kind: "Service"},
			ObjectMeta: metav1.ObjectMeta{Name: "db", Namespace: "shop"},
			Spec:       k8scorev1.ServiceSpec{Type: serviceType, ExternalName: name},
		})
	}
	const endpoint = "db.cluster-ab12cd34ef56.eu-west-1.rds.amazonaws.com"

	keys, left := readKeys(t, keyServiceType, service(k8scorev1.ServiceTypeExternalName, endpoint))
	assert.Equal(t, []link.Key{referenceKey("exposes", link.KindDNSName, endpoint)}, keys)
	assert.Empty(t, left)

	keys, left = readKeys(t, keyServiceType, service(k8scorev1.ServiceTypeExternalName, "my-database"))
	assert.Empty(t, keys, "a name of one label names a thing of one network, and no value two plugins can share")
	assert.Equal(t, unresolved(link.KindDNSName, 1), left)

	keys, left = readKeys(t, keyServiceType, service(k8scorev1.ServiceTypeClusterIP, endpoint))
	assert.Empty(t, keys, "a Service that is not of type ExternalName stands for no name")
	assert.Empty(t, left)
}

func TestANodeOfAWSReferencesTheInstanceItsProviderIDNamesAndNoOtherNodeDoes(t *testing.T) {
	instance := []link.Key{referenceKey("runs_on", link.KindAWSEC2Instance, keyInstance)}
	for _, tc := range []struct {
		name, providerID string
		keys             []link.Key
		left             map[link.Drop]int
	}{
		{"an instance", "aws:///eu-west-1a/" + keyInstance, instance, nil},
		{"an instance, in the older form of the provider ID", "aws://eu-west-1a/" + keyInstance, instance, nil},
		{"a machine of GCE", "gce://my-project/europe-west1-b/gke-node-1", nil, nil},
		{"a machine of Azure", "azure:///subscriptions/0a1b2c3d/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/node-1", nil, nil},
		{"a node of kind", "kind://docker/kind/kind-control-plane", nil, nil},
		{"a node of Fargate, which runs on no instance, is counted", "aws:///eu-west-1a/fargate-ip-10-0-1-11.eu-west-1.compute.internal", nil, unresolved(link.KindAWSEC2Instance, 1)},
		{"a node with no provider ID", "", nil, nil},
	} {
		keys, left := readKeys(t, keyNodeType, keyNodeBody(t, tc.providerID))
		assert.Equal(t, tc.keys, keys, tc.name)
		assert.Equal(t, tc.left, left, tc.name)
	}
}

func TestANodeClaimOfAWSManagesTheInstanceItsProviderIDNamesAndNoOtherNodeClaimDoes(t *testing.T) {
	instance := []link.Key{referenceKey("manages", link.KindAWSEC2Instance, "i-0abcdef1234567890")}
	declared := KeyTable()["k8s:karpenter.sh/nodeclaims"]
	require.NotEmpty(t, declared, "a NodeClaim declares no key")
	for _, tc := range []struct {
		name, body string
		keys       []link.Key
	}{
		{"an instance", `{"status":{"providerID":"aws:///us-west-2a/i-0abcdef1234567890"}}`, instance},
		{"a machine of kwok", `{"status":{"providerID":"kwok://default-abc"}}`, nil},
		{"not launched yet", `{"status":{}}`, nil},
	} {
		keys, left := readDeclared(t, declared, []byte(tc.body))
		assert.Equal(t, tc.keys, keys, tc.name)
		assert.Empty(t, left, tc.name)
	}
}

func TestAPersistentVolumeIsBackedByTheVolumeOrTheFileSystemOfTheDriverThatServesIt(t *testing.T) {
	backedBy := func(kind, value string) link.Key { return referenceKey("backed_by", kind, value) }
	volume, fileSystem, accessPoint := backedBy(link.KindAWSEBSVolume, keyVolume), backedBy(link.KindAWSEFSFileSystem, keyFileSystem), backedBy(link.KindAWSEFSAccessPoint, keyAccessPoint)
	noAccessPoint := unresolved(link.KindAWSEFSAccessPoint, 1)
	for _, tc := range []struct {
		name   string
		source k8scorev1.PersistentVolumeSource
		keys   []link.Key
		left   map[link.Drop]int
	}{
		{"the CSI driver of EBS", keyCSI("ebs.csi.aws.com", keyVolume), []link.Key{volume}, nil},
		{"the CSI driver of EFS, with a path and an access point", keyCSI("efs.csi.aws.com", keyFileSystem+":/data:"+keyAccessPoint), []link.Key{fileSystem, accessPoint}, nil},
		{"the CSI driver of EFS, with an access point and no path", keyCSI("efs.csi.aws.com", keyFileSystem+"::"+keyAccessPoint), []link.Key{fileSystem, accessPoint}, nil},
		{"the CSI driver of EFS, with no access point: the field of access points counts the handle", keyCSI("efs.csi.aws.com", keyFileSystem), []link.Key{fileSystem}, noAccessPoint},
		{"the CSI driver of EFS, with a path and no access point", keyCSI("efs.csi.aws.com", keyFileSystem+":/data"), []link.Key{fileSystem}, noAccessPoint},
		{"the CSI driver of EBS, with a handle that is no volume", keyCSI("ebs.csi.aws.com", keyFileSystem), nil, unresolved(link.KindAWSEBSVolume, 1)},
		{"a driver of another cloud", keyCSI("pd.csi.storage.gke.io", "projects/my-project/zones/europe-west1-b/disks/disk-1"), nil, nil},
		{"a volume that is no CSI volume", k8scorev1.PersistentVolumeSource{NFS: &k8scorev1.NFSVolumeSource{Server: "nfs.example.test", Path: "/export"}}, nil, nil},
		{
			"an in-tree volume, with its zone",
			k8scorev1.PersistentVolumeSource{AWSElasticBlockStore: &k8scorev1.AWSElasticBlockStoreVolumeSource{VolumeID: "aws://eu-west-1a/" + keyVolume}},
			[]link.Key{volume}, nil,
		},
		{
			"an in-tree volume, by its identifier",
			k8scorev1.PersistentVolumeSource{AWSElasticBlockStore: &k8scorev1.AWSElasticBlockStoreVolumeSource{VolumeID: keyVolume}},
			[]link.Key{volume}, nil,
		},
		{
			"an in-tree volume written in capitals is a name",
			k8scorev1.PersistentVolumeSource{AWSElasticBlockStore: &k8scorev1.AWSElasticBlockStoreVolumeSource{VolumeID: "aws://eu-west-1a/VOL-0A1B2C3D4E5F60001"}},
			nil, unresolved(link.KindAWSEBSVolume, 1),
		},
	} {
		keys, left := readKeys(t, keyVolumeType, keyVolumeBody(t, tc.source))
		assert.Equal(t, tc.keys, keys, tc.name)
		assert.Equal(t, tc.left, left, tc.name)
	}
}

func TestAServiceAccountAuthenticatesWithTheRoleItsAnnotationNames(t *testing.T) {
	role := []link.Key{referenceKey("authenticates_with", link.KindAWSARN, keyRole)}
	for _, tc := range []struct {
		name        string
		annotations map[string]string
		keys        []link.Key
		left        map[link.Drop]int
	}{
		{"a role", map[string]string{"eks.amazonaws.com/role-arn": keyRole}, role, nil},
		{"a role with a path", map[string]string{"eks.amazonaws.com/role-arn": "arn:aws:iam::111122223333:role/service-role/shop-web-irsa"}, []link.Key{referenceKey("authenticates_with", link.KindAWSARN, "arn:aws:iam::111122223333:role/service-role/shop-web-irsa")}, nil},
		{"an annotation that names a role and no ARN", map[string]string{"eks.amazonaws.com/role-arn": "shop-web-irsa"}, nil, unresolved(link.KindAWSARN, 1)},
		{"no annotation", nil, nil, nil},
		{"annotations of other controllers", map[string]string{"kubernetes.io/enforce-mountable-secrets": "true", "eks.amazonaws.com/sts-regional-endpoints": "true"}, nil, nil},
		{"an annotation with nothing in it", map[string]string{"eks.amazonaws.com/role-arn": ""}, nil, nil},
	} {
		keys, left := readKeys(t, keyAccountType, keyAccountBody(t, tc.annotations))
		assert.Equal(t, tc.keys, keys, tc.name)
		assert.Equal(t, tc.left, left, tc.name)
	}
}

// A Pod refers to the repository of each image its containers run and to the digest the kubelet resolved it to. Each is one key however many containers share it.
func TestAPodUsesTheRepositoryAndTheDigestOfEachImageItRunsOnce(t *testing.T) {
	const (
		other    = "sha256:1111111111111111111111111111111111111111111111111111111111111111"
		configID = "sha256:2222222222222222222222222222222222222222222222222222222222222222"
	)
	repository, hub := referenceKey("uses", link.KindOCIRepository, keyRepository), referenceKey("uses", link.KindOCIRepository, keyHubNginx)
	digest := func(value string) link.Key { return referenceKey("uses", link.KindOCIDigest, value) }
	for _, tc := range []struct {
		name     string
		images   []string
		imageIDs []string
		keys     []link.Key
	}{
		{"an image Docker pulled", []string{keyRepository + ":1.4.2"}, []string{"docker-pullable://" + keyRepository + "@" + keyDigest}, []link.Key{repository, digest(keyDigest)}},
		{"an image containerd or CRI-O pulled", []string{keyRepository + ":1.4.2"}, []string{keyRepository + "@" + keyDigest}, []link.Key{repository, digest(keyDigest)}},
		{
			"two tags of one image and another image",
			[]string{keyRepository + ":1.4.2", keyRepository + ":latest", "nginx:1.25"},
			[]string{keyRepository + "@" + keyDigest, keyRepository + "@" + keyDigest, keyHubNginx + "@" + other},
			[]link.Key{repository, hub, digest(keyDigest), digest(other)},
		},
		{"a Pod that has not pulled its image yet", []string{keyRepository + ":1.4.2"}, []string{""}, []link.Key{repository}},
		{"a Pod with no status", []string{keyRepository + ":1.4.2"}, nil, []link.Key{repository}},
		// The image ID of an image that was loaded onto the node names its configuration. No declaration can leave it out: it is a key that no digest of a manifest is equal to.
		{"an image Docker loaded and never pulled", []string{keyRepository + ":1.4.2"}, []string{"docker://" + configID}, []link.Key{repository, digest(configID)}},
		{"an image containerd loaded and never pulled", []string{keyRepository + ":1.4.2"}, []string{configID}, []link.Key{repository, digest(configID)}},
		{"a Pod with no container", nil, nil, nil},
	} {
		statuses := make([]k8scorev1.ContainerStatus, len(tc.imageIDs))
		for i, id := range tc.imageIDs {
			statuses[i] = k8scorev1.ContainerStatus{Name: "container-" + strconv.Itoa(i), ImageID: id}
		}
		keys, left := readKeys(t, keyPodType, keyPodBody(t, tc.images, nil, statuses...))
		assert.Equal(t, tc.keys, keys, tc.name)
		assert.Empty(t, left, tc.name)
	}
}

func TestAnInitContainersImageIsNotReadOfAPod(t *testing.T) {
	image := keyRepository + `@` + keyDigest
	body := []byte(`{"spec":{"initContainers":[{"image":"` + image + `"}],"ephemeralContainers":[{"image":"` + image + `"}]},"status":{"initContainerStatuses":[{"imageID":"` + image + `"}],"ephemeralContainerStatuses":[{"imageID":"` + image + `"}]}}`)

	keys, left := readKeys(t, keyPodType, body)

	assert.Empty(t, keys)
	assert.Empty(t, left)
}

// An OCIRepository of Flux uses the repository it names and the digest of the manifest its artifact was pulled from. The digest of the artifact is of the archive Flux stores, which nothing else holds.
func TestAnOCIRepositoryOfFluxUsesItsRepositoryAndTheManifestItPulled(t *testing.T) {
	const stored = "sha256:1111111111111111111111111111111111111111111111111111111111111111"
	repository, digest := referenceKey("uses", link.KindOCIRepository, "ghcr.io/shop/manifests"), referenceKey("uses", link.KindOCIDigest, keyDigest)
	for name, revision := range map[string]string{"by tag": "v1.2.3@" + keyDigest, "by digest": keyDigest} {
		keys, left := readKeys(t, "k8s:source.toolkit.fluxcd.io/ocirepositories", []byte(`{"spec":{"url":"oci://ghcr.io/shop/manifests"},"status":{"artifact":{"revision":"`+revision+`","digest":"`+stored+`"}}}`))
		assert.Equal(t, []link.Key{repository, digest}, keys, name)
		assert.Empty(t, left, name)
	}

	keys, left := readKeys(t, "k8s:source.toolkit.fluxcd.io/ocirepositories", []byte(`{"spec":{"url":"oci://ghcr.io/shop/manifests"}}`))
	assert.Equal(t, []link.Key{repository}, keys, "one that has pulled nothing")
	assert.Empty(t, left)
}

func TestATargetGroupBindingUsesTheTargetGroupItNames(t *testing.T) {
	binding := func(spec string) []byte {
		return []byte(`{"apiVersion":"elbv2.k8s.aws/v1beta1","kind":"TargetGroupBinding","metadata":{"name":"web","namespace":"shop"},"spec":` + spec + `}`)
	}

	keys, left := readKeys(t, keyBindingType, binding(`{"serviceRef":{"name":"web","port":8080},"targetGroupARN":"`+keyTargetGroup+`","targetType":"ip"}`))
	assert.Equal(t, []link.Key{usesKey(link.KindAWSARN, keyTargetGroup)}, keys)
	assert.Empty(t, left)

	keys, left = readKeys(t, keyBindingType, binding(`{"serviceRef":{"name":"web","port":8080},"targetType":"ip"}`))
	assert.Empty(t, keys)
	assert.Empty(t, left)
}

func TestAnENIConfigUsesItsSubnetAndItsSecurityGroups(t *testing.T) {
	config := func(spec string) []byte {
		return []byte(`{"apiVersion":"crd.k8s.amazonaws.com/v1alpha1","kind":"ENIConfig","metadata":{"name":"eu-west-1a"},"spec":` + spec + `}`)
	}

	keys, left := readKeys(t, keyENIConfigType, config(`{"securityGroups":["`+keyGroupWeb+`","`+keyGroupShared+`"],"subnet":"`+keySubnet+`"}`))
	assert.Equal(t, []link.Key{usesKey(link.KindAWSVPCID, keySubnet), usesKey(link.KindAWSVPCID, keyGroupWeb), usesKey(link.KindAWSVPCID, keyGroupShared)}, keys)
	assert.Empty(t, left)

	keys, left = readKeys(t, keyENIConfigType, config(`{"subnet":"`+keySubnet+`"}`))
	assert.Equal(t, []link.Key{usesKey(link.KindAWSVPCID, keySubnet)}, keys, "a configuration with no group names its subnet only")
	assert.Empty(t, left)
}

// The groups of a policy are listed by their identifiers. A value that is no identifier is a name, which no kind accepts: the host counts it as unresolved.
func TestASecurityGroupPolicyUsesTheGroupsItNamesAndAGroupNamedByItsNameIsUnresolved(t *testing.T) {
	body := []byte(`{"apiVersion":"vpcresources.k8s.aws/v1beta1","kind":"SecurityGroupPolicy","metadata":{"name":"web","namespace":"shop"},` +
		`"spec":{"podSelector":{"matchLabels":{"app":"web"}},"securityGroups":{"groupIds":["` + keyGroupWeb + `","web-tier"]}}}`)

	keys, left := readKeys(t, keyGroupPolicyType, body)

	assert.Equal(t, []link.Key{usesKey(link.KindAWSVPCID, keyGroupWeb)}, keys)
	assert.Equal(t, unresolved(link.KindAWSVPCID, 1), left)
}

// The controllers that make resources of AWS from objects of a cluster write the ARN of what they made into the status of the object: the object manages that resource, whatever kind it is of.
func TestTheObjectOfAControllerThatMakesResourcesOfAWSManagesTheResourceItsStatusNames(t *testing.T) {
	manages := []link.Key{referenceKey("manages", link.KindAWSARN, keyBucketARN)}
	for name, tc := range map[string]struct {
		group, made, notMade string
	}{
		"an object of ACK": {
			keyACKGroup,
			`{"apiVersion":"s3.services.k8s.aws/v1alpha1","kind":"Bucket","metadata":{"name":"assets","namespace":"shop"},"spec":{"name":"shop-assets"},` +
				`"status":{"ackResourceMetadata":{"arn":"` + keyBucketARN + `","ownerAccountID":"111122223333","region":"eu-west-1"}}}`,
			`{"apiVersion":"s3.services.k8s.aws/v1alpha1","kind":"Bucket","metadata":{"name":"assets","namespace":"shop"},"spec":{"name":"shop-assets"},"status":{"ackResourceMetadata":{"ownerAccountID":"111122223333"}}}`,
		},
		"an object of Crossplane": {
			keyCrossplaneGroup,
			`{"apiVersion":"s3.aws.upbound.io/v1beta1","kind":"Bucket","metadata":{"name":"assets"},"spec":{"forProvider":{"region":"eu-west-1"}},` +
				`"status":{"atProvider":{"arn":"` + keyBucketARN + `","id":"shop-assets"}}}`,
			`{"apiVersion":"s3.aws.upbound.io/v1beta1","kind":"Bucket","metadata":{"name":"assets"},"spec":{"forProvider":{"region":"eu-west-1"}},"status":{"conditions":[{"type":"Ready","status":"False"}]}}`,
		},
	} {
		keys, left := readGroupKeys(t, tc.group, []byte(tc.made))
		assert.Equal(t, manages, keys, name)
		assert.Empty(t, left, name)

		keys, left = readGroupKeys(t, tc.group, []byte(tc.notMade))
		assert.Empty(t, keys, "%s: the resource is not made yet, and its status has no ARN", name)
		assert.Empty(t, left, name)
	}

	keys, left := readGroupKeys(t, keyACKGroup, []byte(`{"status":{"ackResourceMetadata":{"arn":"shop-assets"}}}`))
	assert.Empty(t, keys)
	assert.Equal(t, unresolved(link.KindAWSARN, 1), left, "a value that is no ARN is counted")
}

// The API group says which controller made the object. The suffixes begin at a dot, so the group of the controllers' own types (an AdoptedResource, a ProviderConfig) and a group that merely ends alike read nothing.
func TestOnlyTheGroupsOfTheControllersOfAWSGiveTheirTypesAKey(t *testing.T) {
	for group, declares := range map[string]bool{
		"s3.services.k8s.aws":              true,
		"rds.services.k8s.aws":             true,
		"s3.aws.upbound.io":                true,
		"ec2.aws.upbound.io":               true,
		"services.k8s.aws":                 false,
		"aws.upbound.io":                   false,
		"notservices.k8s.aws":              false,
		"s3.services.k8s.aws.example.test": false,
		"elbv2.k8s.aws":                    false,
		"cert-manager.io":                  false,
		"apps":                             false,
		"":                                 false,
	} {
		assert.Equal(t, declares, len(GroupKeys(group)) != 0, "the group %q", group)
	}
}
