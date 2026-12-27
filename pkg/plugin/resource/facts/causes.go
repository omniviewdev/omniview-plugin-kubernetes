package facts

import (
	"regexp"
	"slices"
	"strings"
)

// The thing that an object names and that is not there, where the cluster says so in words that do not change: a host draws the problems that name one
// thing under it. A fact holds it beside the detail it was read from, as causeType, causeName and causeState. It is named only where the object itself names
// it, so that no words of a runtime or of an admission rule name a thing of their choosing.

const (
	secretType         = "k8s:/secrets"
	configMapType      = "k8s:/configmaps"
	claimType          = "k8s:/persistentvolumeclaims"
	serviceAccountType = "k8s:/serviceaccounts"
)

// An object's name, as the API server takes it.
const objectName = `([a-z0-9]([-a-z0-9.]*[a-z0-9])?)`

var (
	// The kubelet's words of a Secret or a ConfigMap that is not there, and of a key that one does not hold.
	notFoundWords = regexp.MustCompile(`^(secret|configmap) "` + objectName + `" not found$`)
	noKeyWords    = regexp.MustCompile(`^couldn't find key [-._a-zA-Z0-9]+ in (Secret|ConfigMap) ` + objectName + `/` + objectName + `$`)
	// The scheduler's words of a claim that is not there.
	noClaimWords = regexp.MustCompile(`persistentvolumeclaim "` + objectName + `" not found`)
)

func missingCause(values map[string]string, typ, name, state string) {
	values["causeType"], values["causeName"], values["causeState"] = typ, name, state
}

// configCause names the Secret or ConfigMap that the words of the kubelet say a container cannot be made without, where the container takes it.
func configCause(object, container map[string]any, message string, values map[string]string) {
	var kind, name, state string
	if found := notFoundWords.FindStringSubmatch(message); found != nil {
		kind, name, state = found[1], found[2], "missing"
	} else if found = noKeyWords.FindStringSubmatch(message); found != nil {
		metadata, _ := object["metadata"].(map[string]any)
		if found[2] != text(metadata, "namespace") {
			return
		}
		kind, name, state = strings.ToLower(found[1]), found[4], "incomplete"
	} else {
		return
	}
	ref, whole, typ := "secretKeyRef", "secretRef", secretType
	if kind == "configmap" {
		ref, whole, typ = "configMapKeyRef", "configMapRef", configMapType
	}
	if takes(object, text(container, "name"), ref, whole, name) {
		missingCause(values, typ, name, state)
	}
}

// takes says that a container of a Pod takes an object, by a key or whole, and cannot do without it.
func takes(object map[string]any, container, ref, whole, name string) bool {
	spec, _ := object["spec"].(map[string]any)
	needs := func(value any, key string) bool {
		from, _ := value.(map[string]any)
		source, _ := from[key].(map[string]any)
		optional, _ := source["optional"].(bool)
		return text(source, "name") == name && !optional
	}
	for _, field := range [...]string{"initContainers", "containers"} {
		containers, _ := spec[field].([]any)
		for _, value := range containers {
			one, _ := value.(map[string]any)
			if text(one, "name") != container {
				continue
			}
			env, _ := one["env"].([]any)
			sources, _ := one["envFrom"].([]any)
			return slices.ContainsFunc(env, func(v any) bool {
				variable, _ := v.(map[string]any)
				return needs(variable["valueFrom"], ref)
			}) || slices.ContainsFunc(sources, func(v any) bool { return needs(v, whole) })
		}
	}
	return false
}

// claimCause names the claim that the words of the scheduler say is not there, where the Pod has a volume of it.
func claimCause(object map[string]any, message string, values map[string]string) {
	found := noClaimWords.FindStringSubmatch(message)
	if found == nil {
		return
	}
	spec, _ := object["spec"].(map[string]any)
	volumes, _ := spec["volumes"].([]any)
	if slices.ContainsFunc(volumes, func(value any) bool {
		volume, _ := value.(map[string]any)
		claim, _ := volume["persistentVolumeClaim"].(map[string]any)
		return text(claim, "claimName") == found[1]
	}) {
		missingCause(values, claimType, found[1], "missing")
	}
}

// accountCause names the ServiceAccount without which the API server makes no Pod of a template, where the template runs as it.
func accountCause(object map[string]any, refusal string, values map[string]string) {
	metadata, _ := object["metadata"].(map[string]any)
	spec, _ := object["spec"].(map[string]any)
	template, _ := spec["template"].(map[string]any)
	pod, _ := template["spec"].(map[string]any)
	name := text(pod, "serviceAccountName")
	if name == "" {
		name = "default"
	}
	// The whole of the refusal: nothing of the name is read from it.
	if refusal == "error looking up service account "+text(metadata, "namespace")+"/"+name+`: serviceaccount "`+name+`" not found` {
		missingCause(values, serviceAccountType, name, "missing")
	}
}
