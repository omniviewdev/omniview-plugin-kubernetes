package manifests

import (
	"maps"
	"reflect"
	"regexp"
	"slices"
	"strings"

	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/scheme"
)

// What an API server and the controllers of Kubernetes write into an object of a built-in kind. A place is known by its kind and by all the
// names that lead to it, never by the last one: a person can choose that. Whatever is not here counts as the change of somebody.

// Defaults says that the schema of a kind fills a place with this value. [] is an item of a list.
type Defaults func(path []string, value any) bool

// around is what a place is judged by.
type around struct {
	object Object
	// files and live are the whole objects, beside is the group of the live one that has the place, and above the one that has that.
	files, live, beside, above map[string]any
}

// filling is a place that the server fills where nobody sets it.
type filling func(value any, at around) bool

func one(texts ...string) filling {
	return func(value any, _ around) bool { return slices.Contains(texts, plainText(value)) }
}

// anything is for what the server picks. It leaves that as it is when an apply gives the field up.
func anything(any, around) bool { return true }

// only says that a list has nothing but some of these texts.
func only(texts ...string) filling {
	return filling(func(value any, _ around) bool {
		all, ok := value.([]any)
		return ok && !slices.ContainsFunc(all, func(one any) bool { return !slices.Contains(texts, plainText(one)) })
	})
}

// likeBeside is a field that repeats another one of its group.
func likeBeside(name string) filling {
	return filling(func(value any, at around) bool {
		return at.beside[name] != nil && reflect.DeepEqual(value, at.beside[name])
	})
}

// justPolicies says that a list has just these policies of an autoscaler, each once.
func justPolicies(want ...string) filling {
	return func(value any, _ around) bool {
		all, _ := value.([]any)
		has := make([]string, len(all))
		for i := range all {
			policy, _ := all[i].(map[string]any)
			has[i] = plainText(policy["type"]) + " " + plainText(policy["value"]) + " " + plainText(policy["periodSeconds"])
		}
		slices.Sort(has)
		return slices.Equal(has, want)
	}
}

var uidShape = regexp.MustCompile(`^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`)

var (
	theUID  = filling(func(value any, _ around) bool { return uidShape.MatchString(plainText(value)) })
	theName = filling(func(value any, at around) bool { return plainText(value) == at.object.Name })
)

type places map[string]filling

// under puts places below others.
func (p places) under(prefix string, more places) places {
	for path, how := range more {
		p[prefix+"."+path] = how
	}
	return p
}

func with(all ...places) places {
	out := places{}
	for _, some := range all {
		maps.Copy(out, some)
	}
	return out
}

var (
	probeFills = places{"timeoutSeconds": one("1"), "periodSeconds": one("10"), "successThreshold": one("1"), "failureThreshold": one("3"), "httpGet.scheme": one("HTTP"), "httpGet.path": one("/")}
	hookFills  = places{"httpGet.scheme": one("HTTP"), "httpGet.path": one("/")}
	fieldFills = places{"fieldRef.apiVersion": one("v1"), "resourceFieldRef.divisor": one("0")}

	containerFills = places{
		"terminationMessagePath": one("/dev/termination-log"), "terminationMessagePolicy": one("File"), "ports.protocol": one("TCP"),
		"ports.hostPort": filling(func(value any, at around) bool {
			// In the network of the node each port is one of the node.
			return plainText(value) == "0" || reflect.DeepEqual(value, at.beside["containerPort"]) && slices.ContainsFunc([][]string{
				{"spec"}, {"template", "spec"}, {"spec", "template", "spec"}, {"spec", "jobTemplate", "spec", "template", "spec"},
			}, func(pod []string) bool { return valueAt(at.files, append(pod, "hostNetwork")...) == true })
		}),
		"imagePullPolicy": filling(func(value any, at around) bool {
			return plainText(value) == pullPolicyOf(plainText(at.beside["image"]))
		}),
		"resources.requests": filling(func(value any, at around) bool {
			asked, _ := value.(map[string]any)
			limits, _ := at.beside["limits"].(map[string]any)
			for name, amount := range asked {
				if limits[name] == nil || !reflect.DeepEqual(amount, limits[name]) {
					return false
				}
			}
			return true
		}),
	}.under("livenessProbe", probeFills).under("readinessProbe", probeFills).under("startupProbe", probeFills).under("lifecycle.postStart", hookFills).under("lifecycle.preStop", hookFills).under("env.valueFrom", fieldFills)

	// sourceFills are those of a volume, in a Pod and as a PersistentVolume.
	sourceFills = places{
		"iscsi.iscsiInterface": one("default"), "rbd.keyring": one("/etc/ceph/keyring"), "rbd.pool": one("rbd"), "rbd.user": one("admin"),
		"azureDisk.cachingMode": one("ReadWrite"), "azureDisk.fsType": one("ext4"), "azureDisk.kind": one("Shared"), "azureDisk.readOnly": one("false"), "scaleIO.fsType": one("xfs"), "scaleIO.storageMode": one("ThinProvisioned"),
	}

	// podFills are of the Pod in any object, and barePodFills what only a Pod itself has.
	podFills = places{
		"dnsPolicy": one("ClusterFirst"), "restartPolicy": one("Always"), "schedulerName": one("default-scheduler"), "terminationGracePeriodSeconds": one("30"), "serviceAccount": likeBeside("serviceAccountName"),
		"volumes.configMap.defaultMode": one("420"), "volumes.secret.defaultMode": one("420"), "volumes.projected.defaultMode": one("420"), "volumes.downwardAPI.defaultMode": one("420"),
		"volumes.projected.sources.serviceAccountToken.expirationSeconds": one("3600"), "volumes.ephemeral.volumeClaimTemplate.spec.volumeMode": one("Filesystem"),
	}.under("volumes", sourceFills).under("volumes.downwardAPI.items", fieldFills).under("volumes.projected.sources.downwardAPI.items", fieldFills).
		under("containers", containerFills).under("initContainers", containerFills).under("ephemeralContainers", containerFills)

	barePodFills = with(podFills, places{
		"enableServiceLinks": one("true"), "preemptionPolicy": one("PreemptLowerPriority"), "priority": filling(func(value any, at around) bool {
			return plainText(value) == "0" || valueAt(at.files, "spec", "priorityClassName") != nil // The class says it.
		}), "serviceAccountName": one("default"), "nodeName": anything,
		"tolerations": filling(func(value any, _ around) bool {
			all, _ := value.([]any)
			return !slices.ContainsFunc(all, func(one any) bool {
				toleration, _ := one.(map[string]any)
				key := plainText(toleration["key"])
				return key != "node.kubernetes.io/not-ready" && key != "node.kubernetes.io/unreachable" || plainText(toleration["effect"]) != "NoExecute"
			})
		}),
	})

	jobFills = places{
		"backoffLimit": filling(func(value any, at around) bool {
			return plainText(value) == "6" || plainText(value) == "2147483647" && at.beside["backoffLimitPerIndex"] != nil
		}),
		"completions": filling(func(value any, at around) bool {
			return plainText(value) == "1" && plainText(at.beside["parallelism"]) == "1"
		}), "parallelism": one("1"), "completionMode": one("NonIndexed"), "suspend": one("false"), "manualSelector": one("false"),
		"podReplacementPolicy": filling(func(value any, at around) bool {
			if at.beside["podFailurePolicy"] != nil || plainText(at.beside["completionMode"]) == "Indexed" {
				return slices.Contains([]string{"Failed", "TerminatingOrFailed"}, plainText(value))
			}
			return plainText(value) == "TerminatingOrFailed"
		}),
		"podFailurePolicy.rules.onPodConditions.status": one("True"),
	}.under("template.spec", podFills)

	jobLabelFills = places{"batch.kubernetes.io/controller-uid": theUID, "controller-uid": theUID, "batch.kubernetes.io/job-name": theName, "job-name": theName}

	claimFills = places{"volumeMode": one("Filesystem"), "volumeName": anything, "storageClassName": anything}

	webhookFills = places{
		"webhooks.matchPolicy": one("Equivalent"), "webhooks.failurePolicy": one("Fail"), "webhooks.timeoutSeconds": one("10"), "webhooks.reinvocationPolicy": one("Never"),
		"webhooks.rules.scope": one("*"), "webhooks.clientConfig.service.port": one("443"),
	}

	matchFills = places{"matchPolicy": one("Equivalent"), "resourceRules.scope": one("*"), "excludeResourceRules.scope": one("*")}

	deviceFills = places{"exactly.allocationMode": one("ExactCount"), "exactly.count": one("1"), "firstAvailable.allocationMode": one("ExactCount"), "firstAvailable.count": one("1")}

	bindingFills = places{"roleRef.apiGroup": one("rbac.authorization.k8s.io"), "subjects.apiGroup": filling(func(value any, at around) bool {
		return plainText(value) == "rbac.authorization.k8s.io" && plainText(at.beside["kind"]) != "ServiceAccount"
	})}

	// fromTemplate are the labels of the Pods, which an object without its own gets.
	fromTemplate = filling(func(value any, at around) bool {
		labels, _ := valueAt(at.live, "spec", "template", "metadata", "labels").(map[string]any)
		own, _ := value.(map[string]any)
		for name := range own {
			if labels[name] == nil || labels[name] != own[name] {
				return false
			}
		}
		return true
	})

	ofAccount = filling(func(_ any, at around) bool {
		return plainText(at.live["type"]) == "kubernetes.io/service-account-token"
	})
)

// serverFills are the places of each kind, by its group and its name.
var serverFills = map[string]places{
	"/Pod":                   with(places{"metadata.finalizers": only("batch.kubernetes.io/job-tracking")}).under("spec", barePodFills),
	"/PodTemplate":           with().under("template.spec", podFills),
	"/ReplicationController": places{"spec.replicas": one("1"), "spec.selector": fromTemplate, "metadata.labels": fromTemplate}.under("spec.template.spec", podFills),
	"apps/Deployment": places{
		"spec.replicas": one("1"), "spec.revisionHistoryLimit": one("10"), "spec.progressDeadlineSeconds": one("600"), "spec.strategy.type": one("RollingUpdate"),
		"spec.strategy.rollingUpdate.maxSurge": one("25%"), "spec.strategy.rollingUpdate.maxUnavailable": one("25%"),
	}.under("spec.template.spec", podFills),
	"apps/ReplicaSet": places{"spec.replicas": one("1")}.under("spec.template.spec", podFills),
	"apps/DaemonSet": places{
		"spec.revisionHistoryLimit": one("10"), "spec.updateStrategy.type": one("RollingUpdate"), "spec.updateStrategy.rollingUpdate.maxSurge": one("0"), "spec.updateStrategy.rollingUpdate.maxUnavailable": one("1"),
		"metadata.annotations.deprecated.daemonset.template.generation": anything,
	}.under("spec.template.spec", podFills),
	"apps/StatefulSet": places{
		"spec.replicas": one("1"), "spec.revisionHistoryLimit": one("10"), "spec.updateStrategy.type": one("RollingUpdate"), "spec.updateStrategy.rollingUpdate.partition": one("0"), "spec.podManagementPolicy": one("OrderedReady"),
		"spec.persistentVolumeClaimRetentionPolicy.whenDeleted": one("Retain"), "spec.persistentVolumeClaimRetentionPolicy.whenScaled": one("Retain"),
		"spec.volumeClaimTemplates.apiVersion": one("v1"), "spec.volumeClaimTemplates.kind": one("PersistentVolumeClaim"), "spec.volumeClaimTemplates.status": anything, "spec.volumeClaimTemplates.spec.volumeMode": one("Filesystem"),
	}.under("spec.template.spec", podFills),
	"batch/Job": places{
		"metadata.labels": fromTemplate,
		"spec.selector": filling(func(value any, _ around) bool {
			selector, _ := value.(map[string]any)
			labels, _ := selector["matchLabels"].(map[string]any)
			for name, label := range labels {
				if !strings.HasSuffix(name, "controller-uid") || !uidShape.MatchString(plainText(label)) {
					return false
				}
			}
			return len(selector) == 1 && len(labels) != 0
		}),
	}.under("spec", jobFills).under("metadata.labels", jobLabelFills).under("spec.template.metadata.labels", jobLabelFills),
	"batch/CronJob": places{
		"spec.concurrencyPolicy": one("Allow"), "spec.suspend": one("false"), "spec.failedJobsHistoryLimit": one("1"), "spec.successfulJobsHistoryLimit": one("3"),
	}.under("spec.jobTemplate.spec", jobFills),
	"autoscaling/HorizontalPodAutoscaler": places{
		"spec.minReplicas": one("1"), "spec.targetCPUUtilizationPercentage": one("80"),
		"spec.metrics": filling(func(value any, _ around) bool {
			all, _ := value.([]any)
			if len(all) != 1 {
				return false
			}
			metric, _ := all[0].(map[string]any)
			target, _ := valueAt(metric, "resource", "target").(map[string]any)
			return plainText(metric["type"]) == "Resource" && plainText(valueAt(metric, "resource", "name")) == "cpu" && plainText(target["type"]) == "Utilization" && plainText(target["averageUtilization"]) == "80"
		}),
		"spec.behavior.scaleUp.stabilizationWindowSeconds": one("0"), "spec.behavior.scaleUp.selectPolicy": one("Max"), "spec.behavior.scaleUp.policies": justPolicies("Percent 100 15", "Pods 4 15"),
		"spec.behavior.scaleDown.selectPolicy": one("Max"), "spec.behavior.scaleDown.policies": justPolicies("Percent 100 15"),
		"metadata.annotations.autoscaling.alpha.kubernetes.io/conditions": anything, "metadata.annotations.autoscaling.alpha.kubernetes.io/current-metrics": anything,
	},
	"/Service": {
		"metadata.finalizers": only("service.kubernetes.io/load-balancer-cleanup"),
		"spec.type":           one("ClusterIP"), "spec.clusterIP": filling(func(value any, _ around) bool { return plainText(value) != "None" }),
		"spec.clusterIPs": filling(func(value any, at around) bool {
			all, _ := value.([]any)
			return !slices.ContainsFunc(all, func(one any) bool { return plainText(one) == "None" }) || plainText(valueAt(at.files, "spec", "clusterIP")) == "None"
		}), "spec.ipFamilies": anything, "spec.sessionAffinity": one("None"), "spec.internalTrafficPolicy": one("Cluster"),
		"spec.externalTrafficPolicy": one("Cluster"), "spec.allocateLoadBalancerNodePorts": one("true"), "spec.sessionAffinityConfig.clientIP.timeoutSeconds": one("10800"), "spec.ports.protocol": one("TCP"), "spec.ports.targetPort": likeBeside("port"),
		"spec.ipFamilyPolicy": filling(func(value any, at around) bool {
			return plainText(value) == "SingleStack" || plainText(value) == "RequireDualStack" && plainText(at.beside["clusterIP"]) == "None" && nothing(at.beside["selector"])
		}),
		"spec.ports.nodePort": func(_ any, at around) bool {
			return slices.Contains([]string{"NodePort", "LoadBalancer"}, plainText(valueAt(at.files, "spec", "type"))) && valueAt(at.files, "spec", "allocateLoadBalancerNodePorts") != false
		},
		"spec.healthCheckNodePort": func(_ any, at around) bool {
			return plainText(valueAt(at.files, "spec", "externalTrafficPolicy")) == "Local"
		},
	},
	"/Endpoints":                     {"subsets.ports.protocol": one("TCP")},
	"discovery.k8s.io/EndpointSlice": {"ports.protocol": one("TCP")},
	"/Secret": {
		"type": one("Opaque"), "data.token": ofAccount, "data.namespace": ofAccount, "data.ca.crt": ofAccount, "metadata.annotations.kubernetes.io/service-account.uid": theUID,
	},
	"/ServiceAccount": {"secrets": filling(func(value any, at around) bool { // Up to Kubernetes 1.23.
		all, _ := value.([]any)
		return !slices.ContainsFunc(all, func(one any) bool {
			secret, _ := one.(map[string]any)
			return len(secret) != 1 || at.object.Name == "" || !strings.HasPrefix(plainText(secret["name"]), at.object.Name+"-token-")
		})
	})},
	"/Namespace": {"metadata.labels.kubernetes.io/metadata.name": theName, "spec.finalizers": only("kubernetes")},
	"/PersistentVolumeClaim": places{
		"metadata.finalizers": only("kubernetes.io/pvc-protection"),
		"metadata.annotations.pv.kubernetes.io/bind-completed":      one("yes"),
		"metadata.annotations.pv.kubernetes.io/bound-by-controller": one("yes"),
		"metadata.annotations.volume.kubernetes.io/selected-node":   anything, "metadata.annotations.volume.kubernetes.io/storage-provisioner": anything, "metadata.annotations.volume.beta.kubernetes.io/storage-provisioner": anything,
	}.under("spec", claimFills),
	"/PersistentVolume": places{
		"metadata.finalizers":                only("kubernetes.io/pv-protection"),
		"spec.persistentVolumeReclaimPolicy": one("Retain"), "spec.volumeMode": one("Filesystem"), "spec.claimRef": anything,
		"metadata.annotations.pv.kubernetes.io/bound-by-controller": one("yes"), "metadata.annotations.pv.kubernetes.io/provisioned-by": anything,
	}.under("spec", sourceFills),
	"networking.k8s.io/NetworkPolicy": {
		"spec.ingress.ports.protocol": one("TCP"), "spec.egress.ports.protocol": one("TCP"),
		"spec.policyTypes": filling(func(value any, at around) bool {
			all, _ := value.([]any)
			want := []any{"Ingress"}
			if out, _ := at.beside["egress"].([]any); len(out) != 0 {
				want = append(want, "Egress")
			}
			return reflect.DeepEqual(all, want)
		}),
	},
	"networking.k8s.io/IngressClass":                                {"spec.parameters.scope": one("Cluster")},
	"rbac.authorization.k8s.io/RoleBinding":                         bindingFills,
	"rbac.authorization.k8s.io/ClusterRoleBinding":                  bindingFills,
	"scheduling.k8s.io/PriorityClass":                               {"preemptionPolicy": one("PreemptLowerPriority")},
	"storage.k8s.io/VolumeAttributesClass":                          {"metadata.finalizers": only("kubernetes.io/vac-protection")},
	"storage.k8s.io/StorageClass":                                   {"reclaimPolicy": one("Delete"), "volumeBindingMode": one("Immediate")},
	"admissionregistration.k8s.io/MutatingWebhookConfiguration":     webhookFills,
	"admissionregistration.k8s.io/ValidatingWebhookConfiguration":   webhookFills,
	"admissionregistration.k8s.io/ValidatingAdmissionPolicy":        places{"spec.failurePolicy": one("Fail")}.under("spec.matchConstraints", matchFills),
	"admissionregistration.k8s.io/ValidatingAdmissionPolicyBinding": places{}.under("spec.matchResources", matchFills),
	"resource.k8s.io/ResourceClaim":                                 places{"metadata.finalizers": only("resource.kubernetes.io/delete-protection")}.under("spec.devices.requests", deviceFills),
	"resource.k8s.io/ResourceClaimTemplate":                         places{}.under("spec.spec.devices.requests", deviceFills),
	"flowcontrol.apiserver.k8s.io/FlowSchema":                       {"spec.matchingPrecedence": one("1000")},
	"flowcontrol.apiserver.k8s.io/PriorityLevelConfiguration":       {"spec.limited.lendablePercent": one("0"), "spec.limited.nominalConcurrencyShares": one("30")},
	"storage.k8s.io/CSIDriver": {
		"spec.attachRequired": one("true"), "spec.fsGroupPolicy": one("ReadWriteOnceWithFSType"), "spec.podInfoOnMount": one("false"), "spec.requiresRepublish": one("false"),
		"spec.seLinuxMount": one("false"), "spec.storageCapacity": one("false"), "spec.volumeLifecycleModes": only("Persistent"),
	},
	"apiextensions.k8s.io/CustomResourceDefinition": {
		"metadata.finalizers":      only("customresourcecleanup.apiextensions.k8s.io"),
		"spec.conversion.strategy": one("None"),
		"spec.names.listKind":      filling(func(value any, at around) bool { return plainText(value) == plainText(at.beside["kind"])+"List" }),
		"spec.names.singular": filling(func(value any, at around) bool {
			return plainText(value) == strings.ToLower(plainText(at.beside["kind"]))
		}),
	},
}

// markNames are the labels and annotations by which a tool says that the object is its own. It is said beside the object.
var markNames = []string{
	"helm.toolkit.fluxcd.io/name", "helm.toolkit.fluxcd.io/namespace", "kustomize.toolkit.fluxcd.io/name", "kustomize.toolkit.fluxcd.io/namespace", argoTracking, argoInstance,
	"meta.helm.sh/release-name", "meta.helm.sh/release-namespace",
}

// written says that a field which the files do not have is one that the server fills.
func (w moreWalk) written(value any, beside map[string]any) bool {
	name, parent := w.words[len(w.words)-1], strings.Join(w.words[:len(w.words)-1], ".")
	switch parent {
	case "metadata.labels", "metadata.annotations":
		if slices.Contains(markNames, name) {
			return true
		}
	case "metadata":
		if name == "namespace" {
			return true // It is where the object was looked for.
		}
	}
	at := around{object: w.object, files: w.files, live: w.live, beside: beside, above: w.above}
	path := strings.Join(w.words, ".")
	if how, ok := w.fills[path]; ok && how(value, at) {
		return true
	}
	// Of the requests, each amount that is not there comes from the limits.
	if _, ok := w.fills[parent]; ok && strings.HasSuffix(parent, ".resources.requests") {
		limits, _ := at.above["limits"].(map[string]any)
		return limits[name] != nil && reflect.DeepEqual(value, limits[name])
	}
	if w.defaults != nil && w.defaults(w.place, value) {
		return true
	}
	// A group is one of defaults when each field in it is.
	group, ok := value.(map[string]any)
	if !ok || len(group) == 0 {
		return false
	}
	for inner := range group {
		if nothing(group[inner]) {
			continue
		}
		next := w.into(inner)
		next.above = beside
		if !next.written(group[inner], group) {
			return false
		}
	}
	return true
}

// ofKubernetes says that the kind is one of Kubernetes itself. The group alone does not: projects of Kubernetes have own kinds as well.
func (o Object) ofKubernetes() bool {
	return scheme.Scheme.Recognizes(schema.FromAPIVersionAndKind(o.APIVersion, o.Kind))
}

func valueAt(group map[string]any, names ...string) any {
	var at any = group
	for _, name := range names {
		inner, _ := at.(map[string]any)
		at = inner[name]
	}
	return at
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

const tokenPrefix = "kube-api-access-"

// token says that an item of a list is the token of the service account, or where a container has it. Every Pod gets that, and nothing
// else has it from the server.
func (w moreWalk) token(item any) bool {
	if w.object.group() != "" || w.object.Kind != "Pod" {
		return false
	}
	fields, _ := item.(map[string]any)
	if !strings.HasPrefix(plainText(fields["name"]), tokenPrefix) {
		return false
	}
	switch strings.Join(w.words, ".") {
	case "spec.containers.volumeMounts", "spec.initContainers.volumeMounts", "spec.ephemeralContainers.volumeMounts":
		return plainText(fields["mountPath"]) == "/var/run/secrets/kubernetes.io/serviceaccount"
	case "spec.volumes":
	default:
		return false
	}
	parts, _ := valueAt(fields, "projected", "sources").([]any)
	has := false
	for _, one := range parts {
		part, _ := one.(map[string]any)
		token, ofToken := part["serviceAccountToken"].(map[string]any)
		has = has || ofToken
		_, ofPod := part["downwardAPI"]
		known := ofToken && token["audience"] == nil || ofPod || slices.Contains([]string{"kube-root-ca.crt", "openshift-service-ca.crt"}, plainText(valueAt(part, "configMap", "name")))
		if len(part) != 1 || !known {
			return false
		}
	}
	return has && len(fields) == 2
}
