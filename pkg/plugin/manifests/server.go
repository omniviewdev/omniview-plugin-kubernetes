package manifests

import (
	"encoding/json"
	"maps"
	"net/netip"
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
	// files and live are the whole objects, beside is the group of the live one that has the place, above the one that has that, and asked the
	// group of the files where they have one.
	files, live, beside, above, asked map[string]any
}

// filling is a place that is filled where nobody sets it. It holds only for the values that it says. Whoever adds one asks: could this
// value, set by a person here, open or change something? An empty value is one like any other: an empty selector means everything.
type filling struct {
	fills func(value any, at around) bool
	// picked says that the server, a controller or a tool chose the value. That is no default: it is not said as a change, and stays to be read.
	picked bool
}

func fixed(fills func(value any, at around) bool) filling { return filling{fills: fills} }
func picked(fills func(value any, at around) bool) filling {
	return filling{fills: fills, picked: true}
}

func one(texts ...string) filling {
	return fixed(func(value any, _ around) bool { return slices.Contains(texts, plainText(value)) })
}

var (
	// empty is a group that the server writes with nothing in it, where that means the same as none.
	empty = fixed(func(value any, _ around) bool {
		group, ok := value.(map[string]any)
		return ok && len(group) == 0
	})
	// blank is a text that the server writes with nothing in it, where that means the same as none.
	blank = fixed(func(value any, _ around) bool { return value == "" })
	// anything is for what the server picks. It leaves that as it is when an apply gives the field up.
	anything = picked(func(value any, _ around) bool { return value != "" })
)

// only says that a list has nothing but some of these texts, such as the finalizers of a controller.
func only(texts ...string) filling {
	return picked(func(value any, _ around) bool {
		all, ok := value.([]any)
		return ok && len(all) != 0 && !slices.ContainsFunc(all, func(one any) bool { return !slices.Contains(texts, plainText(one)) }) &&
			!slices.ContainsFunc(all, func(one any) bool { return slices.Index(all, one) != len(all)-1-slices.Index(reversed(all), one) })
	})
}

// likeBeside is a field that repeats another one of its group.
func likeBeside(name string) filling {
	return fixed(func(value any, at around) bool {
		return at.beside[name] != nil && reflect.DeepEqual(value, at.beside[name])
	})
}

// exactly is a group or a list that is the same as this one, whatever the order of a list.
func exactly(want ...string) filling {
	items := make([]any, len(want))
	for i, text := range want {
		decoder := json.NewDecoder(strings.NewReader(text))
		decoder.UseNumber()
		if err := decoder.Decode(&items[i]); err != nil {
			panic(err)
		}
	}
	return fixed(func(value any, _ around) bool {
		all, _ := value.([]any)
		return len(all) == len(items) && !slices.ContainsFunc(items, func(item any) bool {
			return !slices.ContainsFunc(all, func(one any) bool { return reflect.DeepEqual(one, item) })
		})
	})
}

func reversed(all []any) []any {
	out := slices.Clone(all)
	slices.Reverse(out)
	return out
}

func isAddress(value any) bool { _, err := netip.ParseAddr(plainText(value)); return err == nil }

var uidShape = regexp.MustCompile(`^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`)

var (
	theUID  = picked(func(value any, _ around) bool { return uidShape.MatchString(plainText(value)) })
	theName = picked(func(value any, at around) bool { return plainText(value) == at.object.Name })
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
	probeFills = places{"timeoutSeconds": one("1"), "periodSeconds": one("10"), "successThreshold": one("1"), "failureThreshold": one("3"), "httpGet.scheme": one("HTTP"), "httpGet.path": one("/"), "grpc.service": blank}
	hookFills  = places{"httpGet.scheme": one("HTTP"), "httpGet.path": one("/")}
	fieldFills = places{"fieldRef.apiVersion": one("v1"), "resourceFieldRef.divisor": one("0")}

	containerFills = places{
		"resources": empty, "terminationMessagePath": one("/dev/termination-log"), "terminationMessagePolicy": one("File"), "ports.protocol": one("TCP"),
		"ports.hostPort": fixed(func(value any, at around) bool {
			// In the network of the node each port is one of the node.
			return plainText(value) == "0" || reflect.DeepEqual(value, at.beside["containerPort"]) && slices.ContainsFunc([][]string{
				{"spec"}, {"template", "spec"}, {"spec", "template", "spec"}, {"spec", "jobTemplate", "spec", "template", "spec"},
			}, func(pod []string) bool { return valueAt(at.files, append(pod, "hostNetwork")...) == true })
		}),
		"imagePullPolicy": fixed(func(value any, at around) bool {
			return plainText(value) == pullPolicyOf(plainText(at.beside["image"]))
		}),
		"resources.requests": fixed(func(value any, at around) bool {
			asked, _ := value.(map[string]any)
			limits, _ := at.beside["limits"].(map[string]any)
			if len(asked) == 0 {
				return false
			}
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
		"hostPath.type": blank, "iscsi.iscsiInterface": one("default"), "rbd.keyring": one("/etc/ceph/keyring"), "rbd.pool": one("rbd"), "rbd.user": one("admin"),
		"azureDisk.cachingMode": one("ReadWrite"), "azureDisk.fsType": one("ext4"), "azureDisk.kind": one("Shared"), "azureDisk.readOnly": one("false"), "scaleIO.fsType": one("xfs"), "scaleIO.storageMode": one("ThinProvisioned"),
	}

	// podFills are of the Pod in any object, and barePodFills what only a Pod itself has.
	podFills = places{
		"volumes.emptyDir": fixed(func(value any, at around) bool { // Of a volume whose files say nothing but its name.
			for name, said := range at.asked {
				if name != "name" && said != nil {
					return false
				}
			}
			return len(at.asked) != 0 && empty.fills(value, at)
		}),
		"securityContext": empty, "volumes.ephemeral.volumeClaimTemplate.spec.resources": empty, "volumes.ephemeral.volumeClaimTemplate.metadata": empty,
		"dnsPolicy": one("ClusterFirst"), "restartPolicy": one("Always"), "schedulerName": one("default-scheduler"), "terminationGracePeriodSeconds": one("30"), "serviceAccount": likeBeside("serviceAccountName"),
		"volumes.configMap.defaultMode": one("420"), "volumes.secret.defaultMode": one("420"), "volumes.projected.defaultMode": one("420"), "volumes.downwardAPI.defaultMode": one("420"),
		"volumes.projected.sources.serviceAccountToken.expirationSeconds": one("3600"), "volumes.ephemeral.volumeClaimTemplate.spec.volumeMode": one("Filesystem"),
	}.under("volumes", sourceFills).under("volumes.downwardAPI.items", fieldFills).under("volumes.projected.sources.downwardAPI.items", fieldFills).
		under("containers", containerFills).under("initContainers", containerFills).under("ephemeralContainers", containerFills)

	barePodFills = with(podFills, places{
		"enableServiceLinks": one("true"), "preemptionPolicy": one("PreemptLowerPriority"), "priority": picked(func(value any, at around) bool {
			return plainText(value) == "0" || valueAt(at.files, "spec", "priorityClassName") != nil // The class says it.
		}), "serviceAccountName": one("default"), "nodeName": anything,
		"tolerations": fixed(func(value any, _ around) bool {
			all, _ := value.([]any)
			return (len(all) == 1 || len(all) == 2 && !reflect.DeepEqual(all[0], all[1])) && !slices.ContainsFunc(all, func(one any) bool {
				toleration, _ := one.(map[string]any)
				key := plainText(toleration["key"])
				return len(toleration) != 4 || key != "node.kubernetes.io/not-ready" && key != "node.kubernetes.io/unreachable" ||
					plainText(toleration["operator"]) != "Exists" || plainText(toleration["effect"]) != "NoExecute" || plainText(toleration["tolerationSeconds"]) != "300"
			})
		}),
	})

	templateFills = places{"metadata": empty}.under("spec", podFills)

	jobFills = places{
		"backoffLimit": fixed(func(value any, at around) bool {
			return plainText(value) == "6" || plainText(value) == "2147483647" && at.beside["backoffLimitPerIndex"] != nil
		}),
		"completions": fixed(func(value any, at around) bool {
			return plainText(value) == "1" && plainText(at.beside["parallelism"]) == "1"
		}), "parallelism": one("1"), "completionMode": one("NonIndexed"), "suspend": one("false"), "manualSelector": one("false"),
		"podReplacementPolicy": fixed(func(value any, at around) bool {
			if at.beside["podFailurePolicy"] != nil || plainText(at.beside["completionMode"]) == "Indexed" {
				return slices.Contains([]string{"Failed", "TerminatingOrFailed"}, plainText(value))
			}
			return plainText(value) == "TerminatingOrFailed"
		}),
		"podFailurePolicy.rules.onPodConditions.status": one("True"),
	}.under("template", templateFills)

	jobLabelFills = places{"batch.kubernetes.io/controller-uid": theUID, "controller-uid": theUID, "batch.kubernetes.io/job-name": theName, "job-name": theName}

	claimFills = places{"resources": empty, "volumeMode": one("Filesystem"), "volumeName": anything, "storageClassName": anything}

	// A webhook without a selector gets an empty one, and both mean every object. The peers of a NetworkPolicy have no such place.
	webhookFills = places{
		"webhooks.namespaceSelector": empty, "webhooks.objectSelector": empty,
		"webhooks.matchPolicy": one("Equivalent"), "webhooks.failurePolicy": one("Fail"), "webhooks.timeoutSeconds": one("10"), "webhooks.reinvocationPolicy": one("Never"),
		"webhooks.rules.scope": one("*"), "webhooks.clientConfig.service.port": one("443"),
	}

	matchFills = places{"namespaceSelector": empty, "objectSelector": empty, "matchPolicy": one("Equivalent"), "resourceRules.scope": one("*"), "excludeResourceRules.scope": one("*")}

	deviceFills = places{"exactly.allocationMode": one("ExactCount"), "exactly.count": one("1"), "firstAvailable.allocationMode": one("ExactCount"), "firstAvailable.count": one("1")}

	bindingFills = places{"roleRef.apiGroup": one("rbac.authorization.k8s.io"), "subjects.apiGroup": fixed(func(value any, at around) bool {
		return plainText(value) == "rbac.authorization.k8s.io" && plainText(at.beside["kind"]) != "ServiceAccount"
	})}

	// fromTemplate are the labels of the Pods, which an object without its own gets.
	fromTemplate = fixed(func(value any, at around) bool {
		labels, _ := valueAt(at.live, "spec", "template", "metadata", "labels").(map[string]any)
		own, _ := value.(map[string]any)
		for name := range own {
			if labels[name] == nil || labels[name] != own[name] {
				return false
			}
		}
		return len(own) != 0
	})

	ofAccount = picked(func(value any, at around) bool {
		return plainText(value) != "" && plainText(at.live["type"]) == "kubernetes.io/service-account-token"
	})
)

// serverFills are the places of each kind, by its group and its name.
var serverFills = map[string]places{
	"/Pod":                   with(places{"metadata.finalizers": only("batch.kubernetes.io/job-tracking")}).under("spec", barePodFills),
	"/PodTemplate":           with().under("template", templateFills),
	"/ReplicationController": places{"spec.replicas": one("1"), "spec.selector": fromTemplate, "metadata.labels": fromTemplate}.under("spec.template", templateFills),
	"apps/Deployment": places{
		"spec.replicas": one("1"), "spec.revisionHistoryLimit": one("10"), "spec.progressDeadlineSeconds": one("600"), "spec.strategy.type": one("RollingUpdate"),
		"spec.strategy.rollingUpdate.maxSurge": one("25%"), "spec.strategy.rollingUpdate.maxUnavailable": one("25%"),
	}.under("spec.template", templateFills),
	"apps/ReplicaSet": places{"spec.replicas": one("1")}.under("spec.template", templateFills),
	"apps/DaemonSet": places{
		"spec.revisionHistoryLimit": one("10"), "spec.updateStrategy.type": one("RollingUpdate"), "spec.updateStrategy.rollingUpdate.maxSurge": one("0"), "spec.updateStrategy.rollingUpdate.maxUnavailable": one("1"),
		"metadata.annotations.deprecated.daemonset.template.generation": anything,
	}.under("spec.template", templateFills),
	"apps/StatefulSet": places{
		"spec.serviceName": blank,
		"spec.replicas":    one("1"), "spec.revisionHistoryLimit": one("10"), "spec.updateStrategy.type": one("RollingUpdate"), "spec.updateStrategy.rollingUpdate.partition": one("0"), "spec.podManagementPolicy": one("OrderedReady"),
		"spec.persistentVolumeClaimRetentionPolicy.whenDeleted": one("Retain"), "spec.persistentVolumeClaimRetentionPolicy.whenScaled": one("Retain"),
		"spec.volumeClaimTemplates.apiVersion": one("v1"), "spec.volumeClaimTemplates.kind": one("PersistentVolumeClaim"), "spec.volumeClaimTemplates.status.phase": one("Pending"), "spec.volumeClaimTemplates.spec.resources": empty, "spec.volumeClaimTemplates.spec.volumeMode": one("Filesystem"),
	}.under("spec.template", templateFills),
	"batch/Job": places{
		"metadata.labels": fromTemplate,
		"spec.selector": picked(func(value any, _ around) bool {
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
		"spec.jobTemplate.metadata": empty, "spec.concurrencyPolicy": one("Allow"), "spec.suspend": one("false"), "spec.failedJobsHistoryLimit": one("1"), "spec.successfulJobsHistoryLimit": one("3"),
	}.under("spec.jobTemplate.spec", jobFills),
	"autoscaling/HorizontalPodAutoscaler": places{
		"spec.minReplicas": one("1"), "spec.targetCPUUtilizationPercentage": one("80"),
		"spec.metrics": exactly(`{"type": "Resource", "resource": {"name": "cpu", "target": {"type": "Utilization", "averageUtilization": 80}}}`),
		"spec.behavior.scaleUp.stabilizationWindowSeconds": one("0"), "spec.behavior.scaleUp.selectPolicy": one("Max"), "spec.behavior.scaleUp.policies": exactly(`{"type": "Percent", "value": 100, "periodSeconds": 15}`, `{"type": "Pods", "value": 4, "periodSeconds": 15}`),
		"spec.behavior.scaleDown.selectPolicy": one("Max"), "spec.behavior.scaleDown.policies": exactly(`{"type": "Percent", "value": 100, "periodSeconds": 15}`),
		"metadata.annotations.autoscaling.alpha.kubernetes.io/conditions": anything, "metadata.annotations.autoscaling.alpha.kubernetes.io/current-metrics": anything,
	},
	"/Service": {
		"metadata.finalizers": only("service.kubernetes.io/load-balancer-cleanup"),
		"spec.type":           one("ClusterIP"), "spec.clusterIP": picked(func(value any, _ around) bool { return isAddress(value) }),
		"spec.clusterIPs": picked(func(value any, at around) bool {
			all, _ := value.([]any)
			none := plainText(valueAt(at.files, "spec", "clusterIP")) == "None"
			return len(all) != 0 && all[0] == at.beside["clusterIP"] && (none && len(all) == 1 || len(all) <= 2 && all[0] != all[len(all)/2] == (len(all) == 2) && !slices.ContainsFunc(all, func(one any) bool { return !isAddress(one) }))
		}),
		"spec.ipFamilies": filling{fills: only("IPv4", "IPv6").fills, picked: true}, "spec.sessionAffinity": one("None"), "spec.internalTrafficPolicy": one("Cluster"),
		"spec.externalTrafficPolicy": one("Cluster"), "spec.allocateLoadBalancerNodePorts": one("true"), "spec.sessionAffinityConfig.clientIP.timeoutSeconds": one("10800"), "spec.ports.protocol": one("TCP"), "spec.ports.targetPort": likeBeside("port"),
		"spec.ipFamilyPolicy": fixed(func(value any, at around) bool {
			return plainText(value) == "SingleStack" || plainText(value) == "RequireDualStack" && plainText(at.beside["clusterIP"]) == "None" && nothing(at.beside["selector"])
		}),
		"spec.ports.nodePort": picked(func(_ any, at around) bool {
			return slices.Contains([]string{"NodePort", "LoadBalancer"}, plainText(valueAt(at.files, "spec", "type"))) && valueAt(at.files, "spec", "allocateLoadBalancerNodePorts") != false
		}),
		"spec.healthCheckNodePort": picked(func(_ any, at around) bool {
			return plainText(valueAt(at.files, "spec", "externalTrafficPolicy")) == "Local"
		}),
	},
	"/Endpoints":                     {"subsets.ports.protocol": one("TCP")},
	"discovery.k8s.io/EndpointSlice": {"endpoints.conditions": empty, "ports.protocol": one("TCP"), "ports.name": blank},
	"/Event":                         {"reportingComponent": blank, "reportingInstance": blank, "source": empty},
	"/Secret": {
		"type": one("Opaque"), "data.token": ofAccount, "data.namespace": ofAccount, "data.ca.crt": ofAccount, "metadata.annotations.kubernetes.io/service-account.uid": theUID,
	},
	"/Namespace": {"metadata.labels.kubernetes.io/metadata.name": theName, "spec.finalizers": only("kubernetes")},
	"/PersistentVolumeClaim": places{
		"metadata.finalizers": only("kubernetes.io/pvc-protection"),
		"metadata.annotations.pv.kubernetes.io/bind-completed":      one("yes"),
		"metadata.annotations.pv.kubernetes.io/bound-by-controller": one("yes"),
		"metadata.annotations.volume.kubernetes.io/selected-node":   anything, "metadata.annotations.volume.kubernetes.io/storage-provisioner": anything, "metadata.annotations.volume.beta.kubernetes.io/storage-provisioner": anything,
	}.under("spec", claimFills),
	"/PersistentVolume": places{
		"metadata.finalizers":                only("kubernetes.io/pv-protection"),
		"spec.persistentVolumeReclaimPolicy": one("Retain"), "spec.volumeMode": one("Filesystem"),
		"spec.claimRef": picked(func(value any, at around) bool { // Without the mark of the controller somebody gave the volume away.
			claim, _ := value.(map[string]any)
			for name, text := range claim {
				if !slices.Contains([]string{"apiVersion", "kind", "name", "namespace", "resourceVersion", "uid"}, name) || plainText(text) == "" {
					return false
				}
			}
			return len(claim) != 0 && plainText(valueAt(at.live, "metadata", "annotations", "pv.kubernetes.io/bound-by-controller")) == "yes"
		}),
		"metadata.annotations.pv.kubernetes.io/bound-by-controller": one("yes"), "metadata.annotations.pv.kubernetes.io/provisioned-by": anything,
	}.under("spec", sourceFills),
	"networking.k8s.io/NetworkPolicy": {
		"spec.podSelector":            empty, // Not of a peer: without this one the policy is for every Pod as well.
		"spec.ingress.ports.protocol": one("TCP"), "spec.egress.ports.protocol": one("TCP"),
		"spec.policyTypes": fixed(func(value any, at around) bool {
			all, _ := value.([]any)
			want := []any{"Ingress"}
			if out, _ := at.beside["egress"].([]any); len(out) != 0 {
				want = append(want, "Egress")
			}
			return reflect.DeepEqual(all, want)
		}),
	},
	"networking.k8s.io/IngressClass": {"spec.parameters.scope": one("Cluster")},
	"rbac.authorization.k8s.io/ClusterRole": {"rules": picked(func(_ any, at around) bool {
		return at.files["aggregationRule"] != nil // A controller gathers them, over whatever anybody writes there.
	})},
	"rbac.authorization.k8s.io/RoleBinding":                         bindingFills,
	"rbac.authorization.k8s.io/ClusterRoleBinding":                  bindingFills,
	"scheduling.k8s.io/PriorityClass":                               {"preemptionPolicy": one("PreemptLowerPriority")},
	"storage.k8s.io/VolumeAttributesClass":                          {"metadata.finalizers": only("kubernetes.io/vac-protection")},
	"storage.k8s.io/StorageClass":                                   {"reclaimPolicy": one("Delete"), "volumeBindingMode": one("Immediate")},
	"admissionregistration.k8s.io/MutatingWebhookConfiguration":     webhookFills,
	"admissionregistration.k8s.io/ValidatingWebhookConfiguration":   webhookFills,
	"admissionregistration.k8s.io/ValidatingAdmissionPolicy":        places{"spec.failurePolicy": one("Fail")}.under("spec.matchConstraints", matchFills),
	"admissionregistration.k8s.io/ValidatingAdmissionPolicyBinding": places{}.under("spec.matchResources", matchFills),
	"admissionregistration.k8s.io/MutatingAdmissionPolicy":          places{"spec.failurePolicy": one("Fail")}.under("spec.matchConstraints", matchFills),
	"admissionregistration.k8s.io/MutatingAdmissionPolicyBinding":   places{}.under("spec.matchResources", matchFills),
	"resource.k8s.io/ResourceClaim":                                 places{"metadata.finalizers": only("resource.kubernetes.io/delete-protection")}.under("spec.devices.requests", deviceFills),
	"resource.k8s.io/ResourceClaimTemplate":                         places{"spec.metadata": empty}.under("spec.spec.devices.requests", deviceFills),
	"flowcontrol.apiserver.k8s.io/FlowSchema":                       {"spec.matchingPrecedence": one("1000")},
	"flowcontrol.apiserver.k8s.io/PriorityLevelConfiguration":       {"spec.limited.lendablePercent": one("0"), "spec.limited.nominalConcurrencyShares": one("30")},
	"storage.k8s.io/CSIDriver": {
		"spec.attachRequired": one("true"), "spec.fsGroupPolicy": one("ReadWriteOnceWithFSType"), "spec.podInfoOnMount": one("false"), "spec.requiresRepublish": one("false"),
		"spec.seLinuxMount": one("false"), "spec.storageCapacity": one("false"), "spec.volumeLifecycleModes": fixed(func(value any, _ around) bool { return reflect.DeepEqual(value, []any{"Persistent"}) }),
	},
	"apiextensions.k8s.io/CustomResourceDefinition": {
		"metadata.finalizers":      only("customresourcecleanup.apiextensions.k8s.io"),
		"spec.conversion.strategy": one("None"),
		"spec.names.listKind":      fixed(func(value any, at around) bool { return plainText(value) == plainText(at.beside["kind"])+"List" }),
		"spec.names.singular": fixed(func(value any, at around) bool {
			return plainText(value) == strings.ToLower(plainText(at.beside["kind"]))
		}),
	},
}

// markNames are the labels and annotations by which a tool says that the object is its own. It is said beside the object.
var markNames = []string{
	"helm.toolkit.fluxcd.io/name", "helm.toolkit.fluxcd.io/namespace", "kustomize.toolkit.fluxcd.io/name", "kustomize.toolkit.fluxcd.io/namespace", argoTracking, argoInstance,
	"meta.helm.sh/release-name", "meta.helm.sh/release-namespace",
}

// writes says who fills a field that the files do not have.
type writes int

const (
	somebody writes = iota
	// itsChoice is what the server, a controller or a tool picked.
	itsChoice
	// standard is a default: the server fills each object with this value.
	standard
)

// written says who filled a field that the files do not have.
func (w moreWalk) written(value any, beside, asked map[string]any) writes {
	if value == nil {
		return standard // An API server writes a null for nothing.
	}
	name, parent := w.words[len(w.words)-1], strings.Join(w.words[:len(w.words)-1], ".")
	switch path := strings.Join(w.words, "."); {
	case parent == "metadata.labels" || parent == "metadata.annotations":
		if slices.Contains(markNames, name) && plainText(value) != "" {
			return itsChoice
		}
	case path == "metadata.namespace": // It is where the object was looked for.
		return itsChoice
	case path == "metadata.annotations" && empty.fills(value, around{}): // It held only what kubectl keeps there.
		return standard
	}
	at := around{object: w.object, files: w.files, live: w.live, beside: beside, above: w.above, asked: asked}
	if how, ok := w.fills[strings.Join(w.words, ".")]; ok && how.fills(value, at) {
		if how.picked {
			return itsChoice
		}
		return standard
	}
	// Of the requests, each amount that is not there comes from the limits.
	if _, ok := w.fills[parent]; ok && strings.HasSuffix(parent, ".resources.requests") {
		if limits, _ := at.above["limits"].(map[string]any); limits[name] != nil && reflect.DeepEqual(value, limits[name]) {
			return standard
		}
		return somebody
	}
	if w.defaults != nil && w.defaults(w.place, value) {
		return standard
	}
	// A group is one of defaults when each field in it is.
	group, ok := value.(map[string]any)
	if !ok || len(group) == 0 {
		return somebody
	}
	least := standard
	for inner := range group {
		next := w.into(inner)
		next.above = beside
		if least = min(least, next.written(group[inner], group, nil)); least == somebody {
			break
		}
	}
	return least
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

// token says that an item of a list is the token of the service account, or where a container has it. Every Pod gets that, and nothing
// else has it from the server.
func (w moreWalk) token(item any) bool {
	if w.object.group() != "" || w.object.Kind != "Pod" {
		return false
	}
	switch strings.Join(w.words, ".") {
	case "spec.volumes":
		return tokenVolume(item)
	case "spec.containers.volumeMounts", "spec.initContainers.volumeMounts", "spec.ephemeralContainers.volumeMounts":
		mount, _ := item.(map[string]any)
		volumes, _ := valueAt(w.live, "spec", "volumes").([]any)
		return len(mount) == 3 && mount["readOnly"] == true && plainText(mount["mountPath"]) == "/var/run/secrets/kubernetes.io/serviceaccount" &&
			slices.ContainsFunc(volumes, func(volume any) bool {
				return tokenVolume(volume) && valueAt(volume.(map[string]any), "name") == mount["name"]
			})
	}
	return false
}

// tokenVolume says that a volume is the token as the API server makes it, and has nothing else in it.
func tokenVolume(item any) bool {
	volume, _ := item.(map[string]any)
	projected, _ := volume["projected"].(map[string]any)
	parts, _ := projected["sources"].([]any)
	mode, ok := projected["defaultMode"]
	if len(volume) != 2 || !strings.HasPrefix(plainText(volume["name"]), "kube-api-access-") || ok && plainText(mode) != "420" || len(projected) > 2 || !ok && len(projected) > 1 {
		return false
	}
	has := make(map[string]int)
	for _, one := range parts {
		part, _ := one.(map[string]any)
		if len(part) != 1 {
			return false
		}
		for kind, made := range part {
			source, _ := made.(map[string]any)
			seconds, known := source["expirationSeconds"]
			switch {
			case kind == "serviceAccountToken" && len(source) <= 2 && plainText(source["path"]) == "token" && (len(source) == 1 || known && slices.Contains([]string{"3600", "3607"}, plainText(seconds))):
			case kind == "configMap" && slices.Contains([]string{"kube-root-ca.crt", "openshift-service-ca.crt"}, plainText(source["name"])) && len(source) == 2 && itsItems(source["items"], "key", "path"):
				kind = plainText(source["name"])
			case kind == "downwardAPI" && len(source) == 1 && reflect.DeepEqual(source["items"], []any{map[string]any{"path": "namespace", "fieldRef": map[string]any{"apiVersion": "v1", "fieldPath": "metadata.namespace"}}}):
			default:
				return false
			}
			if has[kind]++; has[kind] > 1 {
				return false
			}
		}
	}
	return has["serviceAccountToken"] == 1
}

// itsItems says that a list has one item, whose fields are these and name a certificate of the cluster.
func itsItems(value any, fields ...string) bool {
	all, _ := value.([]any)
	if len(all) != 1 {
		return false
	}
	item, _ := all[0].(map[string]any)
	return len(item) == len(fields) && !slices.ContainsFunc(fields, func(name string) bool {
		return !slices.Contains([]string{"ca.crt", "service-ca.crt"}, plainText(item[name]))
	})
}
