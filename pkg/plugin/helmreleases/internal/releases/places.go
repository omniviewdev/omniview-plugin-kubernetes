package releases

import (
	"strings"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// spot is a place in an object where a release says its own name by rule, or the way to one. What is not here is compared as it is
// written: the name of a namespace can be that of a storage class, and nobody can tell which of them a chart means.
type spot struct {
	fields map[string]*spot
	items  *spot
	// own says that the text of the first release stands for that of the second one.
	own func(c *counterparts, one, other string) bool
	// of chooses the spot by what the object says at this place on both sides.
	of func(one, other map[string]any) *spot
}

// stands is a text of the first release with the name of the second one in the place of its own, as a word between dashes.
func (c *counterparts) stands(text string) string {
	words := strings.Split("-"+text+"-", "-"+c.one.Name+"-")
	return strings.Trim(strings.Join(words, "-"+c.other.Name+"-"), "-")
}

type spots = map[string]*spot

func in(fields spots) *spot { return &spot{fields: fields} }
func each(item *spot) *spot { return &spot{items: item} }
func under(name string, at *spot, more ...string) *spot {
	for i := len(more) - 1; i >= 0; i-- {
		at = in(spots{more[i]: at})
	}
	return in(spots{name: at})
}

// joined has the fields of several. Two that have the same field are joined there.
func joined(all ...*spot) *spot {
	out := &spot{fields: make(spots)}
	for _, at := range all {
		if at.own != nil || at.of != nil {
			return at
		}
		switch {
		case out.items == nil:
			out.items = at.items
		case at.items != nil:
			out.items = joined(out.items, at.items)
		}
		for name, to := range at.fields {
			if known := out.fields[name]; known != nil {
				to = joined(known, to)
			}
			out.fields[name] = to
		}
	}
	return out
}

// named is the name of an object of one kind that the release itself makes. Only one that is a pair of the comparison counts.
func named(kind string) *spot {
	return &spot{own: func(c *counterparts, one, other string) bool { return c.named[pairName{kind, one, other}] }}
}

// ownKinds are the kinds of Kubernetes with such places, by their group. ownMetadata is what every kind has beside its name.
var ownKinds, ownMetadata = func() (map[[2]string]*spot, *spot) {
	var (
		release   = &spot{own: func(c *counterparts, one, other string) bool { return one == c.one.Name && other == c.other.Name }}
		namespace = &spot{own: func(c *counterparts, one, other string) bool {
			return one == c.one.Namespace && other == c.other.Namespace
		}}

		// What a Pod has under a name of its own, which most charts begin with that of the release.
		within = &spot{own: func(c *counterparts, one, other string) bool {
			rest, found := strings.CutPrefix(one, c.one.Name)
			return found && other == c.other.Name+rest && (rest == "" || rest[0] == '-')
		}}

		// The labels that name an app, often with the name of its release in them. Any other one is a setting: `color: blue` can choose
		// where something runs, also where a release is called blue.
		names       = &spot{own: func(c *counterparts, one, other string) bool { return c.stands(one) == other }}
		labels      = in(spots{"app.kubernetes.io/name": names, "app.kubernetes.io/instance": names, "app": names, "name": names, "instance": names, "release": names})
		annotations = in(spots{"meta.helm.sh/release-name": release, "meta.helm.sh/release-namespace": namespace})
		chosen      = under("matchLabels", labels)

		// Where a Pod names an object, in its order: a container, a volume, the Pod.
		secret, configMap = named("Secret"), named("ConfigMap")
		container         = in(spots{
			"name": within, "volumeMounts": each(under("name", within)), "volumeDevices": each(under("name", within)),
			"envFrom": each(in(spots{"configMapRef": under("name", configMap), "secretRef": under("name", secret)})),
			"env":     each(under("valueFrom", in(spots{"configMapKeyRef": under("name", configMap), "secretKeyRef": under("name", secret)}))),
		})
		sources = in(spots{"configMap": under("name", configMap), "secret": under("name", secret)})
		volume  = in(spots{
			"name":      within,
			"configMap": under("name", configMap), "secret": under("secretName", secret), "projected": under("sources", each(sources)),
			"persistentVolumeClaim": under("claimName", named("PersistentVolumeClaim")),
		})
		near = in(spots{
			"requiredDuringSchedulingIgnoredDuringExecution":  each(under("labelSelector", chosen)),
			"preferredDuringSchedulingIgnoredDuringExecution": each(under("podAffinityTerm", chosen, "labelSelector")),
		})
		pod = in(spots{
			"containers": each(container), "initContainers": each(container), "volumes": each(volume), "imagePullSecrets": each(under("name", secret)),
			"serviceAccountName": named("ServiceAccount"), "serviceAccount": named("ServiceAccount"),
			"topologySpreadConstraints": each(under("labelSelector", chosen)), "affinity": in(spots{"podAffinity": near, "podAntiAffinity": near}),
		})
		template = under("template", in(spots{"metadata": under("labels", labels), "spec": pod}))
		workload = joined(template, under("selector", chosen))

		service = under("name", named("Service"))
		backend = under("service", service)
		hook    = under("clientConfig", under("service", in(spots{"name": named("Service"), "namespace": namespace})))
		// What these point at says its kind beside its name.
		reference = &spot{of: func(one, other map[string]any) *spot {
			kind, _ := one["kind"].(string)
			if with, _ := other["kind"].(string); kind == "" || with != kind {
				return in(nil)
			}
			return in(spots{"name": named(kind), "namespace": namespace})
		}}
		bound = in(spots{"roleRef": reference, "subjects": each(reference)})
	)
	return map[[2]string]*spot{
		{"apps", "Deployment"}: under("spec", workload), {"apps", "DaemonSet"}: under("spec", workload), {"apps", "ReplicaSet"}: under("spec", workload),
		{"apps", "StatefulSet"}: under("spec", joined(workload, in(spots{"serviceName": named("Service"), "volumeClaimTemplates": each(under("metadata", labels, "labels"))}))),
		{"batch", "Job"}:        under("spec", workload), {"batch", "CronJob"}: under("spec", under("jobTemplate", workload, "spec")),
		{"", "Pod"}: under("spec", pod), {"", "Service"}: under("spec", under("selector", labels)),
		{"", "ServiceAccount"}: in(spots{"secrets": each(under("name", secret)), "imagePullSecrets": each(under("name", secret))}),
		{"networking.k8s.io", "Ingress"}: under("spec", in(spots{
			"defaultBackend": backend, "rules": each(under("http", each(under("backend", backend)), "paths")), "tls": each(under("secretName", secret)),
		})),
		{"networking.k8s.io", "NetworkPolicy"}:       under("spec", under("podSelector", chosen)),
		{"policy", "PodDisruptionBudget"}:            under("spec", under("selector", chosen)),
		{"autoscaling", "HorizontalPodAutoscaler"}:   under("spec", under("scaleTargetRef", reference)),
		{"rbac.authorization.k8s.io", "RoleBinding"}: bound, {"rbac.authorization.k8s.io", "ClusterRoleBinding"}: bound,
		{"admissionregistration.k8s.io", "MutatingWebhookConfiguration"}:   under("webhooks", each(hook)),
		{"admissionregistration.k8s.io", "ValidatingWebhookConfiguration"}: under("webhooks", each(hook)),
	}, in(spots{"namespace": namespace, "labels": labels, "annotations": annotations})
}()

// ownPlaces answers the places of an object where its release says its own name. An unknown kind has those of its metadata alone.
func ownPlaces(o manifests.Object) *spot {
	metadata := under("metadata", joined(ownMetadata, in(spots{"name": named(o.Kind)})))
	group, _, found := strings.Cut(o.APIVersion, "/")
	if !found {
		group = ""
	}
	if known := ownKinds[[2]string{group, o.Kind}]; known != nil {
		return joined(metadata, known)
	}
	return metadata
}
