package resourcers

import (
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// podSpecReferences are the relationships a Pod spec declares to the objects of its own namespace that it reads: the account it runs as, the claims, ConfigMaps and Secrets that its volumes and its variables name, and the Secrets it
// pulls images with. `spec` is where the Pod spec stands in the object that holds it: `spec` for a Pod, `spec.template.spec` for a Deployment, a StatefulSet, a DaemonSet or a Job, and `spec.jobTemplate.spec.template.spec` for a CronJob. A
// workload is declared to read what its template says, beside its Pods, so that one with no Pod running still reads it, and so that the history answers "what uses this" for an object that is read only by a workload that is scaled to zero.
//
// The label of each says HOW it reads the object, from the point of view of the one that reads (`mounts`, `reads variables from`, `pulls images with`, `runs as`): the history returns it with the edge, and the Used by card of the page of the object
// reads it back as the way each user uses it. A volume of a projected source is not here: every Pod has the one the platform adds for its token, and that is not a use a person made.
func podSpecReferences(spec string) []resource.RelationshipDescriptor {
	uses := func(target, label, path string) resource.RelationshipDescriptor {
		return resource.RelationshipDescriptor{
			Type: resource.RelUses, TargetType: target, Label: label,
			ScopeExtractors: []resource.ScopeExtractor{{Dimension: "namespace", FieldPath: "metadata.namespace"}},
			Extractor:       &resource.RelationshipExtractor{Method: resource.MethodFieldPath, FieldPath: spec + "." + path},
		}
	}
	// The classes a Pod names live in no namespace: the edge leaves the scope of the object that names it.
	cluster := func(target, label, path string) resource.RelationshipDescriptor {
		return resource.RelationshipDescriptor{
			Type: resource.RelUses, TargetType: target, Label: label, TargetScope: []resource.ScopeEntry{},
			Extractor: &resource.RelationshipExtractor{Method: resource.MethodFieldPath, FieldPath: spec + "." + path},
		}
	}
	const (
		serviceAccounts = "k8s:/serviceaccounts"
		claims          = "k8s:/persistentvolumeclaims"
		configMaps      = "k8s:/configmaps"
		secrets         = "k8s:/secrets"
	)
	references := []resource.RelationshipDescriptor{
		uses(serviceAccounts, "runs as", "serviceAccountName"),
		uses(claims, "mounts", "volumes.#.persistentVolumeClaim.claimName"),
		uses(configMaps, "mounts", "volumes.#.configMap.name"),
		uses(secrets, "mounts", "volumes.#.secret.secretName"),
		uses(secrets, "mounts with", "volumes.#.csi.nodePublishSecretRef.name"),
		uses(secrets, "pulls images with", "imagePullSecrets.#.name"),
		cluster("k8s:scheduling.k8s.io/priorityclasses", "takes its priority from", "priorityClassName"),
		cluster("k8s:node.k8s.io/runtimeclasses", "runs with", "runtimeClassName"),
	}
	// Nested projections produce one array per container; flatten one level so the graph indexer receives native IDs rather than arrays.
	for _, containers := range []string{"containers", "initContainers"} {
		references = append(references,
			uses(configMaps, "reads variables from", containers+".#.envFrom.#.configMapRef.name|@flatten"),
			uses(secrets, "reads variables from", containers+".#.envFrom.#.secretRef.name|@flatten"),
			uses(configMaps, "reads variables from", containers+".#.env.#.valueFrom.configMapKeyRef.name|@flatten"),
			uses(secrets, "reads variables from", containers+".#.env.#.valueFrom.secretKeyRef.name|@flatten"),
		)
	}
	return references
}
