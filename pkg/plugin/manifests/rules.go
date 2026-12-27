package manifests

import (
	"encoding/json"
	"regexp"
	"strings"
)

// rule says what one place of an object holds. A place without a rule is never told, and one with
// an empty rule is told by its name alone.
type rule struct {
	show   func(any) (string, bool)
	fields map[string]*rule
	items  *rule
	// free says that the names of the members are chosen by the template: they are told if tellable.
	free bool
	// keys identify an item of a list, as Kubernetes merges it. The default is its name.
	keys []string
	// rest is the rule of the members that have none of their own. Their names do not come from here, so a Masker looks at each.
	rest *rule
}

func (r *rule) field(name string) *rule {
	if r == nil {
		return nil
	}
	return r.fields[name]
}

func (r *rule) item() *rule {
	if r == nil {
		return nil
	}
	return r.items
}

// known says that the rule describes what is inside of a value.
func (r *rule) known() bool { return r.fields != nil || r.items != nil || r.free }

// hasGroups says that the items of a list can be groups, which are told field by field.
func (r *rule) hasGroups() bool {
	return r.items != nil && (r.items.show == nil || r.items.rest != nil)
}

// names answers whether the name of a member is told.
func (r *rule) names(name string) bool {
	if _, ok := r.fields[name]; ok {
		return true
	}
	return r.free && Tellable(name)
}

type fields = map[string]*rule

// untold is a field of the Kubernetes API that can hold any text.
var untold = &rule{}

// also names more fields of the API whose values are not told.
func (r *rule) also(names string) *rule {
	for name := range strings.FieldsSeq(names) {
		r.fields[name] = untold
	}
	return r
}

func chosenNames(f fields) *rule { return &rule{fields: f, free: true} }

func object(f fields) *rule                      { return &rule{fields: f} }
func listed(item *rule, keys ...string) *rule    { return &rule{items: item, keys: keys} }
func shaped(show func(any) (string, bool)) *rule { return &rule{show: show} }

func matching(pattern string, limit int) *rule {
	shape := regexp.MustCompile(`^(?:` + pattern + `)$`)
	return shaped(func(value any) (string, bool) {
		var text string
		switch v := value.(type) {
		case string:
			text = v
		case json.Number:
			text = v.String()
		default:
			return "", false
		}
		return text, len(text) <= limit && shape.MatchString(text)
	})
}

func anyOf(list string) *rule {
	known := make(map[string]bool)
	for _, word := range strings.Fields(list) {
		known[word] = true
	}
	return shaped(func(value any) (string, bool) {
		text, ok := value.(string)
		if !ok {
			return "", false
		}
		for word := range strings.SplitSeq(text, ",") {
			if !known[strings.TrimSpace(word)] {
				return "", false
			}
		}
		return text, true
	})
}

const (
	dnsLabel  = `[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?`
	dnsName   = dnsLabel + `(?:\.` + dnsLabel + `)*`
	imageTag  = `[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}`
	imagePath = `[A-Za-z0-9][A-Za-z0-9._-]*(?::[0-9]{1,5})?(?:/[a-z0-9][a-z0-9._-]*)*`
	cronPart  = `(?:[0-9*/,-]|JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC|SUN|MON|TUE|WED|THU|FRI|SAT){1,40}`
)

var (
	// chosen is a name such as that of a variable, or a mount path.
	chosen = shaped(func(value any) (string, bool) {
		text, ok := value.(string)
		return text, ok && Tellable(text)
	})
	// given is what the request already names.
	given = shaped(func(value any) (string, bool) {
		text := textOf(value)
		return text, text != "" && len(text) <= MaxText
	})
	truthRule = shaped(func(value any) (string, bool) {
		v, ok := value.(bool)
		if v {
			return "true", ok
		}
		return "false", ok
	})
	countRule = shaped(func(value any) (string, bool) {
		v, ok := value.(json.Number)
		if !ok {
			return "", false
		}
		_, err := v.Int64()
		return v.String(), err == nil
	})
	shareRule    = matching(`[0-9]{1,6}%?`, 8)
	portRule     = matching(`[0-9]{1,5}|[a-z0-9](?:[a-z0-9-]{0,13}[a-z0-9])?`, 15)
	quantityRule = matching(`[0-9]{1,15}(?:\.[0-9]{1,6})?(?:m|k|M|G|T|P|E|Ki|Mi|Gi|Ti|Pi|Ei)?`, 24)
	imageRule    = matching(imagePath+`(?::`+imageTag+`)?(?:@sha256:[a-f0-9]{64})?`, 2*maxName)
	nameRule     = matching(dnsName, maxName)
	labelRule    = matching(`[A-Za-z0-9](?:[A-Za-z0-9._+-]{0,61}[A-Za-z0-9])?`, 63)
	weightRule   = matching(`-?[0-9]{1,6}`, 7)
	scheduleRule = matching(`@(?:yearly|annually|monthly|weekly|daily|midnight|hourly)|`+cronPart+`(?: `+cronPart+`){4}`, 210)
	identityRule = matching(`[A-Za-z0-9](?:[A-Za-z0-9./:_-]*[A-Za-z0-9])?`, MaxText)

	policyRule   = anyOf("Always IfNotPresent Never OnFailure Default ClusterFirst ClusterFirstWithHostNet None")
	protocolRule = anyOf("TCP UDP SCTP HTTP HTTPS")
	strategyRule = anyOf("RollingUpdate Recreate OnDelete OrderedReady Parallel Allow Forbid Replace NonIndexed Indexed")
)

// plainRule is a value that no secret can be read from, in a kind whose fields nobody listed here: a number, a switch, or nothing. A text
// is never told. Whoever made the kind chose the names of its fields, so none of them says that a text is harmless.
var plainRule = shaped(func(value any) (string, bool) {
	switch v := value.(type) {
	case map[string]any:
		return "{}", len(v) == 0
	case []any:
		if len(v) == 0 {
			return "[]", true
		}
		texts := make([]string, len(v))
		for i, item := range v {
			text, ok := onePlain(item)
			if !ok {
				return "", false
			}
			texts[i] = text
		}
		text := strings.Join(texts, ", ")
		return text, len(text) <= 2*maxName
	}
	return onePlain(value)
})

func onePlain(value any) (string, bool) {
	switch v := value.(type) {
	case nil:
		return "null", true
	case bool, json.Number:
		return plainText(v), true
	case string:
		return `""`, v == ""
	}
	return "", false
}

var (
	// openRule is what lies in a kind whose fields nobody listed here: one that a project made, or one of the rare ones of Kubernetes.
	openRule = &rule{show: plainRule.show, free: true}
	// refRule is a group there that says which object is meant, or a list of them.
	refRule = &rule{show: plainRule.show, free: true, rest: openRule, fields: fields{
		"name": nameRule, "namespace": nameRule, "kind": matching(`[A-Z][A-Za-z0-9]{0,62}`, 63), "apiVersion": matching(`(?:`+dnsName+`/)?v[0-9]{1,3}(?:(?:alpha|beta)[0-9]{1,3})?`, maxName),
	}}
	refName = regexp.MustCompile(`(?:^r|R)ef(?:s|erences?)?$`)
)

func init() {
	openRule.items, openRule.rest = openRule, openRule
	refRule.items = refRule
}

// closedNames are fields of such a kind that hold settings, where even a number can be a secret.
var closedNames = strings.Fields("data stringdata binarydata annotations env args value values config auth environment envvars extraenv settings options parameters")

// besideSecret is a group of such a kind whose own name speaks of a secret, such as a pair of a name and a text.
var besideSecret = &rule{free: true, fields: fields{"name": openRule, "key": openRule}, rest: untold}

// Labels that Helm and Kubernetes define. The value of any other label is text of the template.
var labelsRule = chosenNames(fields{
	"app.kubernetes.io/name": labelRule, "app.kubernetes.io/instance": labelRule, "app.kubernetes.io/version": labelRule, "app.kubernetes.io/component": labelRule,
	"app.kubernetes.io/part-of": labelRule, "app.kubernetes.io/managed-by": labelRule, "helm.sh/chart": labelRule,
})

// ownLabels are those of a kind that is not listed. There a chart can put a value even into a standard one.
var ownLabels = chosenNames(nil)

// innerLabels are those that lie deeper in such a kind. What they are for nobody knows, so none is told.
var innerLabels = chosenNames(nil)

var metadataRule = object(fields{
	"name": nameRule, "namespace": nameRule, "labels": labelsRule,
	"annotations": chosenNames(fields{
		"helm.sh/hook":               anyOf("pre-install post-install pre-delete post-delete pre-upgrade post-upgrade pre-rollback post-rollback test"),
		"helm.sh/hook-delete-policy": anyOf("before-hook-creation hook-succeeded hook-failed"),
		"helm.sh/hook-weight":        weightRule,
		"helm.sh/resource-policy":    anyOf("keep"),
	}),
})

var (
	amountsRule   = object(fields{"cpu": quantityRule, "memory": quantityRule, "ephemeral-storage": quantityRule, "storage": quantityRule})
	resourcesRule = object(fields{"limits": amountsRule, "requests": amountsRule})
	keyRef        = object(fields{"name": nameRule, "key": chosen, "optional": truthRule})
	probeRule     = object(fields{
		"initialDelaySeconds": countRule, "periodSeconds": countRule, "timeoutSeconds": countRule, "successThreshold": countRule, "failureThreshold": countRule, "terminationGracePeriodSeconds": countRule,
		"httpGet": object(fields{"port": portRule, "scheme": protocolRule}).also("path host httpHeaders"), "tcpSocket": object(fields{"port": portRule}), "grpc": object(fields{"port": portRule}),
	}).also("exec")
	securityRule = object(fields{
		"runAsNonRoot": truthRule, "privileged": truthRule, "readOnlyRootFilesystem": truthRule, "allowPrivilegeEscalation": truthRule, "runAsUser": countRule, "runAsGroup": countRule, "fsGroup": countRule,
	}).also("capabilities seccompProfile seLinuxOptions supplementalGroups sysctls fsGroupChangePolicy")
	containerRule = object(fields{
		"name": nameRule, "image": imageRule, "imagePullPolicy": policyRule, "resources": resourcesRule, "securityContext": securityRule,
		"livenessProbe": probeRule, "readinessProbe": probeRule, "startupProbe": probeRule,
		"ports":        listed(object(fields{"containerPort": countRule, "hostPort": countRule, "protocol": protocolRule, "name": portRule}), "containerPort", "protocol"),
		"env":          listed(object(fields{"name": chosen, "valueFrom": object(fields{"configMapKeyRef": keyRef, "secretKeyRef": keyRef}).also("fieldRef resourceFieldRef")}).also("value")),
		"envFrom":      listed(object(fields{"configMapRef": keyRef, "secretRef": keyRef})),
		"volumeMounts": listed(object(fields{"name": nameRule, "readOnly": truthRule, "mountPath": chosen}), "mountPath"),
	}).also("command args workingDir lifecycle terminationMessagePath terminationMessagePolicy volumeDevices resizePolicy stdin tty")
	podSpec = object(fields{
		"containers": listed(containerRule), "initContainers": listed(containerRule), "securityContext": securityRule, "serviceAccountName": nameRule, "priorityClassName": nameRule,
		"restartPolicy": policyRule, "dnsPolicy": policyRule, "terminationGracePeriodSeconds": countRule, "hostNetwork": truthRule, "hostPID": truthRule, "hostIPC": truthRule,
		"automountServiceAccountToken": truthRule, "imagePullSecrets": listed(object(fields{"name": nameRule})),
		"volumes": listed(object(fields{
			"name": nameRule, "configMap": object(fields{"name": nameRule, "optional": truthRule}), "secret": object(fields{"secretName": nameRule, "optional": truthRule}),
			"persistentVolumeClaim": object(fields{"claimName": nameRule, "readOnly": truthRule}),
		})),
	}).also("nodeSelector tolerations affinity topologySpreadConstraints hostAliases hostname subdomain schedulerName runtimeClassName dnsConfig nodeName priority shareProcessNamespace")
	podTemplate = object(fields{"metadata": metadataRule, "spec": podSpec})
	rollingRule = object(fields{"maxSurge": shareRule, "maxUnavailable": shareRule, "partition": countRule})
	claimRule   = object(fields{
		"accessModes": listed(anyOf("ReadWriteOnce ReadOnlyMany ReadWriteMany ReadWriteOncePod")), "volumeMode": anyOf("Filesystem Block"),
		"storageClassName": nameRule, "resources": resourcesRule,
	})
	jobSpec = fields{
		"template": podTemplate, "backoffLimit": countRule, "completions": countRule, "parallelism": countRule, "activeDeadlineSeconds": countRule,
		"ttlSecondsAfterFinished": countRule, "suspend": truthRule, "completionMode": strategyRule,
	}
	workloadRule = object(fields{
		"template": podTemplate, "selector": object(fields{"matchLabels": labelsRule}).also("matchExpressions"), "replicas": countRule, "minReadySeconds": countRule, "revisionHistoryLimit": countRule, "progressDeadlineSeconds": countRule, "paused": truthRule,
		"strategy": object(fields{"type": strategyRule, "rollingUpdate": rollingRule}), "updateStrategy": object(fields{"type": strategyRule, "rollingUpdate": rollingRule}),
		"podManagementPolicy": strategyRule, "serviceName": nameRule, "volumeClaimTemplates": listed(object(fields{"metadata": metadataRule, "spec": claimRule})),
	})
)

// Who has which rights is said in full: the names of users and groups can be anything, and none is a secret.
var (
	rightText = shaped(func(value any) (string, bool) {
		text, ok := value.(string)
		if ok && text == "" {
			return `""`, true // The first group of the API.
		}
		return text, ok && len(text) <= maxName && rightShape.MatchString(text)
	})
	rightShape    = regexp.MustCompile(`^[A-Za-z0-9 ./:@_*+=,|#~-]+$`)
	rightTexts    = listed(rightText)
	rightsRule    = listed(object(fields{"apiGroups": rightTexts, "resources": rightTexts, "verbs": rightTexts, "resourceNames": rightTexts, "nonResourceURLs": rightTexts}))
	bindingFields = fields{
		"roleRef":  object(fields{"apiGroup": rightText, "kind": rightText, "name": rightText}),
		"subjects": listed(object(fields{"apiGroup": rightText, "kind": rightText, "name": rightText, "namespace": rightText}), "name", "kind", "namespace"),
	}
)

// kinds are the built-in kinds with typed fields, by group and kind.
var kinds = map[[2]string]fields{
	{"apps", "Deployment"}: {"spec": workloadRule}, {"apps", "StatefulSet"}: {"spec": workloadRule}, {"apps", "DaemonSet"}: {"spec": workloadRule}, {"apps", "ReplicaSet"}: {"spec": workloadRule},
	{"batch", "Job"}: {"spec": object(jobSpec)},
	{"batch", "CronJob"}: {"spec": object(fields{
		"schedule": scheduleRule, "concurrencyPolicy": strategyRule, "suspend": truthRule, "successfulJobsHistoryLimit": countRule, "failedJobsHistoryLimit": countRule,
		"startingDeadlineSeconds": countRule, "jobTemplate": object(fields{"metadata": metadataRule, "spec": object(jobSpec)}),
	})},
	{"", "Pod"}: {"spec": podSpec},
	{"", "Service"}: {"spec": object(fields{
		"type":                  anyOf("ClusterIP NodePort LoadBalancer ExternalName"),
		"ports":                 listed(object(fields{"name": portRule, "port": countRule, "targetPort": portRule, "nodePort": countRule, "protocol": protocolRule}), "port", "protocol"),
		"externalTrafficPolicy": anyOf("Cluster Local"), "internalTrafficPolicy": anyOf("Cluster Local"), "sessionAffinity": anyOf("ClientIP None"),
		"selector": labelsRule, "ipFamilyPolicy": anyOf("SingleStack PreferDualStack RequireDualStack"),
	}).also("externalName externalIPs loadBalancerIP loadBalancerSourceRanges loadBalancerClass clusterIP clusterIPs ipFamilies healthCheckNodePort")},
	{"", "PersistentVolumeClaim"}: {"spec": claimRule},
	{"", "ConfigMap"}:             {"immutable": truthRule, "data": chosenNames(nil), "binaryData": chosenNames(nil)},
	{"", "Secret"}: {"immutable": truthRule, "data": chosenNames(nil), "stringData": chosenNames(nil), "type": anyOf("Opaque kubernetes.io/tls kubernetes.io/dockerconfigjson kubernetes.io/dockercfg " +
		"kubernetes.io/basic-auth kubernetes.io/ssh-auth kubernetes.io/service-account-token bootstrap.kubernetes.io/token")},
	{"", "ServiceAccount"}: {"automountServiceAccountToken": truthRule},
	{"autoscaling", "HorizontalPodAutoscaler"}: {"spec": object(fields{
		"minReplicas": countRule, "maxReplicas": countRule, "scaleTargetRef": object(fields{"apiVersion": identityRule, "kind": identityRule, "name": nameRule}),
	}).also("metrics behavior targetCPUUtilizationPercentage")},
	{"rbac.authorization.k8s.io", "Role"}: {"rules": rightsRule}, {"rbac.authorization.k8s.io", "ClusterRole"}: {"rules": rightsRule, "aggregationRule": object(fields{"clusterRoleSelectors": listed(object(fields{"matchLabels": labelsRule}).also("matchExpressions"))})},
	{"rbac.authorization.k8s.io", "RoleBinding"}: bindingFields, {"rbac.authorization.k8s.io", "ClusterRoleBinding"}: bindingFields,
	{"policy", "PodDisruptionBudget"}: {"spec": object(fields{"minAvailable": shareRule, "maxUnavailable": shareRule}).also("selector")},
	{"networking.k8s.io", "Ingress"}:  {"spec": object(fields{"ingressClassName": nameRule}).also("rules tls defaultBackend")},
}

// Typed says whether the fields of an object are told one by one.
func Typed(o Object) bool { _, ok := kinds[[2]string{o.group(), o.Kind}]; return ok }

// ruleFor answers the rule of a whole object. Of a kind that is not listed the names decide.
func ruleFor(o Object) *rule {
	metadata := fields{"name": given, "namespace": given, "labels": ownLabels, "annotations": metadataRule.fields["annotations"]}
	out := fields{"apiVersion": given, "kind": given, "metadata": object(metadata).also("finalizers ownerReferences")}
	if known, ok := kinds[[2]string{o.group(), o.Kind}]; ok {
		metadata["labels"] = labelsRule
		for field, r := range known {
			out[field] = r
		}
		return object(out)
	}
	return &rule{fields: out, free: true, rest: openRule}
}
