package resourcers

import (
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// RelationshipTable returns the relationships the Kubernetes resource types declare, which the host's one extractor reads from
// the body of each object: every row names where in the body of the type that declares it the targets are (a field path, or a
// selector), and every core relationship is held by the end the SDK's vocabulary says (resource.RelationshipType.HolderDirection):
// the owned resource holds `owns`, and the origin holds the rest. Keys and target types use the native API group and plural
// resource, independent of served version.
//
// A relationship that no path in the body says (a claim named from a template, an account named among a binding's subjects) is
// a derived link of the facts of its kind instead (package facts), because the host records a link only for a type that holds
// a row of this table.
func RelationshipTable() map[string][]resource.RelationshipDescriptor {
	return map[string][]resource.RelationshipDescriptor{
		// ── k8s:/pods ──────────────────────────────────────────
		"k8s:/pods": append([]resource.RelationshipDescriptor{
			// Ownership — child declares parent via EdgeIncoming
			{
				Type: resource.RelOwns, TargetType: "k8s:apps/replicasets",
				ScopeExtractors: []resource.ScopeExtractor{{Dimension: "namespace", FieldPath: "metadata.namespace"}},
				Label:           "owned by", Direction: resource.EdgeIncoming,
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodFieldPath, FieldPath: `metadata.ownerReferences.#(kind=="ReplicaSet").name`,
				},
			},
			{
				Type: resource.RelOwns, TargetType: "k8s:apps/daemonsets",
				ScopeExtractors: []resource.ScopeExtractor{{Dimension: "namespace", FieldPath: "metadata.namespace"}},
				Label:           "owned by", Direction: resource.EdgeIncoming,
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodFieldPath, FieldPath: `metadata.ownerReferences.#(kind=="DaemonSet").name`,
				},
			},
			{
				Type: resource.RelOwns, TargetType: "k8s:apps/statefulsets",
				ScopeExtractors: []resource.ScopeExtractor{{Dimension: "namespace", FieldPath: "metadata.namespace"}},
				Label:           "owned by", Direction: resource.EdgeIncoming,
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodFieldPath, FieldPath: `metadata.ownerReferences.#(kind=="StatefulSet").name`,
				},
			},
			{
				Type: resource.RelOwns, TargetType: "k8s:batch/jobs",
				ScopeExtractors: []resource.ScopeExtractor{{Dimension: "namespace", FieldPath: "metadata.namespace"}},
				Label:           "owned by", Direction: resource.EdgeIncoming,
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodFieldPath, FieldPath: `metadata.ownerReferences.#(kind=="Job").name`,
				},
			},
			{
				Type: resource.RelOwns, TargetType: "k8s:/replicationcontrollers",
				ScopeExtractors: []resource.ScopeExtractor{{Dimension: "namespace", FieldPath: "metadata.namespace"}},
				Label:           "owned by", Direction: resource.EdgeIncoming,
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodFieldPath, FieldPath: `metadata.ownerReferences.#(kind=="ReplicationController").name`,
				},
			},
			// Direct references
			{
				Type: resource.RelRunsOn, TargetType: "k8s:/nodes",
				Label: "runs on", TargetScope: []resource.ScopeEntry{},
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodFieldPath, FieldPath: "spec.nodeName",
				},
			},
			// What the Pod's spec reads from its namespace: the account it runs as, the claims, ConfigMaps and Secrets its volumes and variables name, and what it pulls images with.
		}, podSpecReferences("spec")...),

		// ── k8s:apps/replicasets ───────────────────────────────────
		"k8s:apps/replicasets": {
			{
				Type: resource.RelOwns, TargetType: "k8s:apps/deployments",
				ScopeExtractors: []resource.ScopeExtractor{{Dimension: "namespace", FieldPath: "metadata.namespace"}},
				Label:           "owned by", Direction: resource.EdgeIncoming,
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodFieldPath, FieldPath: `metadata.ownerReferences.#(kind=="Deployment").name`,
				},
			},
		},

		// ── k8s:batch/jobs ─────────────────────────────────────────
		"k8s:batch/jobs": append([]resource.RelationshipDescriptor{
			{
				Type: resource.RelOwns, TargetType: "k8s:batch/cronjobs",
				ScopeExtractors: []resource.ScopeExtractor{{Dimension: "namespace", FieldPath: "metadata.namespace"}},
				Label:           "owned by", Direction: resource.EdgeIncoming,
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodFieldPath, FieldPath: `metadata.ownerReferences.#(kind=="CronJob").name`,
				},
			},
		}, podSpecReferences("spec.template.spec")...),

		// ── k8s:batch/cronjobs ─────────────────────────────────────
		// What a CronJob's Jobs will read, as its template says, so that a CronJob between two runs still uses what it will read.
		"k8s:batch/cronjobs": podSpecReferences("spec.jobTemplate.spec.template.spec"),

		// ── workloads ──────────────────────────────────────────────
		// What the Pod template reads. What a workload makes is held by what it makes: a Pod, a ReplicaSet and a Job each declare their owner above.
		"k8s:apps/deployments":        podSpecReferences("spec.template.spec"),
		"k8s:apps/daemonsets":         podSpecReferences("spec.template.spec"),
		"k8s:apps/statefulsets":       podSpecReferences("spec.template.spec"),
		"k8s:/replicationcontrollers": podSpecReferences("spec.template.spec"),

		// ── storage, flow control and admission ────────────────
		// What each names by one member of its body. All the targets are cluster-scoped.
		"k8s:storage.k8s.io/volumeattachments": {
			usesCluster("k8s:/persistentvolumes", "attaches", "spec.source.persistentVolumeName"),
			usesCluster("k8s:/nodes", "attaches to", "spec.nodeName"),
		},
		"k8s:storage.k8s.io/csinodes":             {usesCluster("k8s:storage.k8s.io/csidrivers", "uses", "spec.drivers.#.name")},
		"k8s:storage.k8s.io/csistoragecapacities": {usesCluster("k8s:storage.k8s.io/storageclasses", "uses", "storageClassName")},
		"k8s:flowcontrol.apiserver.k8s.io/flowschemas": {
			usesCluster("k8s:flowcontrol.apiserver.k8s.io/prioritylevelconfigurations", "uses", "spec.priorityLevelConfiguration.name"),
		},
		"k8s:admissionregistration.k8s.io/validatingadmissionpolicybindings": {
			usesCluster("k8s:admissionregistration.k8s.io/validatingadmissionpolicies", "binds", "spec.policyName"),
		},

		// ── k8s:/serviceaccounts ───────────────────────────────
		// The Secrets an account names: the ones its Pods pull images with, and the ones it lists as its tokens. Without them the page of a Secret could not say which accounts name it.
		"k8s:/serviceaccounts": {
			{
				Type: resource.RelUses, TargetType: "k8s:/secrets",
				ScopeExtractors: []resource.ScopeExtractor{{Dimension: "namespace", FieldPath: "metadata.namespace"}},
				Label:           "pulls images with",
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodFieldPath, FieldPath: "imagePullSecrets.#.name",
				},
			},
			{
				Type: resource.RelUses, TargetType: "k8s:/secrets",
				ScopeExtractors: []resource.ScopeExtractor{{Dimension: "namespace", FieldPath: "metadata.namespace"}},
				Label:           "lists as its token",
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodFieldPath, FieldPath: "secrets.#.name",
				},
			},
		},

		// ── k8s:networking.k8s.io/ingresses ────────────────────────────────
		"k8s:networking.k8s.io/ingresses": {
			// The Services its rules and its default backend send traffic to, so that the page of a Service says which Ingresses route to it. A backend that is a resource and not a Service names none.
			{
				Type: resource.RelUses, TargetType: "k8s:/services",
				ScopeExtractors: []resource.ScopeExtractor{{Dimension: "namespace", FieldPath: "metadata.namespace"}},
				Label:           "routes to",
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodFieldPath, FieldPath: "spec.rules.#.http.paths.#.backend.service.name|@flatten",
				},
			},
			{
				Type: resource.RelUses, TargetType: "k8s:/services",
				ScopeExtractors: []resource.ScopeExtractor{{Dimension: "namespace", FieldPath: "metadata.namespace"}},
				Label:           "routes to",
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodFieldPath, FieldPath: "spec.defaultBackend.service.name",
				},
			},
			{
				Type: resource.RelUses, TargetType: "k8s:/secrets",
				ScopeExtractors: []resource.ScopeExtractor{{Dimension: "namespace", FieldPath: "metadata.namespace"}},
				Label:           "uses",
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodFieldPath, FieldPath: "spec.tls.#.secretName",
				},
			},
			{
				Type: resource.RelUses, TargetType: "k8s:networking.k8s.io/ingressclasses",
				Label: "uses", TargetScope: []resource.ScopeEntry{},
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodFieldPath, FieldPath: "spec.ingressClassName",
				},
			},
		},

		// ── k8s:gateway.networking.k8s.io/gateways ──────────────────────────
		// The class that serves a Gateway. The Secrets its listeners name, each in a namespace of its own, are derived links of its facts (package facts), which the
		// host records only for a type that holds a declaration: this one.
		"k8s:gateway.networking.k8s.io/gateways": {
			usesCluster("k8s:gateway.networking.k8s.io/gatewayclasses", "uses", "spec.gatewayClassName"),
		},

		// ── k8s:/persistentvolumeclaims ────────────────────────
		"k8s:/persistentvolumeclaims": {
			{
				Type: resource.RelUses, TargetType: "k8s:/persistentvolumes",
				Label: "uses", TargetScope: []resource.ScopeEntry{},
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodFieldPath, FieldPath: "spec.volumeName",
				},
			},
			{
				Type: resource.RelUses, TargetType: "k8s:storage.k8s.io/storageclasses",
				Label: "uses", TargetScope: []resource.ScopeEntry{},
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodFieldPath, FieldPath: "spec.storageClassName",
				},
			},
		},

		// ── k8s:/persistentvolumes ─────────────────────────────
		"k8s:/persistentvolumes": {
			{
				Type: resource.RelUses, TargetType: "k8s:storage.k8s.io/storageclasses",
				Label: "uses", TargetScope: []resource.ScopeEntry{},
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodFieldPath, FieldPath: "spec.storageClassName",
				},
			},
		},

		// ── k8s:autoscaling/horizontalpodautoscalers ───────────────
		// The workload it scales, which spec.scaleTargetRef names by kind: of the kinds the catalog binds, a Deployment or a StatefulSet.
		"k8s:autoscaling/horizontalpodautoscalers": {
			{
				Type: resource.RelManages, TargetType: "k8s:apps/deployments",
				ScopeExtractors: []resource.ScopeExtractor{{Dimension: "namespace", FieldPath: "metadata.namespace"}},
				Label:           "manages",
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodFieldPath, FieldPath: whenKind("spec.scaleTargetRef", "Deployment"),
				},
			},
			{
				Type: resource.RelManages, TargetType: "k8s:apps/statefulsets",
				ScopeExtractors: []resource.ScopeExtractor{{Dimension: "namespace", FieldPath: "metadata.namespace"}},
				Label:           "manages",
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodFieldPath, FieldPath: whenKind("spec.scaleTargetRef", "StatefulSet"),
				},
			},
		},

		// ── k8s:/services ──────────────────────────────────────
		"k8s:/services": {
			{
				Type: resource.RelSelects, TargetType: "k8s:/pods",
				ScopeExtractors: []resource.ScopeExtractor{{Dimension: "namespace", FieldPath: "metadata.namespace"}},
				Label:           "selects",
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodLabelSelector, FieldPath: "spec.selector",
				},
			},
		},

		// ── k8s:elbv2.k8s.aws/targetgroupbindings ──────────────────────────
		// The Service whose Pods a binding registers in its target group: the controller of the load balancer reads `spec.serviceRef.name` in the namespace of the binding, so the Service is one of its own namespace.
		"k8s:elbv2.k8s.aws/targetgroupbindings": {
			{
				Type: resource.RelUses, TargetType: "k8s:/services",
				ScopeExtractors: []resource.ScopeExtractor{{Dimension: "namespace", FieldPath: "metadata.namespace"}},
				Label:           "registers the Pods of",
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodFieldPath, FieldPath: "spec.serviceRef.name",
				},
			},
		},

		// ── k8s:discovery.k8s.io/endpointslices ────────────────────────────
		// The Service a slice is of, which the label `kubernetes.io/service-name` names, and the Pods its endpoints point at: which Pods back a Service,
		// without a selector. An endpoint whose target is not a Pod names none.
		"k8s:discovery.k8s.io/endpointslices": {
			{
				Type: resource.RelMemberOf, TargetType: "k8s:/services",
				ScopeExtractors: []resource.ScopeExtractor{{Dimension: "namespace", FieldPath: "metadata.namespace"}},
				Label:           "member of",
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodFieldPath, FieldPath: `metadata.labels.kubernetes\.io/service-name`,
				},
			},
			{
				Type: resource.RelExposes, TargetType: "k8s:/pods",
				ScopeExtractors: []resource.ScopeExtractor{{Dimension: "namespace", FieldPath: "metadata.namespace"}},
				Label:           "exposes",
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodFieldPath, FieldPath: `endpoints.#(targetRef.kind=="Pod")#.targetRef.name`,
				},
			},
		},

		// ── k8s:networking.k8s.io/networkpolicies ──────────────────────────
		// labelSelectorObject reads the whole LabelSelector, so matchExpressions
		// apply and an empty podSelector selects every Pod in the namespace.
		"k8s:networking.k8s.io/networkpolicies": {
			{
				Type: resource.RelSelects, TargetType: "k8s:/pods",
				ScopeExtractors: []resource.ScopeExtractor{{Dimension: "namespace", FieldPath: "metadata.namespace"}},
				Label:           "selects",
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodLabelSelectorObject, FieldPath: "spec.podSelector",
				},
			},
		},

		// ── k8s:vpcresources.k8s.aws/securitygrouppolicies ─────────────────────────
		// The Pods whose security groups a policy sets, which `spec.podSelector` selects by their labels in the namespace of the policy. A policy that selects by the labels of the account (`spec.serviceAccountSelector`) is not read.
		"k8s:vpcresources.k8s.aws/securitygrouppolicies": {
			{
				Type: resource.RelSelects, TargetType: "k8s:/pods",
				ScopeExtractors: []resource.ScopeExtractor{{Dimension: "namespace", FieldPath: "metadata.namespace"}},
				Label:           "selects",
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodLabelSelectorObject, FieldPath: "spec.podSelector",
				},
			},
		},

		// ── k8s:policy/poddisruptionbudgets ────────────────────────
		"k8s:policy/poddisruptionbudgets": {
			{
				Type: resource.RelSelects, TargetType: "k8s:/pods",
				ScopeExtractors: []resource.ScopeExtractor{{Dimension: "namespace", FieldPath: "metadata.namespace"}},
				Label:           "selects",
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodLabelSelectorObject, FieldPath: "spec.selector",
				},
			},
		},

		// ── k8s:rbac.authorization.k8s.io/clusterrolebindings ───────────────────────────
		// A ClusterRoleBinding names a ClusterRole and nothing else: the API server refuses any other kind.
		"k8s:rbac.authorization.k8s.io/clusterrolebindings": {
			{
				Type: resource.RelUses, TargetType: "k8s:rbac.authorization.k8s.io/clusterroles",
				Label: "uses", TargetScope: []resource.ScopeEntry{},
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodFieldPath, FieldPath: "roleRef.name",
				},
			},
		},

		// ── k8s:rbac.authorization.k8s.io/rolebindings ──────────────────────────────────
		// A RoleBinding names a Role of its own namespace or a ClusterRole, which roleRef.kind says.
		"k8s:rbac.authorization.k8s.io/rolebindings": {
			{
				Type: resource.RelUses, TargetType: "k8s:rbac.authorization.k8s.io/roles",
				ScopeExtractors: []resource.ScopeExtractor{{Dimension: "namespace", FieldPath: "metadata.namespace"}},
				Label:           "uses",
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodFieldPath, FieldPath: whenKind("roleRef", "Role"),
				},
			},
			{
				Type: resource.RelUses, TargetType: "k8s:rbac.authorization.k8s.io/clusterroles",
				Label: "uses", TargetScope: []resource.ScopeEntry{},
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodFieldPath, FieldPath: whenKind("roleRef", "ClusterRole"),
				},
			},
		},

		// ── karpenter ──────────────────────────────────────────
		// Karpenter's owner references have no `controller: true`, so the general owner link does not follow them: what owns a Node and
		// a NodeClaim is read by its kind. All four types are cluster-scoped.
		"k8s:/nodes": {
			{
				Type: resource.RelOwns, TargetType: "k8s:karpenter.sh/nodeclaims",
				Label: "owned by", Direction: resource.EdgeIncoming, TargetScope: []resource.ScopeEntry{},
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodFieldPath, FieldPath: `metadata.ownerReferences.#(kind=="NodeClaim").name`,
				},
			},
			// The pool of a Node is two owners away and a link has one hop, so it is read from the label Karpenter writes. No node class by label: its key changes with the cloud.
			{
				Type: resource.RelMemberOf, TargetType: "k8s:karpenter.sh/nodepools",
				Label: "member of", TargetScope: []resource.ScopeEntry{},
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodFieldPath, FieldPath: `metadata.labels.karpenter\.sh/nodepool`,
				},
			},
		},
		"k8s:karpenter.sh/nodeclaims": {
			{
				Type: resource.RelOwns, TargetType: "k8s:karpenter.sh/nodepools",
				Label: "owned by", Direction: resource.EdgeIncoming, TargetScope: []resource.ScopeEntry{},
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodFieldPath, FieldPath: `metadata.ownerReferences.#(kind=="NodePool").name`,
				},
			},
			{
				Type: resource.RelUses, TargetType: "k8s:karpenter.k8s.aws/ec2nodeclasses",
				Label: "uses", TargetScope: []resource.ScopeEntry{},
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodFieldPath, FieldPath: whenKind("spec.nodeClassRef", "EC2NodeClass"),
				},
			},
		},
		"k8s:karpenter.sh/nodepools": {
			{
				Type: resource.RelUses, TargetType: "k8s:karpenter.k8s.aws/ec2nodeclasses",
				Label: "uses", TargetScope: []resource.ScopeEntry{},
				Extractor: &resource.RelationshipExtractor{
					Method: resource.MethodFieldPath, FieldPath: whenKind("spec.template.spec.nodeClassRef", "EC2NodeClass"),
				},
			},
		},
	}
}

// usesCluster is a use of an object that lives in no namespace, named at `path`.
func usesCluster(target, label, path string) resource.RelationshipDescriptor {
	return resource.RelationshipDescriptor{
		Type: resource.RelUses, TargetType: target, Label: label, TargetScope: []resource.ScopeEntry{},
		Extractor: &resource.RelationshipExtractor{Method: resource.MethodFieldPath, FieldPath: path},
	}
}

// whenKind is the path of the name an object reference makes when it is of the kind given, and of nothing when it is of another: the
// reference is `reference` in the body (a roleRef, a scaleTargetRef). A path tests the fields of the members of an array, so the
// object is made the one member of an array, and its kind is tested there.
func whenKind(reference, kind string) string {
	return `[` + reference + `]|#(kind=="` + kind + `").name`
}
