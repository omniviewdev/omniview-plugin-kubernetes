package changetest

// Case is an object of files, and what a cluster has of it, as YAML.
type Case struct {
	APIVersion, Kind, Name string
	Stated, Live           string
}

// ServerCases are objects of files, and what a server makes of each.
func ServerCases() map[string]Case {
	const uid, token = "1b4e28ba-2fa1-11d2-883f-0016d3cca427", "{name: kube-api-access-abcde, projected: {defaultMode: 420, sources: [{serviceAccountToken: {path: token, expirationSeconds: 3607}}, {configMap: {name: kube-root-ca.crt, items: [{key: ca.crt, path: ca.crt}]}}, {downwardAPI: {items: [{path: namespace, fieldRef: {apiVersion: v1, fieldPath: metadata.namespace}}]}}]}}"
	const container = "{name: web, image: nginx, imagePullPolicy: Always, terminationMessagePath: /dev/termination-log, terminationMessagePolicy: File, resources: {limits: {cpu: '1', memory: 1Gi}, requests: {cpu: '1', memory: 1Gi}}, livenessProbe: {httpGet: {path: /, port: 80, scheme: HTTP}, timeoutSeconds: 1, periodSeconds: 10, successThreshold: 1, failureThreshold: 3}, env: [{name: A, valueFrom: {fieldRef: {apiVersion: v1, fieldPath: a}}}]"
	const asked = "{name: web, image: nginx, resources: {limits: {cpu: '1', memory: 1Gi}, requests: {cpu: '1'}}, livenessProbe: {httpGet: {port: 80}}, env: [{name: A, valueFrom: {fieldRef: {fieldPath: a}}}]}"
	const pod = "restartPolicy: Always, dnsPolicy: ClusterFirst, schedulerName: default-scheduler, terminationGracePeriodSeconds: 30, securityContext: {}, serviceAccountName: x, serviceAccount: x"
	return map[string]Case{
		"Pod": {"v1", "Pod", "it", "spec: {serviceAccountName: x, containers: [" + asked + "]}",
			"spec: {" + pod + ", nodeName: n, enableServiceLinks: true, priority: 0, preemptionPolicy: PreemptLowerPriority, tolerations: [{key: node.kubernetes.io/not-ready, operator: Exists, effect: NoExecute, tolerationSeconds: 300}], volumes: [" + token + "], containers: [" + container + ", volumeMounts: [{name: kube-api-access-abcde, mountPath: /var/run/secrets/kubernetes.io/serviceaccount, readOnly: true}]}]}"},
		"Deployment": {"apps/v1", "Deployment", "it", "spec: {template: {spec: {serviceAccountName: x, volumes: [{name: c, configMap: {name: c}}], containers: [" + asked + "]}}}",
			"spec: {replicas: 1, revisionHistoryLimit: 10, progressDeadlineSeconds: 600, strategy: {type: RollingUpdate, rollingUpdate: {maxSurge: 25%, maxUnavailable: 25%}}, template: {spec: {" + pod + ", volumes: [{name: c, configMap: {name: c, defaultMode: 420}}], containers: [" + container + "}]}}}"},
		"CronJob": {"batch/v1", "CronJob", "it", "spec: {jobTemplate: {spec: {template: {spec: {serviceAccountName: x, containers: [" + asked + "]}}}}}",
			"spec: {concurrencyPolicy: Allow, suspend: false, failedJobsHistoryLimit: 1, successfulJobsHistoryLimit: 3, jobTemplate: {metadata: {}, spec: {template: {metadata: {}, spec: {" + pod + ", containers: [" + container + "}]}}}}}"},
		"Job": {"batch/v1", "Job", "j", "spec: {podFailurePolicy: {rules: [{action: Ignore, onPodConditions: [{type: DisruptionTarget}]}]}, template: {metadata: {labels: {a: b}}}}",
			"metadata: {labels: {a: b, job-name: j}}\nspec: {backoffLimit: 6, completions: 1, parallelism: 1, completionMode: NonIndexed, suspend: false, manualSelector: false, podReplacementPolicy: Failed, selector: {matchLabels: {batch.kubernetes.io/controller-uid: " + uid + "}}, podFailurePolicy: {rules: [{action: Ignore, onPodConditions: [{type: DisruptionTarget, status: 'True'}]}]}, template: {metadata: {labels: {a: b, batch.kubernetes.io/controller-uid: " + uid + ", batch.kubernetes.io/job-name: j, controller-uid: " + uid + ", job-name: j}}}}"},
		"HorizontalPodAutoscaler": {"autoscaling/v2", "HorizontalPodAutoscaler", "it", "spec: {maxReplicas: 3, behavior: {scaleDown: {stabilizationWindowSeconds: 5, policies: [{type: Pods, value: 1, periodSeconds: 5}]}}}",
			"spec: {maxReplicas: 3, minReplicas: 1, metrics: [{type: Resource, resource: {name: cpu, target: {type: Utilization, averageUtilization: 80}}}], behavior: {scaleUp: {stabilizationWindowSeconds: 0, selectPolicy: Max, policies: [{type: Pods, value: 4, periodSeconds: 15}, {type: Percent, value: 100, periodSeconds: 15}]}, scaleDown: {selectPolicy: Max, stabilizationWindowSeconds: 5, policies: [{type: Pods, value: 1, periodSeconds: 5}]}}}"},
		"HorizontalPodAutoscaler v1":       {"autoscaling/v1", "HorizontalPodAutoscaler", "it", "spec: {maxReplicas: 3}", "metadata: {annotations: {autoscaling.alpha.kubernetes.io/conditions: x}}\nspec: {maxReplicas: 3, minReplicas: 1, targetCPUUtilizationPercentage: 80}"},
		"ReplicationController":            {"v1", "ReplicationController", "it", "spec: {template: {metadata: {labels: {a: b}}}}", "metadata: {labels: {a: b}}\nspec: {replicas: 1, selector: {a: b}, template: {metadata: {labels: {a: b}}}}"},
		"Service":                          {"v1", "Service", "it", "spec: {type: LoadBalancer, ports: [{port: 80}]}", "metadata: {finalizers: [service.kubernetes.io/load-balancer-cleanup]}\nspec: {type: LoadBalancer, clusterIP: 1.1.1.1, clusterIPs: [1.1.1.1], ipFamilies: [IPv4], ipFamilyPolicy: SingleStack, sessionAffinity: None, internalTrafficPolicy: Cluster, externalTrafficPolicy: Cluster, allocateLoadBalancerNodePorts: true, ports: [{port: 80, targetPort: 80, protocol: TCP, nodePort: 30000}]}"},
		"NetworkPolicy":                    {"networking.k8s.io/v1", "NetworkPolicy", "it", "spec: {podSelector: {}}", "spec: {podSelector: {}, policyTypes: [Ingress]}"},
		"NetworkPolicy out":                {"networking.k8s.io/v1", "NetworkPolicy", "it", "spec: {egress: [{}]}", "spec: {egress: [{}], policyTypes: [Ingress, Egress]}"},
		"a Pod in the network of its node": {"v1", "Pod", "it", "spec: {hostNetwork: true, priorityClassName: high, containers: [{name: a, ports: [{containerPort: 80}]}]}", "spec: {hostNetwork: true, priorityClassName: high, priority: 1000, containers: [{name: a, ports: [{containerPort: 80, hostPort: 80, protocol: TCP}]}]}"},
		"empty places": {"apps/v1", "Deployment", "it", "spec: {template: {spec: {volumes: [{name: h, hostPath: {path: /x}}], containers: [{name: a}]}}}",
			"metadata: {annotations: {}}\nspec: {template: {metadata: {creationTimestamp: null}, spec: {securityContext: {}, volumes: [{name: h, hostPath: {path: /x, type: ''}}], containers: [{name: a, resources: {}}]}}}"},
		"webhook":                       {"admissionregistration.k8s.io/v1", "ValidatingWebhookConfiguration", "it", "webhooks: [{name: a.test}]", "webhooks: [{name: a.test, failurePolicy: Fail, matchPolicy: Equivalent, timeoutSeconds: 10, namespaceSelector: {}, objectSelector: {}}]"},
		"StatefulSet without a service": {"apps/v1", "StatefulSet", "it", "spec: {}", "spec: {serviceName: ''}"},
		"volume without a source":       {"apps/v1", "Deployment", "it", "spec: {template: {spec: {volumes: [{name: tmp}]}}}", "spec: {template: {spec: {volumes: [{name: tmp, emptyDir: {}}]}}}"},
		"disk of a node":                {"v1", "PersistentVolume", "it", "spec: {hostPath: {path: /x}}", "spec: {hostPath: {path: /x, type: ''}}"},
		"probe by grpc":                 {"v1", "Pod", "it", "spec: {containers: [{name: a, startupProbe: {grpc: {port: 1}}}]}", "spec: {containers: [{name: a, startupProbe: {grpc: {port: 1, service: ''}}}]}"},
		"EndpointSlice":                 {"discovery.k8s.io/v1", "EndpointSlice", "it", "ports: [{port: 80}]", "ports: [{port: 80, name: '', protocol: TCP}]"},
		"Event":                         {"v1", "Event", "it", "reason: x", "{reason: x, reportingComponent: '', reportingInstance: '', source: {}}"},
		"binding of a policy":           {"admissionregistration.k8s.io/v1", "MutatingAdmissionPolicyBinding", "it", "spec: {matchResources: {resourceRules: [{resources: [pods]}]}}", "spec: {matchResources: {matchPolicy: Equivalent, namespaceSelector: {}, objectSelector: {}, resourceRules: [{resources: [pods], scope: '*'}]}}"},
		"rules that are gathered": {"rbac.authorization.k8s.io/v1", "ClusterRole", "it", "{aggregationRule: {clusterRoleSelectors: [{matchLabels: {a: b}}]}, rules: []}",
			"{aggregationRule: {clusterRoleSelectors: [{matchLabels: {a: b}}]}, rules: [{apiGroups: [''], resources: [pods], verbs: [get]}]}"},
		"a role of nothing":                  {"rbac.authorization.k8s.io/v1", "ClusterRole", "it", "rules: []", "rules: null"},
		"scaling down":                       {"autoscaling/v2", "HorizontalPodAutoscaler", "it", "spec: {behavior: {scaleDown: {selectPolicy: Max}}}", "spec: {behavior: {scaleDown: {selectPolicy: Max, policies: [{type: Percent, value: 100, periodSeconds: 15}]}}}"},
		"VolumeAttributesClass":              {"storage.k8s.io/v1", "VolumeAttributesClass", "it", "driverName: x", "metadata: {finalizers: [kubernetes.io/vac-protection]}\ndriverName: x"},
		"Service whose files gave a port up": {"v1", "Service", "it", "spec: {type: NodePort, ports: [{port: 80}]}", "spec: {type: NodePort, ports: [{port: 80, protocol: TCP, nodePort: 30080}]}"},
		"Service without a selector":         {"v1", "Service", "it", "spec: {clusterIP: None}", "spec: {type: ClusterIP, clusterIP: None, clusterIPs: [None], ipFamilies: [IPv4, IPv6], ipFamilyPolicy: RequireDualStack, sessionAffinity: None, internalTrafficPolicy: Cluster}"},
		"Secret of an account": {"v1", "Secret", "it", "type: kubernetes.io/service-account-token\nmetadata: {annotations: {kubernetes.io/service-account.name: x}}",
			"type: kubernetes.io/service-account-token\nmetadata: {annotations: {kubernetes.io/service-account.name: x, kubernetes.io/service-account.uid: " + uid + "}}\ndata: {token: a, namespace: b, ca.crt: c}"},
		"Secret":                {"v1", "Secret", "it", "data: {a: YQ==}", "type: Opaque\ndata: {a: YQ==}"},
		"Namespace":             {"v1", "Namespace", "ns", "{}", "metadata: {labels: {kubernetes.io/metadata.name: ns}}\nspec: {finalizers: [kubernetes]}"},
		"PersistentVolume":      {"v1", "PersistentVolume", "it", "spec: {iscsi: {lun: 0}}", "metadata: {finalizers: [kubernetes.io/pv-protection], annotations: {pv.kubernetes.io/bound-by-controller: 'yes'}}\nspec: {claimRef: {name: x}, persistentVolumeReclaimPolicy: Retain, volumeMode: Filesystem, iscsi: {lun: 0, iscsiInterface: default}}"},
		"PersistentVolumeClaim": {"v1", "PersistentVolumeClaim", "it", "spec: {}", "metadata: {finalizers: [kubernetes.io/pvc-protection], annotations: {pv.kubernetes.io/bind-completed: 'yes', volume.kubernetes.io/storage-provisioner: x}}\nspec: {volumeMode: Filesystem, volumeName: v, storageClassName: s}"},
		"StatefulSet": {"apps/v1", "StatefulSet", "it", "spec: {volumeClaimTemplates: [{metadata: {name: d}, spec: {}}]}",
			"spec: {replicas: 1, revisionHistoryLimit: 10, podManagementPolicy: OrderedReady, persistentVolumeClaimRetentionPolicy: {whenDeleted: Retain, whenScaled: Retain}, updateStrategy: {type: RollingUpdate, rollingUpdate: {partition: 0}}, volumeClaimTemplates: [{apiVersion: v1, kind: PersistentVolumeClaim, metadata: {name: d}, spec: {volumeMode: Filesystem}, status: {phase: Pending}}]}"},
		"CSIDriver":                 {"storage.k8s.io/v1", "CSIDriver", "it", "spec: {}", "spec: {attachRequired: true, fsGroupPolicy: ReadWriteOnceWithFSType, podInfoOnMount: false, requiresRepublish: false, seLinuxMount: false, storageCapacity: false, volumeLifecycleModes: [Persistent]}"},
		"ValidatingAdmissionPolicy": {"admissionregistration.k8s.io/v1", "ValidatingAdmissionPolicy", "it", "spec: {matchConstraints: {resourceRules: [{resources: [pods]}]}}", "spec: {failurePolicy: Fail, matchConstraints: {matchPolicy: Equivalent, namespaceSelector: {}, objectSelector: {}, resourceRules: [{resources: [pods], scope: '*'}]}}"},
		"ResourceClaimTemplate":     {"resource.k8s.io/v1", "ResourceClaimTemplate", "it", "spec: {spec: {devices: {requests: [{name: a, exactly: {deviceClassName: x}}]}}}", "spec: {spec: {devices: {requests: [{name: a, exactly: {deviceClassName: x, allocationMode: ExactCount, count: 1}}]}}}"},
		"CustomResourceDefinition":  {"apiextensions.k8s.io/v1", "CustomResourceDefinition", "it", "spec: {names: {kind: Thing, plural: things}}", "spec: {conversion: {strategy: None}, names: {kind: Thing, plural: things, listKind: ThingList, singular: thing}}"},
		"marks of a tool":           {"v1", "ConfigMap", "it", "{}", "metadata: {labels: {kustomize.toolkit.fluxcd.io/name: a, kustomize.toolkit.fluxcd.io/namespace: b}, annotations: {argocd.argoproj.io/tracking-id: x}}"},
	}
}
