package resourcers

import (
	"strings"

	"github.com/omniviewdev/plugin-sdk/pkg/link"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// loadBalancerHostnames is the path of the host names that the cloud gave the load balancer of an Ingress or of a Service of type LoadBalancer, which the status of the object lists, one for each address.
const loadBalancerHostnames = "status.loadBalancer.ingress.#.hostname"

// annotationPath is the path of an annotation in the body of an object. The dots of its name are part of the name and not steps of the path, so each is escaped.
func annotationPath(name string) string {
	return "metadata.annotations." + strings.ReplaceAll(name, ".", `\.`)
}

// KeyTable returns the keys the Kubernetes resource types declare, which the host reads from the body of each object with the SDK's one reader of keys (package link) and joins to the resources of other plugins
// that carry the same value: two resources that no relationship relates are one thing when both carry a value that identifies it, and the plugin never names the other plugin. Types are named as RelationshipTable
// names them, by the native API group and plural resource, independent of served version, and every path stays inside what the host reads in place (a literal member, an escaped name, `#` for each element of a list).
//
// What an Ingress and a Service of type LoadBalancer carry of the load balancer that the cloud made for them is a reference under `uses`, held by the object that refers to it: the security groups and the
// certificates that their annotations list (a comma list in one text, so the field names its separator) and the load balancer that their status names. The Ingresses of one IngressGroup share one load balancer,
// so each of them lists its host name. The annotation of security groups allows a name where it allows an identifier, and a name is no value of the kind: the host counts it as unresolved and makes no key of it.
//
// No other type declares a key. The host reads the keys of every member of a type it follows, and a cluster holds far more Pods than load balancers: a type declares keys when a link needs them.
func KeyTable() map[string][]link.KeyField {
	uses := string(resource.RelUses)
	return map[string][]link.KeyField{
		// ── k8s:networking.k8s.io/ingresses ────────────────────────────────
		"k8s:networking.k8s.io/ingresses": {
			{Kind: link.KindAWSVPCID, Path: annotationPath("alb.ingress.kubernetes.io/security-groups"), Split: ",", Relationship: uses},
			{Kind: link.KindAWSARN, Path: annotationPath("alb.ingress.kubernetes.io/certificate-arn"), Split: ",", Relationship: uses},
			{Kind: link.KindAWSELBDNS, Path: loadBalancerHostnames, Relationship: uses},
		},

		// ── k8s:/services ──────────────────────────────────────
		"k8s:/services": {
			{Kind: link.KindAWSVPCID, Path: annotationPath("service.beta.kubernetes.io/aws-load-balancer-security-groups"), Split: ",", Relationship: uses},
			{Kind: link.KindAWSARN, Path: annotationPath("service.beta.kubernetes.io/aws-load-balancer-ssl-cert"), Split: ",", Relationship: uses},
			{Kind: link.KindAWSELBDNS, Path: loadBalancerHostnames, Relationship: uses},
		},
	}
}
