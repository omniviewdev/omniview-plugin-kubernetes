package resourcers

import (
	"strings"

	"github.com/omniviewdev/plugin-sdk/pkg/link"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// loadBalancerHostnames is the path of the host names that the cloud gave the load balancer of an Ingress or of a Service of type LoadBalancer, which the status of the object lists, one for each address.
const loadBalancerHostnames = "status.loadBalancer.ingress.#.hostname"

// templateImages is the path of the images of the containers of a workload's Pod template.
const templateImages = "spec.template.spec.containers.#.image"

// The API groups of the controllers that make resources of AWS from objects of a cluster, which GroupKeys reads the objects of a discovered type by. The controllers of ACK serve each service under
// `<service>.services.k8s.aws`, and the provider of AWS of Crossplane serves each under `<service>.aws.upbound.io`. The suffixes begin at the dot: the group of exactly `services.k8s.aws` or `aws.upbound.io`
// holds the controllers' own types (an AdoptedResource, a ProviderConfig), which manage nothing.
const (
	ackGroupSuffix        = ".services.k8s.aws"
	crossplaneGroupSuffix = ".aws.upbound.io"
)

// annotationPath is the path of an annotation in the body of an object. The dots of its name are part of the name and not steps of the path, so each is escaped.
func annotationPath(name string) string {
	return "metadata.annotations." + strings.ReplaceAll(name, ".", `\.`)
}

// KeyTable returns the keys the Kubernetes resource types declare, which the host reads from the body of each object with the SDK's one reader of keys (package link) and joins to the resources of other plugins
// that carry the same value: two resources that no relationship relates are one thing when both carry a value that identifies it, and the plugin never names the other plugin. Types are named as RelationshipTable
// names them, by the native API group and plural resource, independent of served version, and every path stays inside what the host reads in place (a literal member, an escaped name, `#` for each element of a list).
//
// Every row is a reference, held by the object that refers to what it names, under the relationship that reads from the object to the resource (resource.RelationshipType.HolderDirection: each relationship here is held by
// its origin). A Node `runs_on` the instance its provider ID names, a PersistentVolume is `backed_by` the volume or the file system its driver serves, a ServiceAccount `authenticates_with` the role its annotation names,
// a Pod, a workload, an Ingress, a Service, a TargetGroupBinding, an ENIConfig and a SecurityGroupPolicy `uses` what they name, a Service `exposes` the host an ExternalName names, and the objects of a controller that makes resources of
// AWS `manage` them (GroupKeys).
//
// A field is read only for an object it is about, which its condition says (link.KeyCondition): the provider ID of a Node that begins `aws://`, the volume handle of a PersistentVolume whose driver is the one of EBS or of EFS, and,
// of a Service, what a load balancer gives it only when it is of type LoadBalancer and the name of an ExternalName only when it is of that type. A Service that is no longer of type LoadBalancer keeps its annotations and
// refers to nothing. An object that does not meet a condition gives no key of the field and leaves nothing out: the host counts only the values that a field read and its kind refused.
//
// What an Ingress and a Service carry of the load balancer that the cloud made for them (a Service has one when it is of type LoadBalancer) is the security groups and the certificates that their annotations list
// (a comma list in one text, so the field names its separator) and the load balancer that their status names. The Ingresses of one IngressGroup share one load balancer, so each of them lists its host name. The annotation of
// security groups allows a name where it allows an identifier, and a name is no value of the kind (AWS writes its identifiers in lower case, so `SG-0123abcd` is a name): the host counts it as unresolved and makes no key of it.
//
// A volume handle of EFS names a file system, and an access point when it has one: the two fields read one path, and a handle with no access point counts one unresolved value of the kind of the access points.
//
// A Pod declares one field, the image ID of each of its containers, and gets one key for each digest: the digest of the manifest the kubelet pulled, which is the manifest list of an image built for several platforms. A Pod that
// has not pulled its images yet has no image ID and gives no key. An image that was loaded onto the node and never pulled has a bare `sha256:` image ID, the digest of its configuration: the kind cannot tell it from the digest
// of a manifest, so it is a key, and it joins nothing that holds the digest of a manifest. The images of the init and ephemeral containers are not declared.
//
// A Deployment, StatefulSet, DaemonSet, Job and CronJob declare the repository of each image of the containers of their Pod template: the tag and the digest are no part of it. A Pod that none of them makes (a bare or static Pod,
// or one of another controller) refers to no repository.
//
// No other type declares a key. The host reads the keys of every member of a type it follows, and a cluster holds far more Pods than load balancers: a type declares keys when a link needs them.
//
// Coverage is what these fields say, and no more. No key comes of the security groups of the frontend NLB of an Ingress (`alb.ingress.kubernetes.io/frontend-nlb-security-groups`) or of the cloud provider's
// `service.beta.kubernetes.io/aws-load-balancer-extra-security-groups`; of the certificates that an IngressClassParams sets or that the controller discovers from host names (an Ingress whose IngressClassParams sets
// `certificateArn` still refers to the certificates of its annotation, which the controller then ignores); of what the controller creates itself or finds by tag; of the Gateway API; of `spec.loadBalancerClass`, which names
// the controller that serves a Service and no load balancer (only the status does); of the subnets and security groups that the annotation of a Pod holds in a JSON text (`vpc.amazonaws.com/pod-eni`, which no path
// reads); of an IP address; or of a Node of another cloud.
func KeyTable() map[string][]link.KeyField {
	var (
		uses              = string(resource.RelUses)
		runsOn            = string(resource.RelRunsOn)
		backedBy          = string(resource.RelBackedBy)
		authenticatesWith = string(resource.RelAuthenticatesWith)
		exposes           = string(resource.RelExposes)
	)
	var (
		// A Node of AWS has a provider ID that begins `aws://`. A Node of another cloud, or of none, is not read, so its provider ID is not counted as a value that no kind accepts.
		onAWS = &link.KeyCondition{Path: "spec.providerID", Values: []string{"aws://"}, Prefix: true}
		// A NodeClaim of Karpenter holds the provider ID of the machine it launched in its status, once there is one.
		claimedOnAWS = &link.KeyCondition{Path: "status.providerID", Values: []string{"aws://"}, Prefix: true}
		// The driver of a CSI volume says what its handle is.
		ebsDriver = &link.KeyCondition{Path: "spec.csi.driver", Values: []string{"ebs.csi.aws.com"}}
		efsDriver = &link.KeyCondition{Path: "spec.csi.driver", Values: []string{"efs.csi.aws.com"}}
		// A Service has a load balancer when it is of type LoadBalancer, and stands for a name when it is of type ExternalName.
		loadBalancer = &link.KeyCondition{Path: "spec.type", Values: []string{"LoadBalancer"}}
		externalName = &link.KeyCondition{Path: "spec.type", Values: []string{"ExternalName"}}
	)
	return map[string][]link.KeyField{
		// ── k8s:/nodes ─────────────────────────────────────────────
		"k8s:/nodes": {
			{Kind: link.KindAWSEC2Instance, Path: "spec.providerID", Relationship: runsOn, When: onAWS},
		},

		// ── k8s:karpenter.sh/nodeclaims ────────────────────────────
		// Karpenter makes the instance for the NodeClaim, so the claim manages it; the Node it becomes runs on it.
		"k8s:karpenter.sh/nodeclaims": {
			{Kind: link.KindAWSEC2Instance, Path: "status.providerID", Relationship: string(resource.RelManages), When: claimedOnAWS},
		},

		// ── k8s:/persistentvolumes ─────────────────────────────────
		// The volume of the CSI driver of EBS, the file system and the access point of the one of EFS (all in one handle), and the volume of the in-tree plugin that the API still has.
		"k8s:/persistentvolumes": {
			{Kind: link.KindAWSEBSVolume, Path: "spec.csi.volumeHandle", Relationship: backedBy, When: ebsDriver},
			{Kind: link.KindAWSEFSFileSystem, Path: "spec.csi.volumeHandle", Relationship: backedBy, When: efsDriver},
			{Kind: link.KindAWSEFSAccessPoint, Path: "spec.csi.volumeHandle", Relationship: backedBy, When: efsDriver},
			{Kind: link.KindAWSEBSVolume, Path: "spec.awsElasticBlockStore.volumeID", Relationship: backedBy},
		},

		// ── k8s:/serviceaccounts ───────────────────────────────────
		"k8s:/serviceaccounts": {
			{Kind: link.KindAWSARN, Path: annotationPath("eks.amazonaws.com/role-arn"), Relationship: authenticatesWith},
		},

		// ── k8s:/pods ──────────────────────────────────────────────
		// The digest the kubelet resolved each image to, which a registry and a build name the same image by. The workload that makes the Pod names the repository (below).
		"k8s:/pods": {
			{Kind: link.KindOCIDigest, Path: "status.containerStatuses.#.imageID", Relationship: uses},
		},

		// ── the workloads that make Pods ───────────────────────────
		// The repository of each image of the Pod template. A ReplicaSet restates its Deployment, so it declares none.
		"k8s:apps/deployments":  {{Kind: link.KindOCIRepository, Path: templateImages, Relationship: uses}},
		"k8s:apps/statefulsets": {{Kind: link.KindOCIRepository, Path: templateImages, Relationship: uses}},
		"k8s:apps/daemonsets":   {{Kind: link.KindOCIRepository, Path: templateImages, Relationship: uses}},
		"k8s:batch/jobs":        {{Kind: link.KindOCIRepository, Path: templateImages, Relationship: uses}},
		"k8s:batch/cronjobs":    {{Kind: link.KindOCIRepository, Path: "spec.jobTemplate." + templateImages, Relationship: uses}},

		// ── k8s:elbv2.k8s.aws/targetgroupbindings ──────────────────────────
		"k8s:elbv2.k8s.aws/targetgroupbindings": {
			{Kind: link.KindAWSARN, Path: "spec.targetGroupARN", Relationship: uses},
		},

		// ── k8s:crd.k8s.amazonaws.com/eniconfigs ───────────────────────────
		// A path that names a list reads each of its elements (a path may not end with `#`, which counts them).
		"k8s:crd.k8s.amazonaws.com/eniconfigs": {
			{Kind: link.KindAWSVPCID, Path: "spec.subnet", Relationship: uses},
			{Kind: link.KindAWSVPCID, Path: "spec.securityGroups", Relationship: uses},
		},

		// ── k8s:vpcresources.k8s.aws/securitygrouppolicies ─────────────────────────
		"k8s:vpcresources.k8s.aws/securitygrouppolicies": {
			{Kind: link.KindAWSVPCID, Path: "spec.securityGroups.groupIds", Relationship: uses},
		},

		// ── k8s:networking.k8s.io/ingresses ────────────────────────────────
		"k8s:networking.k8s.io/ingresses": {
			{Kind: link.KindAWSVPCID, Path: annotationPath("alb.ingress.kubernetes.io/security-groups"), Split: ",", Relationship: uses},
			{Kind: link.KindAWSARN, Path: annotationPath("alb.ingress.kubernetes.io/certificate-arn"), Split: ",", Relationship: uses},
			{Kind: link.KindAWSELBDNS, Path: loadBalancerHostnames, Relationship: uses},
		},

		// ── k8s:/services ──────────────────────────────────────
		"k8s:/services": {
			{Kind: link.KindAWSVPCID, Path: annotationPath("service.beta.kubernetes.io/aws-load-balancer-security-groups"), Split: ",", Relationship: uses, When: loadBalancer},
			{Kind: link.KindAWSARN, Path: annotationPath("service.beta.kubernetes.io/aws-load-balancer-ssl-cert"), Split: ",", Relationship: uses, When: loadBalancer},
			{Kind: link.KindAWSELBDNS, Path: loadBalancerHostnames, Relationship: uses, When: loadBalancer},
			{Kind: link.KindDNSName, Path: "spec.externalName", Relationship: exposes, When: externalName},
		},
	}
}

// GroupKeys returns the keys that a discovered type declares for its API group, for a type that KeyTable has no row for: the controllers that make resources of AWS from objects of a cluster write the ARN of what they
// made into the status of the object, once it exists, and the object `manages` that resource. The group says which controller it is (see ackGroupSuffix and crossplaneGroupSuffix); a group that is neither declares
// nothing. No cluster serves every kind of these groups, so the catalog assembly applies the rule to each type that discovery finds. A type that declares a key is one the host follows for its keys, within the most
// types it follows for a connection.
func GroupKeys(group string) []link.KeyField {
	manages := string(resource.RelManages)
	switch {
	case strings.HasSuffix(group, ackGroupSuffix):
		return []link.KeyField{{Kind: link.KindAWSARN, Path: "status.ackResourceMetadata.arn", Relationship: manages}}
	case strings.HasSuffix(group, crossplaneGroupSuffix):
		return []link.KeyField{{Kind: link.KindAWSARN, Path: "status.atProvider.arn", Relationship: manages}}
	}
	return nil
}
