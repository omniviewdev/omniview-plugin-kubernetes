package resource

import (
	"cmp"
	"slices"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/scheme"
)

// plugin.yaml exports every type ("*"). The host lends none of a type that is marked sensitive or hidden from agents,
// and every other type of this plugin to any plugin that asks for it. So each type is decided here, by name.

// neverLentTypes are the types that no other plugin reads.
var neverLentTypes = []string{
	"helm:releases",
	"helm:repositories",
	"k8s:/configmaps",
	"k8s:/secrets",
	"k8s:bootstrap.cluster.x-k8s.io/kubeadmconfigs",
	"k8s:bootstrap.cluster.x-k8s.io/kubeadmconfigtemplates",
	"k8s:build.openshift.io/buildconfigs",
	"k8s:controlplane.cluster.x-k8s.io/kubeadmcontrolplanes",
	"k8s:controlplane.cluster.x-k8s.io/kubeadmcontrolplanetemplates",
	"k8s:k8s.keycloak.org/keycloakrealmimports",
	"k8s:machineconfiguration.openshift.io/controllerconfigs",
	"k8s:management.cattle.io/clusterregistrationtokens",
	"k8s:management.cattle.io/samltokens",
	"k8s:management.cattle.io/tokens",
	"k8s:monitoring.coreos.com/prometheusagents",
	"k8s:monitoring.coreos.com/prometheuses",
	"k8s:monitoring.coreos.com/thanosrulers",
	"k8s:oauth.openshift.io/oauthaccesstokens",
	"k8s:oauth.openshift.io/oauthclients",
	"k8s:oauth.openshift.io/useroauthaccesstokens",
	"k8s:route.openshift.io/routes",
}

// lentTypes are the types that another plugin reads with a grant. A type joins this list only when nothing an object of
// it holds is a credential; otherwise it gets a mark (package facts) and joins neverLentTypes.
var lentTypes = []string{
	// A custom resource (acme.example.com/widgets) is lent: the plugin cannot know what its fields hold.
	// Some kinds were looked at for a credential and hold none by their schema: the identity providers of OpenShift
	// (config.openshift.io/oauths) name Secrets, the name of an authorization code is a hash, and the fake store of
	// External Secrets holds the values of a test. A create-only kind, a TokenRequest among them, is never read.
	"audit:polaris",
	"helm:charts",
	"k8s:/bindings",
	"k8s:/componentstatuses",
	"k8s:/endpoints",
	"k8s:/events",
	"k8s:/limitranges",
	"k8s:/namespaces",
	"k8s:/nodes",
	"k8s:/persistentvolumeclaims",
	"k8s:/persistentvolumes",
	"k8s:/pods",
	"k8s:/podtemplates",
	"k8s:/rangeallocations",
	"k8s:/replicationcontrollers",
	"k8s:/resourcequotas",
	"k8s:/serviceaccounts",
	"k8s:/services",
	"k8s:acme.example.com/widgets",
	"k8s:admissionregistration.k8s.io/mutatingadmissionpolicies",
	"k8s:admissionregistration.k8s.io/mutatingadmissionpolicybindings",
	"k8s:admissionregistration.k8s.io/mutatingwebhookconfigurations",
	"k8s:admissionregistration.k8s.io/validatingadmissionpolicies",
	"k8s:admissionregistration.k8s.io/validatingadmissionpolicybindings",
	"k8s:admissionregistration.k8s.io/validatingwebhookconfigurations",
	"k8s:apiextensions.k8s.io/customresourcedefinitions",
	"k8s:apiregistration.k8s.io/apiservices",
	"k8s:apps/controllerrevisions",
	"k8s:apps/daemonsets",
	"k8s:apps/deployments",
	"k8s:apps/replicasets",
	"k8s:apps/scales",
	"k8s:apps/statefulsets",
	"k8s:authentication.k8s.io/selfsubjectreviews",
	"k8s:authentication.k8s.io/tokenrequests",
	"k8s:authentication.k8s.io/tokenreviews",
	"k8s:authorization.k8s.io/localsubjectaccessreviews",
	"k8s:authorization.k8s.io/selfsubjectaccessreviews",
	"k8s:authorization.k8s.io/selfsubjectrulesreviews",
	"k8s:authorization.k8s.io/subjectaccessreviews",
	"k8s:autoscaling/horizontalpodautoscalers",
	"k8s:autoscaling/scales",
	"k8s:batch/cronjobs",
	"k8s:batch/jobs",
	"k8s:certificates.k8s.io/certificatesigningrequests",
	"k8s:certificates.k8s.io/clustertrustbundles",
	"k8s:certificates.k8s.io/podcertificaterequests",
	"k8s:config.openshift.io/oauths",
	"k8s:coordination.k8s.io/leasecandidates",
	"k8s:coordination.k8s.io/leases",
	"k8s:discovery.k8s.io/endpointslices",
	"k8s:events.k8s.io/events",
	"k8s:external-secrets.io/secretstores",
	"k8s:flowcontrol.apiserver.k8s.io/flowschemas",
	"k8s:flowcontrol.apiserver.k8s.io/prioritylevelconfigurations",
	"k8s:internal.apiserver.k8s.io/storageversions",
	"k8s:lifecycle.k8s.io/evictionrequests",
	"k8s:lifecycle.k8s.io/evictions",
	"k8s:networking.k8s.io/ingressclasses",
	"k8s:networking.k8s.io/ingresses",
	"k8s:networking.k8s.io/ipaddresses",
	"k8s:networking.k8s.io/networkpolicies",
	"k8s:networking.k8s.io/servicecidrs",
	"k8s:node.k8s.io/runtimeclasses",
	"k8s:oauth.openshift.io/oauthauthorizetokens",
	"k8s:policy/evictions",
	"k8s:policy/poddisruptionbudgets",
	"k8s:rbac.authorization.k8s.io/clusterrolebindings",
	"k8s:rbac.authorization.k8s.io/clusterroles",
	"k8s:rbac.authorization.k8s.io/rolebindings",
	"k8s:rbac.authorization.k8s.io/roles",
	"k8s:resource.k8s.io/deviceclasses",
	"k8s:resource.k8s.io/devicetaintrules",
	"k8s:resource.k8s.io/resourceclaims",
	"k8s:resource.k8s.io/resourceclaimtemplates",
	"k8s:resource.k8s.io/resourcepoolstatusrequests",
	"k8s:resource.k8s.io/resourceslices",
	"k8s:scheduling.k8s.io/compositepodgroups",
	"k8s:scheduling.k8s.io/podgroups",
	"k8s:scheduling.k8s.io/priorityclasses",
	"k8s:scheduling.k8s.io/workloads",
	"k8s:storage.k8s.io/csidrivers",
	"k8s:storage.k8s.io/csinodes",
	"k8s:storage.k8s.io/csistoragecapacities",
	"k8s:storage.k8s.io/storageclasses",
	"k8s:storage.k8s.io/volumeattachments",
	"k8s:storage.k8s.io/volumeattributesclasses",
	"k8s:storagemigration.k8s.io/storageversionmigrations",
}

// everyType is the catalog of a cluster that serves every kind of the API server (client-go's scheme, with the CRD API's
// and the aggregator's own), the kinds of other projects that were looked at for credentials, and a custom resource.
func everyType(t *testing.T) *nativeCatalogSnapshot {
	t.Helper()
	served := []schema.GroupVersionResource{
		{Group: "apiextensions.k8s.io", Version: "v1", Resource: "customresourcedefinitions"},
		{Group: "apiregistration.k8s.io", Version: "v1", Resource: "apiservices"},
		{Group: "acme.example.com", Version: "v1", Resource: "widgets"},
	}
	for _, token := range append(slices.Clone(neverLentTypes), lentTypes...) {
		group, resourceName, ok := strings.Cut(strings.TrimPrefix(token, "k8s:"), "/")
		if ok && group != "" {
			served = append(served, schema.GroupVersionResource{Group: group, Version: "v1", Resource: resourceName})
		}
	}
	for gvk := range scheme.Scheme.AllKnownTypes() {
		// The "extensions" group left the API server in 1.22.
		if gvk.Group == "extensions" || gvk.Version == runtime.APIVersionInternal {
			continue
		}
		object, err := scheme.Scheme.New(gvk)
		require.NoError(t, err)
		// Lists, options and the like are no objects of a type.
		if _, ok := object.(metav1.Object); !ok {
			continue
		}
		plural, _ := meta.UnsafeGuessKindToResource(gvk)
		served = append(served, plural)
	}
	slices.SortFunc(served, func(a, b schema.GroupVersionResource) int { return cmp.Compare(a.String(), b.String()) })
	var lists []*metav1.APIResourceList
	for _, gvr := range slices.Compact(served) {
		version := gvr.GroupVersion().String()
		if len(lists) == 0 || lists[len(lists)-1].GroupVersion != version {
			lists = append(lists, &metav1.APIResourceList{GroupVersion: version})
		}
		list := lists[len(lists)-1]
		list.APIResources = append(list.APIResources, metav1.APIResource{Name: gvr.Resource, Kind: gvr.Resource, Verbs: metav1.Verbs{"get", "list", "watch"}})
	}
	_, snapshot := snapshotOf(t, func(string) bool { return false }, lists...)
	return snapshot
}

func TestEveryTypeOfThePluginIsDecidedAsLentOrNever(t *testing.T) {
	var lent, never []string
	for _, typ := range everyType(t).catalog.Types {
		// The host's rule (backend/pkg/plugin/resource, NeverLent).
		if typ.History != nil && typ.History.Sensitive || typ.HiddenFromAgents() {
			never = append(never, typ.Type)
		} else {
			lent = append(lent, typ.Type)
		}
	}
	slices.Sort(lent)
	slices.Sort(never)
	require.Equal(t, neverLentTypes, never, "the types that no other plugin reads")
	require.Equal(t, lentTypes, lent, "a type that is new here is lent to other plugins: mark it, or add it to the list")
}
