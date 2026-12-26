package manifests

import (
	"reflect"
	"slices"
	"strings"
)

// What an API server and the controllers of Kubernetes write into an object of a built-in kind. A place is named by the end of the
// names that lead to it. Whatever is not here counts as the change of somebody.

// anyValue stands for each one: the server chooses it.
const anyValue = "*"

// serverDefaults are the fields that are filled where nobody sets them, with the values that they get.
var serverDefaults = map[string]string{
	// Pods
	"dnsPolicy": "ClusterFirst", "restartPolicy": "Always", "schedulerName": "default-scheduler", "terminationGracePeriodSeconds": "30", "enableServiceLinks": "true",
	"preemptionPolicy": "PreemptLowerPriority", "priority": "0", "serviceAccountName": "default", "nodeName": anyValue,
	// Containers
	"terminationMessagePath": "/dev/termination-log", "terminationMessagePolicy": "File", "ports.protocol": "TCP", "ports.hostPort": "0", "fieldRef.apiVersion": "v1", "resourceFieldRef.divisor": "0",
	"livenessProbe.timeoutSeconds": "1", "livenessProbe.periodSeconds": "10", "livenessProbe.successThreshold": "1", "livenessProbe.failureThreshold": "3",
	"readinessProbe.timeoutSeconds": "1", "readinessProbe.periodSeconds": "10", "readinessProbe.successThreshold": "1", "readinessProbe.failureThreshold": "3",
	"startupProbe.timeoutSeconds": "1", "startupProbe.periodSeconds": "10", "startupProbe.successThreshold": "1", "startupProbe.failureThreshold": "3",
	"httpGet.scheme": "HTTP", "httpGet.path": "/",
	// Volumes
	"configMap.defaultMode": "420", "secret.defaultMode": "420", "projected.defaultMode": "420", "downwardAPI.defaultMode": "420", "serviceAccountToken.expirationSeconds": "3600",
	"volumeMode": "Filesystem", "volumeName": anyValue, "storageClassName": anyValue, "volumeClaimTemplates.apiVersion": "v1", "volumeClaimTemplates.kind": "PersistentVolumeClaim", "volumeClaimTemplates.status": anyValue,
	// Workloads
	"spec.replicas": "1", "revisionHistoryLimit": "10", "progressDeadlineSeconds": "600", "strategy.type": "RollingUpdate", "updateStrategy.type": "RollingUpdate", "strategy.rollingUpdate.maxSurge": "25%",
	"strategy.rollingUpdate.maxUnavailable": "25%", "updateStrategy.rollingUpdate.maxSurge": "0", "updateStrategy.rollingUpdate.maxUnavailable": "1", "updateStrategy.rollingUpdate.partition": "0",
	"podManagementPolicy": "OrderedReady", "persistentVolumeClaimRetentionPolicy.whenDeleted": "Retain", "persistentVolumeClaimRetentionPolicy.whenScaled": "Retain",
	"backoffLimit": "6", "completions": "1", "parallelism": "1", "completionMode": "NonIndexed", "suspend": "false", "manualSelector": "false", "podReplacementPolicy": "TerminatingOrFailed",
	"concurrencyPolicy": "Allow", "failedJobsHistoryLimit": "1", "successfulJobsHistoryLimit": "3",
	// Services and what leads to them
	"spec.type": "ClusterIP", "clusterIP": anyValue, "clusterIPs": anyValue, "ipFamilies": anyValue, "ipFamilyPolicy": "SingleStack", "sessionAffinity": "None", "internalTrafficPolicy": "Cluster", "externalTrafficPolicy": "Cluster",
	"allocateLoadBalancerNodePorts": "true", "nodePort": anyValue, "healthCheckNodePort": anyValue, "clientIP.timeoutSeconds": "10800",
	// Rights
	"roleRef.apiGroup": "rbac.authorization.k8s.io", "subjects.apiGroup": "rbac.authorization.k8s.io",
	// Webhooks, classes and definitions
	"matchPolicy": "Equivalent", "failurePolicy": "Fail", "webhooks.timeoutSeconds": "10", "reinvocationPolicy": "Never", "rules.scope": anyValue, "clientConfig.caBundle": anyValue, "service.port": "443",
	"reclaimPolicy": "Delete", "volumeBindingMode": "Immediate", "conversion.strategy": "None", "names.listKind": anyValue, "names.singular": anyValue,
	"minReplicas": "1", "unhealthyPodEvictionPolicy": "IfHealthyBudget", "claimRef": anyValue,
}

// writtenNames begin the labels and annotations that Kubernetes writes itself, and those by which a tool says that the object is its own.
// Such a tool is said beside the object.
var writtenNames = []string{
	"batch.kubernetes.io/", "controller-uid", "job-name", "deprecated.daemonset.template.generation", "pv.kubernetes.io/", "volume.kubernetes.io/", "volume.beta.kubernetes.io/", "kubernetes.io/metadata.name",
	"helm.toolkit.fluxcd.io/", "kustomize.toolkit.fluxcd.io/", argoTracking, argoInstance, "meta.helm.sh/",
}

// written says that a field which the files do not have is one that the server fills.
func (w moreWalk) written(words []string, value any, stated, is map[string]any) bool {
	name, parent := words[len(words)-1], ""
	if len(words) > 1 {
		parent = words[len(words)-2]
	}
	if parent == "labels" || parent == "annotations" {
		return slices.ContainsFunc(writtenNames, func(begins string) bool { return strings.HasPrefix(name, begins) })
	}
	if name == "namespace" && parent == "metadata" {
		return true // It is where the object was looked for.
	}
	if !w.builtin {
		return false
	}
	switch name {
	case "type":
		if len(words) == 1 { // Of a Secret.
			return plainText(value) == "Opaque"
		}
	case "finalizers":
		all, _ := value.([]any)
		return !slices.ContainsFunc(all, func(one any) bool {
			text := plainText(one)
			return text != "kubernetes" && !strings.HasPrefix(text, "kubernetes.io/") && !strings.HasPrefix(text, "service.kubernetes.io/")
		})
	case "serviceAccount": // The former name of the same field.
		return plainText(value) == plainText(is["serviceAccountName"])
	case "targetPort":
		return plainText(value) == plainText(is["port"])
	case "requests": // They come from the limits.
		return reflect.DeepEqual(value, is["limits"])
	case "imagePullPolicy":
		return plainText(value) == pullPolicyOf(plainText(is["image"]))
	case "policyTypes":
		all, _ := value.([]any)
		return len(all) == 1 && plainText(all[0]) == "Ingress" || len(all) == 2 && is["egress"] != nil
	case "tolerations":
		all, _ := value.([]any)
		return len(words) == 2 && !slices.ContainsFunc(all, func(one any) bool {
			toleration, _ := one.(map[string]any)
			key := plainText(toleration["key"])
			return key != "node.kubernetes.io/not-ready" && key != "node.kubernetes.io/unreachable"
		})
	case "secrets": // Of a ServiceAccount.
		return len(words) == 1
	}
	if parent == "requests" {
		limits, _ := stated["limits"].(map[string]any)
		if limits[name] != nil {
			return true
		}
	}
	for i := range words {
		if standard, ok := serverDefaults[strings.Join(words[i:], ".")]; ok {
			return standard == anyValue || plainText(value) == standard
		}
	}
	// A group is one of defaults when each field in it is.
	if group, ok := value.(map[string]any); ok && len(group) != 0 {
		for inner := range group {
			if !nothing(group[inner]) && !w.written(append(slices.Clone(words), inner), group[inner], nil, group) {
				return false
			}
		}
		return true
	}
	if all, ok := value.([]any); ok && len(all) != 0 { // What is mounted into every container.
		return !slices.ContainsFunc(all, func(one any) bool { return !ofToken("", one) })
	}
	return false
}

// pullPolicyOf is what a container gets that names no policy.
func pullPolicyOf(image string) string {
	if strings.Contains(image, "@") {
		return "IfNotPresent"
	}
	_, tag, _ := strings.Cut(image[strings.LastIndex(image, "/")+1:], ":")
	if tag == "" || tag == "latest" {
		return "Always"
	}
	return "IfNotPresent"
}

// ofToken says that an item of a list is the token of the service account, which every Pod gets.
func ofToken(name string, item any) bool {
	fields, _ := item.(map[string]any)
	if name == "" || !strings.HasPrefix(name, "kube-api-access-") {
		name = plainText(fields["name"])
	}
	return strings.HasPrefix(name, "kube-api-access-")
}
