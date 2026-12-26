package manifests

import (
	"bytes"
	"encoding/json"
	"reflect"
	"slices"
	"strings"
	"testing"

	"sigs.k8s.io/yaml"
)

func yamlOf(t *testing.T, text string) map[string]any {
	t.Helper()
	body, err := yaml.YAMLToJSON([]byte(text))
	if err != nil {
		t.Fatal(err)
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.UseNumber()
	var out map[string]any
	if err := decoder.Decode(&out); err != nil {
		t.Fatal(err)
	}
	return out
}

// named gives an object the name that every one has.
func named(object map[string]any) map[string]any {
	metadata, _ := object["metadata"].(map[string]any)
	if metadata == nil {
		metadata = map[string]any{}
		object["metadata"] = metadata
	}
	metadata["name"] = "it"
	return object
}

func moreIn(t *testing.T, object Object, stated, live, applied string, defaults Defaults) string {
	t.Helper()
	left := 100
	list := NewThreeList(100, &left)
	var before map[string]any
	if applied != "" {
		before = yamlOf(t, applied)
	}
	Masker{Labels: true}.CompareMore(&list, object, named(yamlOf(t, stated)), Own(named(yamlOf(t, live))), before, nil, defaults)
	var out []string
	for _, f := range list.Fields {
		out = append(out, f.Path+" "+f.Change)
	}
	slices.Sort(out)
	return strings.Join(out, "\n")
}

const oneContainer = "spec: {template: {spec: {containers: [{name: web, image: nginx}]}}}"

// What a person changed by hand can look like what the server writes. Only the kind, the whole place and the value tell them apart.
func TestWhatOnlyLooksLikeTheServerIsSaid(t *testing.T) {
	for name, c := range map[string]struct {
		object                      Object
		stated, live, applied, want string
	}{
		"a container with the name of the token": {Object{APIVersion: "apps/v1", Kind: "Deployment"}, oneContainer,
			"spec: {template: {spec: {containers: [{name: web, image: nginx}, {name: kube-api-access-other, image: other}]}}}", "", "spec.template.spec.containers[kube-api-access-other] onlyLive"},
		"the disk of the node under that name": {Object{APIVersion: "v1", Kind: "Pod"}, "spec: {containers: [{name: web, image: nginx}]}",
			"spec: {volumes: [{name: kube-api-access-other, hostPath: {path: /}}], containers: [{name: web, image: nginx, volumeMounts: [{name: kube-api-access-other, mountPath: /host}]}]}", "",
			"spec.containers[web].volumeMounts[/host] onlyLive\nspec.volumes[kube-api-access-other] onlyLive"},
		"the token in a template, where nobody writes it": {Object{APIVersion: "apps/v1", Kind: "Deployment"}, oneContainer,
			"spec: {template: {spec: {volumes: [{name: kube-api-access-abcde, projected: {sources: [{serviceAccountToken: {path: token}}]}}], containers: [{name: web, image: nginx}]}}}", "", "spec.template.spec.volumes[kube-api-access-abcde] onlyLive"},
		"a token for somebody else": {Object{APIVersion: "v1", Kind: "Pod"}, "spec: {containers: [{name: web, image: nginx}]}",
			"spec: {volumes: [{name: kube-api-access-abcde, projected: {sources: [{serviceAccountToken: {path: token, audience: vault}}, {secret: {name: root}}]}}], containers: [{name: web, image: nginx}]}", "", "spec.volumes[kube-api-access-abcde] onlyLive"},
		"the node of a template": {Object{APIVersion: "apps/v1", Kind: "Deployment"}, oneContainer,
			"spec: {template: {spec: {nodeName: other-node, nodeSelector: {nodeName: a, storageClassName: b}, containers: [{name: web, image: nginx}]}}}", "",
			"spec.template.spec.nodeName onlyLive\nspec.template.spec.nodeSelector.nodeName onlyLive\nspec.template.spec.nodeSelector.storageClassName onlyLive"},
		"keys of a ConfigMap": {Object{APIVersion: "v1", Kind: "ConfigMap"}, "data: {a: b}", "data: {a: b, nodeName: x, storageClassName: x, clusterIP: x, finalizers: x, suspend: 'false', priority: '0', type: Opaque}", "",
			"data.clusterIP onlyLive\ndata.finalizers onlyLive\ndata.nodeName onlyLive\ndata.priority onlyLive\ndata.storageClassName onlyLive\ndata.suspend onlyLive\ndata.type onlyLive"},
		"one that goes":               {Object{APIVersion: "v1", Kind: "ConfigMap"}, "data: {a: b}", "data: {a: b, nodeName: x}", "data: {a: b, nodeName: x}", "data.nodeName goes"},
		"labels":                      {Object{APIVersion: "v1", Kind: "ConfigMap"}, "data: {a: b}", "metadata: {labels: {job-name: x, controller-uid: x, kubernetes.io/metadata.name: x}}\ndata: {a: b}", "", "metadata.labels.controller-uid onlyLive\nmetadata.labels.job-name onlyLive\nmetadata.labels[kubernetes.io/metadata.name] onlyLive"},
		"secrets of a ServiceAccount": {Object{APIVersion: "v1", Kind: "ServiceAccount", Name: "sa"}, "{}", "secrets: [{name: stolen}]", "", "secrets[stolen] onlyLive"},
		"a port of the node": {Object{APIVersion: "v1", Kind: "Service"}, "spec: {selector: {a: b}, ports: [{port: 80}]}", "spec: {selector: {a: b, type: ClusterIP}, ports: [{port: 80, protocol: TCP, nodePort: 30080}]}", "",
			"spec.ports[80/TCP].nodePort onlyLive\nspec.selector.type onlyLive"},
		"a finalizer of somebody else":                 {Object{APIVersion: "v1", Kind: "ConfigMap"}, "{}", "metadata: {finalizers: [kubernetes.io/pvc-protection]}", "", "metadata.finalizers onlyLive"},
		"outgoing traffic that is not judged any more": {Object{APIVersion: "networking.k8s.io/v1", Kind: "NetworkPolicy"}, "spec: {egress: [{to: []}]}", "spec: {egress: [{to: []}], policyTypes: [Ingress]}", "", "spec.policyTypes onlyLive"},
		"one of two policies of an autoscaler": {Object{APIVersion: "autoscaling/v2", Kind: "HorizontalPodAutoscaler"}, "spec: {behavior: {scaleUp: {selectPolicy: Max}}}", "spec: {behavior: {scaleUp: {selectPolicy: Max, policies: [{type: Pods, value: 4, periodSeconds: 15}]}}}", "",
			"spec.behavior.scaleUp.policies onlyLive"},
		"a Service that lost its address": {Object{APIVersion: "v1", Kind: "Service"}, "spec: {ports: [{port: 80}]}", "spec: {clusterIP: None, clusterIPs: [None], ports: [{port: 80}]}", "", "spec.clusterIP onlyLive\nspec.clusterIPs onlyLive"},
		"a port that the files keep from the node": {Object{APIVersion: "v1", Kind: "Service"}, "spec: {type: LoadBalancer, allocateLoadBalancerNodePorts: false, ports: [{port: 80}]}", "spec: {type: LoadBalancer, allocateLoadBalancerNodePorts: false, ports: [{port: 80, nodePort: 30080}]}", "",
			"spec.ports[80/TCP].nodePort onlyLive"},
		"one run of a Job that has many": {Object{APIVersion: "batch/v1", Kind: "Job"}, "spec: {parallelism: 3}", "spec: {parallelism: 3, completions: 1}", "", "spec.completions onlyLive"},
		"a port of the host":             {Object{APIVersion: "v1", Kind: "Pod"}, "spec: {containers: [{name: a, ports: [{containerPort: 80}]}]}", "spec: {containers: [{name: a, ports: [{containerPort: 80, hostPort: 80}]}]}", "", "spec.containers[a].ports[80/TCP].hostPort onlyLive"},
		"priority without a class":       {Object{APIVersion: "v1", Kind: "Pod"}, "spec: {}", "spec: {priority: 1000}", "", "spec.priority onlyLive"},
		"what makes a Pod dangerous": {Object{APIVersion: "apps/v1", Kind: "Deployment"}, oneContainer,
			"spec: {template: {spec: {hostNetwork: true, automountServiceAccountToken: true, serviceAccountName: default, securityContext: {runAsUser: 0}, containers: [{name: web, image: nginx, securityContext: {privileged: true}}]}}}", "",
			"spec.template.spec.automountServiceAccountToken onlyLive\nspec.template.spec.containers[web].securityContext onlyLive\nspec.template.spec.hostNetwork onlyLive\nspec.template.spec.securityContext onlyLive\nspec.template.spec.serviceAccountName onlyLive"},
		"a webhook that lets all through":    {Object{APIVersion: "admissionregistration.k8s.io/v1", Kind: "ValidatingWebhookConfiguration"}, "webhooks: [{name: a.test}]", "webhooks: [{name: a.test, failurePolicy: Ignore, matchPolicy: Exact}]", "", "webhooks[a.test].failurePolicy onlyLive\nwebhooks[a.test].matchPolicy onlyLive"},
		"a policy opened to every namespace": {Object{APIVersion: "networking.k8s.io/v1", Kind: "NetworkPolicy"}, "spec: {ingress: [{from: [{podSelector: {matchLabels: {a: b}}}]}]}", "spec: {ingress: [{from: [{podSelector: {matchLabels: {a: b}}, namespaceSelector: {}}]}]}", "", "spec.ingress[0].from[0].namespaceSelector onlyLive"},
		"a policy without its rules":         {Object{APIVersion: "networking.k8s.io/v1", Kind: "NetworkPolicy"}, "spec: {podSelector: {}}", "spec: {podSelector: {}, ingress: []}", "", "spec.ingress onlyLive"},
		"empty texts": {Object{APIVersion: "v1", Kind: "ConfigMap"}, "metadata: {labels: {a: b}}\ndata: {a: b}", "metadata: {labels: {a: b, canary: ''}, annotations: {skip-me: ''}}\ndata: {a: b, DISABLED: ''}", "",
			"data.DISABLED onlyLive\nmetadata.annotations.skip-me onlyLive\nmetadata.labels.canary onlyLive"},
		"another kind of volume": {Object{APIVersion: "apps/v1", Kind: "Deployment"}, "spec: {template: {spec: {volumes: [{name: d, configMap: {name: c}}]}}}", "spec: {template: {spec: {volumes: [{name: d, emptyDir: {}}]}}}", "", "spec.template.spec.volumes[d].emptyDir onlyLive"},
		"empty groups of a Pod": {Object{APIVersion: "apps/v1", Kind: "Deployment"}, oneContainer, "spec: {template: {spec: {nodeSelector: {}, tolerations: [], affinity: {}, containers: [{name: web, image: nginx, securityContext: {}, command: []}]}}}", "",
			"spec.template.spec.affinity onlyLive\nspec.template.spec.containers[web].command onlyLive\nspec.template.spec.containers[web].securityContext onlyLive\nspec.template.spec.nodeSelector onlyLive\nspec.template.spec.tolerations onlyLive"},
		"an empty group of an own kind":     {Object{APIVersion: "x.test/v1", Kind: "Thing"}, "spec: {a: 1}", "spec: {a: 1, selector: {}, peers: []}", "", "spec.peers onlyLive\nspec.selector onlyLive"},
		"a volume given to somebody":        {Object{APIVersion: "v1", Kind: "PersistentVolume"}, "spec: {}", "spec: {claimRef: {namespace: other, name: x}}", "", "spec.claimRef.name onlyLive\nspec.claimRef.namespace onlyLive"},
		"a Pod that stays on a lost node":   {Object{APIVersion: "v1", Kind: "Pod"}, "spec: {}", "spec: {tolerations: [{key: node.kubernetes.io/not-ready, operator: Exists, effect: NoExecute}]}", "", "spec.tolerations onlyLive"},
		"a secret with the name of a token": {Object{APIVersion: "v1", Kind: "ServiceAccount", Name: "sa"}, "{}", "secrets: [{name: sa-token-x}]", "", "secrets[sa-token-x] onlyLive"},
		"a selector of nothing":             {Object{APIVersion: "v1", Kind: "ReplicationController"}, "spec: {template: {metadata: {labels: {a: b}}}}", "spec: {selector: {}, template: {metadata: {labels: {a: b}}}}", "", "spec.selector onlyLive"},
		"a second peer":                     {Object{APIVersion: "networking.k8s.io/v1", Kind: "NetworkPolicy"}, "spec: {ingress: [{from: [{podSelector: {}}]}]}", "spec: {ingress: [{from: [{podSelector: {}}, {namespaceSelector: {}}]}]}", "", "spec.ingress[0].from[1].namespaceSelector onlyLive"},
		"a rule that allows all":            {Object{APIVersion: "networking.k8s.io/v1", Kind: "NetworkPolicy"}, "spec: {ingress: [{from: [{podSelector: {}}]}]}", "spec: {ingress: [{from: [{podSelector: {}}]}, {}]}", "", "spec.ingress[1] onlyLive"},
		"a second port":                     {Object{APIVersion: "networking.k8s.io/v1", Kind: "NetworkPolicy"}, "spec: {ingress: [{ports: [{port: 80}]}]}", "spec: {ingress: [{ports: [{port: 80, protocol: TCP}, {port: 22, protocol: TCP}]}]}", "", "spec.ingress[0].ports[1].port onlyLive"},
		"a right to everything":             {Object{APIVersion: "rbac.authorization.k8s.io/v1", Kind: "Role"}, "rules: [{apiGroups: [''], resources: [pods], verbs: [get]}]", "rules: [{apiGroups: [''], resources: [pods], verbs: [get]}, {apiGroups: ['*'], resources: ['*'], verbs: ['*']}]", "", "rules[1] onlyLive"},
		"another value":                     {Object{APIVersion: "apps/v1", Kind: "Deployment"}, oneContainer, "spec: {revisionHistoryLimit: 3, template: {spec: {hostNetwork: true, dnsPolicy: Default, containers: [{name: web, image: nginx, imagePullPolicy: Never, tty: true}]}}}", "", "spec.revisionHistoryLimit onlyLive\nspec.template.spec.containers[web].imagePullPolicy onlyLive\nspec.template.spec.containers[web].tty onlyLive\nspec.template.spec.dnsPolicy onlyLive\nspec.template.spec.hostNetwork onlyLive"},
	} {
		if got := moreIn(t, c.object, c.stated, c.live, c.applied, nil); got != c.want {
			t.Errorf("%s:\n%s", name, got)
		}
	}
}

type serverCase struct {
	object       Object
	stated, live string
}

// serverCases are objects of files, and what a server makes of each.
func serverCases() map[string]serverCase {
	const uid, token = "1b4e28ba-2fa1-11d2-883f-0016d3cca427", "{name: kube-api-access-abcde, projected: {defaultMode: 420, sources: [{serviceAccountToken: {path: token, expirationSeconds: 3607}}, {configMap: {name: kube-root-ca.crt, items: [{key: ca.crt, path: ca.crt}]}}, {downwardAPI: {items: [{path: namespace, fieldRef: {apiVersion: v1, fieldPath: metadata.namespace}}]}}]}}"
	const container = "{name: web, image: nginx, imagePullPolicy: Always, terminationMessagePath: /dev/termination-log, terminationMessagePolicy: File, resources: {limits: {cpu: '1', memory: 1Gi}, requests: {cpu: '1', memory: 1Gi}}, livenessProbe: {httpGet: {path: /, port: 80, scheme: HTTP}, timeoutSeconds: 1, periodSeconds: 10, successThreshold: 1, failureThreshold: 3}, env: [{name: A, valueFrom: {fieldRef: {apiVersion: v1, fieldPath: a}}}]"
	const asked = "{name: web, image: nginx, resources: {limits: {cpu: '1', memory: 1Gi}, requests: {cpu: '1'}}, livenessProbe: {httpGet: {port: 80}}, env: [{name: A, valueFrom: {fieldRef: {fieldPath: a}}}]}"
	const pod = "restartPolicy: Always, dnsPolicy: ClusterFirst, schedulerName: default-scheduler, terminationGracePeriodSeconds: 30, securityContext: {}, serviceAccountName: x, serviceAccount: x"
	return map[string]serverCase{
		"Pod": {Object{APIVersion: "v1", Kind: "Pod"}, "spec: {serviceAccountName: x, containers: [" + asked + "]}",
			"spec: {" + pod + ", nodeName: n, enableServiceLinks: true, priority: 0, preemptionPolicy: PreemptLowerPriority, tolerations: [{key: node.kubernetes.io/not-ready, operator: Exists, effect: NoExecute, tolerationSeconds: 300}], volumes: [" + token + "], containers: [" + container + ", volumeMounts: [{name: kube-api-access-abcde, mountPath: /var/run/secrets/kubernetes.io/serviceaccount, readOnly: true}]}]}"},
		"Deployment": {Object{APIVersion: "apps/v1", Kind: "Deployment"}, "spec: {template: {spec: {serviceAccountName: x, volumes: [{name: c, configMap: {name: c}}], containers: [" + asked + "]}}}",
			"spec: {replicas: 1, revisionHistoryLimit: 10, progressDeadlineSeconds: 600, strategy: {type: RollingUpdate, rollingUpdate: {maxSurge: 25%, maxUnavailable: 25%}}, template: {spec: {" + pod + ", volumes: [{name: c, configMap: {name: c, defaultMode: 420}}], containers: [" + container + "}]}}}"},
		"CronJob": {Object{APIVersion: "batch/v1", Kind: "CronJob"}, "spec: {jobTemplate: {spec: {template: {spec: {serviceAccountName: x, containers: [" + asked + "]}}}}}",
			"spec: {concurrencyPolicy: Allow, suspend: false, failedJobsHistoryLimit: 1, successfulJobsHistoryLimit: 3, jobTemplate: {metadata: {}, spec: {template: {metadata: {}, spec: {" + pod + ", containers: [" + container + "}]}}}}}"},
		"Job": {Object{APIVersion: "batch/v1", Kind: "Job", Name: "j"}, "spec: {podFailurePolicy: {rules: [{action: Ignore, onPodConditions: [{type: DisruptionTarget}]}]}, template: {metadata: {labels: {a: b}}}}",
			"metadata: {labels: {a: b, job-name: j}}\nspec: {backoffLimit: 6, completions: 1, parallelism: 1, completionMode: NonIndexed, suspend: false, manualSelector: false, podReplacementPolicy: Failed, selector: {matchLabels: {batch.kubernetes.io/controller-uid: " + uid + "}}, podFailurePolicy: {rules: [{action: Ignore, onPodConditions: [{type: DisruptionTarget, status: 'True'}]}]}, template: {metadata: {labels: {a: b, batch.kubernetes.io/controller-uid: " + uid + ", batch.kubernetes.io/job-name: j, controller-uid: " + uid + ", job-name: j}}}}"},
		"HorizontalPodAutoscaler": {Object{APIVersion: "autoscaling/v2", Kind: "HorizontalPodAutoscaler"}, "spec: {maxReplicas: 3, behavior: {scaleDown: {stabilizationWindowSeconds: 5, policies: [{type: Pods, value: 1, periodSeconds: 5}]}}}",
			"spec: {maxReplicas: 3, minReplicas: 1, metrics: [{type: Resource, resource: {name: cpu, target: {type: Utilization, averageUtilization: 80}}}], behavior: {scaleUp: {stabilizationWindowSeconds: 0, selectPolicy: Max, policies: [{type: Pods, value: 4, periodSeconds: 15}, {type: Percent, value: 100, periodSeconds: 15}]}, scaleDown: {selectPolicy: Max, stabilizationWindowSeconds: 5, policies: [{type: Pods, value: 1, periodSeconds: 5}]}}}"},
		"HorizontalPodAutoscaler v1":       {Object{APIVersion: "autoscaling/v1", Kind: "HorizontalPodAutoscaler"}, "spec: {maxReplicas: 3}", "metadata: {annotations: {autoscaling.alpha.kubernetes.io/conditions: x}}\nspec: {maxReplicas: 3, minReplicas: 1, targetCPUUtilizationPercentage: 80}"},
		"ReplicationController":            {Object{APIVersion: "v1", Kind: "ReplicationController"}, "spec: {template: {metadata: {labels: {a: b}}}}", "metadata: {labels: {a: b}}\nspec: {replicas: 1, selector: {a: b}, template: {metadata: {labels: {a: b}}}}"},
		"Service":                          {Object{APIVersion: "v1", Kind: "Service"}, "spec: {type: LoadBalancer, ports: [{port: 80}]}", "metadata: {finalizers: [service.kubernetes.io/load-balancer-cleanup]}\nspec: {type: LoadBalancer, clusterIP: 1.1.1.1, clusterIPs: [1.1.1.1], ipFamilies: [IPv4], ipFamilyPolicy: SingleStack, sessionAffinity: None, internalTrafficPolicy: Cluster, externalTrafficPolicy: Cluster, allocateLoadBalancerNodePorts: true, ports: [{port: 80, targetPort: 80, protocol: TCP, nodePort: 30000}]}"},
		"NetworkPolicy":                    {Object{APIVersion: "networking.k8s.io/v1", Kind: "NetworkPolicy"}, "spec: {podSelector: {}}", "spec: {podSelector: {}, policyTypes: [Ingress]}"},
		"NetworkPolicy out":                {Object{APIVersion: "networking.k8s.io/v1", Kind: "NetworkPolicy"}, "spec: {egress: [{}]}", "spec: {egress: [{}], policyTypes: [Ingress, Egress]}"},
		"a Pod in the network of its node": {Object{APIVersion: "v1", Kind: "Pod"}, "spec: {hostNetwork: true, priorityClassName: high, containers: [{name: a, ports: [{containerPort: 80}]}]}", "spec: {hostNetwork: true, priorityClassName: high, priority: 1000, containers: [{name: a, ports: [{containerPort: 80, hostPort: 80, protocol: TCP}]}]}"},
		"empty places": {Object{APIVersion: "apps/v1", Kind: "Deployment"}, "spec: {template: {spec: {volumes: [{name: h, hostPath: {path: /x}}], containers: [{name: a}]}}}",
			"metadata: {annotations: {}}\nspec: {template: {metadata: {creationTimestamp: null}, spec: {securityContext: {}, volumes: [{name: h, hostPath: {path: /x, type: ''}}], containers: [{name: a, resources: {}}]}}}"},
		"webhook":                            {Object{APIVersion: "admissionregistration.k8s.io/v1", Kind: "ValidatingWebhookConfiguration"}, "webhooks: [{name: a.test}]", "webhooks: [{name: a.test, failurePolicy: Fail, matchPolicy: Equivalent, timeoutSeconds: 10, namespaceSelector: {}, objectSelector: {}}]"},
		"StatefulSet without a service":      {Object{APIVersion: "apps/v1", Kind: "StatefulSet"}, "spec: {}", "spec: {serviceName: ''}"},
		"volume without a source":            {Object{APIVersion: "apps/v1", Kind: "Deployment"}, "spec: {template: {spec: {volumes: [{name: tmp}]}}}", "spec: {template: {spec: {volumes: [{name: tmp, emptyDir: {}}]}}}"},
		"disk of a node":                     {Object{APIVersion: "v1", Kind: "PersistentVolume"}, "spec: {hostPath: {path: /x}}", "spec: {hostPath: {path: /x, type: ''}}"},
		"probe by grpc":                      {Object{APIVersion: "v1", Kind: "Pod"}, "spec: {containers: [{name: a, startupProbe: {grpc: {port: 1}}}]}", "spec: {containers: [{name: a, startupProbe: {grpc: {port: 1, service: ''}}}]}"},
		"EndpointSlice":                      {Object{APIVersion: "discovery.k8s.io/v1", Kind: "EndpointSlice"}, "ports: [{port: 80}]", "ports: [{port: 80, name: '', protocol: TCP}]"},
		"Event":                              {Object{APIVersion: "v1", Kind: "Event"}, "reason: x", "{reason: x, reportingComponent: '', reportingInstance: '', source: {}}"},
		"binding of a policy":                {Object{APIVersion: "admissionregistration.k8s.io/v1", Kind: "MutatingAdmissionPolicyBinding"}, "spec: {matchResources: {resourceRules: [{resources: [pods]}]}}", "spec: {matchResources: {matchPolicy: Equivalent, namespaceSelector: {}, objectSelector: {}, resourceRules: [{resources: [pods], scope: '*'}]}}"},
		"scaling down":                       {Object{APIVersion: "autoscaling/v2", Kind: "HorizontalPodAutoscaler"}, "spec: {behavior: {scaleDown: {selectPolicy: Max}}}", "spec: {behavior: {scaleDown: {selectPolicy: Max, policies: [{type: Percent, value: 100, periodSeconds: 15}]}}}"},
		"VolumeAttributesClass":              {Object{APIVersion: "storage.k8s.io/v1", Kind: "VolumeAttributesClass"}, "driverName: x", "metadata: {finalizers: [kubernetes.io/vac-protection]}\ndriverName: x"},
		"Service whose files gave a port up": {Object{APIVersion: "v1", Kind: "Service"}, "spec: {type: NodePort, ports: [{port: 80}]}", "spec: {type: NodePort, ports: [{port: 80, protocol: TCP, nodePort: 30080}]}"},
		"Service without a selector":         {Object{APIVersion: "v1", Kind: "Service"}, "spec: {clusterIP: None}", "spec: {type: ClusterIP, clusterIP: None, clusterIPs: [None], ipFamilies: [IPv4, IPv6], ipFamilyPolicy: RequireDualStack, sessionAffinity: None, internalTrafficPolicy: Cluster}"},
		"Secret of an account": {Object{APIVersion: "v1", Kind: "Secret"}, "type: kubernetes.io/service-account-token\nmetadata: {annotations: {kubernetes.io/service-account.name: x}}",
			"type: kubernetes.io/service-account-token\nmetadata: {annotations: {kubernetes.io/service-account.name: x, kubernetes.io/service-account.uid: " + uid + "}}\ndata: {token: a, namespace: b, ca.crt: c}"},
		"Secret":                {Object{APIVersion: "v1", Kind: "Secret"}, "data: {a: YQ==}", "type: Opaque\ndata: {a: YQ==}"},
		"Namespace":             {Object{APIVersion: "v1", Kind: "Namespace", Name: "ns"}, "{}", "metadata: {labels: {kubernetes.io/metadata.name: ns}}\nspec: {finalizers: [kubernetes]}"},
		"PersistentVolume":      {Object{APIVersion: "v1", Kind: "PersistentVolume"}, "spec: {iscsi: {lun: 0}}", "metadata: {finalizers: [kubernetes.io/pv-protection], annotations: {pv.kubernetes.io/bound-by-controller: 'yes'}}\nspec: {claimRef: {name: x}, persistentVolumeReclaimPolicy: Retain, volumeMode: Filesystem, iscsi: {lun: 0, iscsiInterface: default}}"},
		"PersistentVolumeClaim": {Object{APIVersion: "v1", Kind: "PersistentVolumeClaim"}, "spec: {}", "metadata: {finalizers: [kubernetes.io/pvc-protection], annotations: {pv.kubernetes.io/bind-completed: 'yes', volume.kubernetes.io/storage-provisioner: x}}\nspec: {volumeMode: Filesystem, volumeName: v, storageClassName: s}"},
		"StatefulSet": {Object{APIVersion: "apps/v1", Kind: "StatefulSet"}, "spec: {volumeClaimTemplates: [{metadata: {name: d}, spec: {}}]}",
			"spec: {replicas: 1, revisionHistoryLimit: 10, podManagementPolicy: OrderedReady, persistentVolumeClaimRetentionPolicy: {whenDeleted: Retain, whenScaled: Retain}, updateStrategy: {type: RollingUpdate, rollingUpdate: {partition: 0}}, volumeClaimTemplates: [{apiVersion: v1, kind: PersistentVolumeClaim, metadata: {name: d}, spec: {volumeMode: Filesystem}, status: {phase: Pending}}]}"},
		"CSIDriver":                 {Object{APIVersion: "storage.k8s.io/v1", Kind: "CSIDriver"}, "spec: {}", "spec: {attachRequired: true, fsGroupPolicy: ReadWriteOnceWithFSType, podInfoOnMount: false, requiresRepublish: false, seLinuxMount: false, storageCapacity: false, volumeLifecycleModes: [Persistent]}"},
		"ValidatingAdmissionPolicy": {Object{APIVersion: "admissionregistration.k8s.io/v1", Kind: "ValidatingAdmissionPolicy"}, "spec: {matchConstraints: {resourceRules: [{resources: [pods]}]}}", "spec: {failurePolicy: Fail, matchConstraints: {matchPolicy: Equivalent, namespaceSelector: {}, objectSelector: {}, resourceRules: [{resources: [pods], scope: '*'}]}}"},
		"ResourceClaimTemplate":     {Object{APIVersion: "resource.k8s.io/v1", Kind: "ResourceClaimTemplate"}, "spec: {spec: {devices: {requests: [{name: a, exactly: {deviceClassName: x}}]}}}", "spec: {spec: {devices: {requests: [{name: a, exactly: {deviceClassName: x, allocationMode: ExactCount, count: 1}}]}}}"},
		"CustomResourceDefinition":  {Object{APIVersion: "apiextensions.k8s.io/v1", Kind: "CustomResourceDefinition"}, "spec: {names: {kind: Thing, plural: things}}", "spec: {conversion: {strategy: None}, names: {kind: Thing, plural: things, listKind: ThingList, singular: thing}}"},
		"marks of a tool":           {Object{APIVersion: "v1", Kind: "ConfigMap"}, "{}", "metadata: {labels: {kustomize.toolkit.fluxcd.io/name: a, kustomize.toolkit.fluxcd.io/namespace: b}, annotations: {argocd.argoproj.io/tracking-id: x}}"},
	}
}

func TestWhatTheServerWritesIsNotSaid(t *testing.T) {
	for name, c := range serverCases() {
		if got := moreIn(t, c.object, c.stated, c.live, c.live, nil); got != "" {
			t.Errorf("%s:\n%s", name, got)
		}
		// The text of the object without its defaults is what the files say, but for what the server or a tool chose. That stays to be read.
		stated := named(yamlOf(t, c.stated))
		got, left := WithoutDefaults(c.object, stated, Own(named(yamlOf(t, c.live))), nil)
		if chosen := choices[name]; chosen == "" && (!reflect.DeepEqual(got, stated) || left == 0) || chosen != "" && !strings.Contains(asText(t, got), chosen) {
			t.Errorf("%s, %d left out:\n%v\n%v", name, left, got, stated)
		}
	}
}

func TestADefaultOfAnOwnKindIsKnownByItsSchema(t *testing.T) {
	thing := Object{APIVersion: "x.test/v1", Kind: "Thing"}
	defaults := func(path []string, value any) bool {
		return map[string]string{"spec.color": "red", "spec.parts.[].size": "3"}[strings.Join(path, ".")] == plainText(value)
	}
	const stated = "spec: {parts: [{name: a}]}"
	if got := moreIn(t, thing, stated, "spec: {color: red, parts: [{name: a, size: 3}]}", "", defaults); got != "" {
		t.Error(got)
	}
	if got := moreIn(t, thing, stated, "spec: {color: blue, parts: [{name: a}]}", "", defaults); got != "spec.color onlyLive" {
		t.Error(got)
	}
	if got := moreIn(t, thing, stated, "spec: {color: red, parts: [{name: a}]}", "", nil); got != "spec.color onlyLive" {
		t.Error(got)
	}
}

// kubectl takes a key out of stringData, which the server does not keep. The key in data stays.
func TestAKeyOfStringDataStays(t *testing.T) {
	applied := LastApplied(map[string]any{"metadata": map[string]any{"annotations": map[string]any{
		"kubectl.kubernetes.io/last-applied-configuration": `{"apiVersion":"v1","kind":"Secret","stringData":{"y":"a","z":"a"},"data":{"x":"YQ==","z":"YQ=="}}`,
	}}})
	left := 10
	list := NewThreeList(10, &left)
	Masker{}.CompareMore(&list, Object{APIVersion: "v1", Kind: "Secret"}, map[string]any{}, map[string]any{"data": map[string]any{"x": "YQ==", "y": "YQ==", "z": "YQ=="}}, applied, nil, nil)
	var got []string
	for _, f := range list.Fields {
		got = append(got, f.Path+" "+f.Change)
	}
	if strings.Join(got, ", ") != "data.x goes, data.y kept, data.z goes" {
		t.Error(got)
	}
}

// choices are what stays in the text of those kinds where the server, a controller or a tool chose something.
var choices = map[string]string{
	"Pod": "nodeName", "Job": "controller-uid", "HorizontalPodAutoscaler v1": "conditions", "Service": "nodePort", "Service without a selector": "ipFamilies", "Service whose files gave a port up": "nodePort", "Secret of an account": "token",
	"Namespace": "finalizers", "PersistentVolume": "claimRef", "PersistentVolumeClaim": "storageClassName", "marks of a tool": "tracking-id", "VolumeAttributesClass": "vac-protection", "a Pod in the network of its node": "1000",
}
