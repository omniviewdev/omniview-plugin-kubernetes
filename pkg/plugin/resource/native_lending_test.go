package resource

import (
	"cmp"
	"slices"
	"strings"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/helm"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/scheme"
)

// The host lends none of a type that is marked sensitive or hidden from agents, and any other type that plugin.yaml
// exports to a plugin that asks for it. So each type is decided here, by name, before an export can reach it.

// neverLentTypes are the types that no other plugin reads.
var neverLentTypes = []string{
	"helm:releases",
	"helm:repositories",
	"helm:runs",
	"helm:sources",
	"k8s:/configmaps",
	"k8s:/secrets",
	"k8s:acid.zalan.do/operatorconfigurations",
	"k8s:acid.zalan.do/postgresqls",
	"k8s:argoproj.io/analysisruns",
	"k8s:argoproj.io/analysistemplates",
	"k8s:argoproj.io/clusteranalysistemplates",
	"k8s:argoproj.io/clusterworkflowtemplates",
	"k8s:argoproj.io/cronworkflows",
	"k8s:argoproj.io/workflowartifactgctasks",
	"k8s:argoproj.io/workfloweventbindings",
	"k8s:argoproj.io/workflows",
	"k8s:argoproj.io/workflowtaskresults",
	"k8s:argoproj.io/workflowtasksets",
	"k8s:argoproj.io/workflowtemplates",
	"k8s:bootstrap.cluster.x-k8s.io/kubeadmconfigs",
	"k8s:bootstrap.cluster.x-k8s.io/kubeadmconfigtemplates",
	"k8s:bootstrap.cluster.x-k8s.io/talosconfigs",
	"k8s:bootstrap.cluster.x-k8s.io/talosconfigtemplates",
	"k8s:build.openshift.io/buildconfigs",
	"k8s:configuration.konghq.com/kongcertificates",
	"k8s:configuration.konghq.com/kongcredentialapikeys",
	"k8s:configuration.konghq.com/kongcredentialbasicauths",
	"k8s:configuration.konghq.com/kongcredentialhmacs",
	"k8s:configuration.konghq.com/kongcredentialjwts",
	"k8s:configuration.konghq.com/kongkeys",
	"k8s:controlplane.cluster.x-k8s.io/kubeadmcontrolplanes",
	"k8s:controlplane.cluster.x-k8s.io/kubeadmcontrolplanetemplates",
	"k8s:controlplane.cluster.x-k8s.io/taloscontrolplanes",
	"k8s:datadoghq.com/datadogagentinternals",
	"k8s:datadoghq.com/datadogagentprofiles",
	"k8s:datadoghq.com/datadogagents",
	"k8s:frrk8s.metallb.io/frrconfigurations",
	"k8s:grafana.integreatly.org/grafanadatasources",
	"k8s:grafana.integreatly.org/grafanas",
	"k8s:k8s.keycloak.org/keycloakrealmimports",
	"k8s:keda.sh/clustertriggerauthentications",
	"k8s:keda.sh/triggerauthentications",
	"k8s:keycloak.org/keycloakclients",
	"k8s:keycloak.org/keycloakrealms",
	"k8s:keycloak.org/keycloakusers",
	"k8s:konnect.konghq.com/konnectapiauthconfigurations",
	"k8s:machineconfiguration.openshift.io/controllerconfigs",
	"k8s:machineconfiguration.openshift.io/machineconfigs",
	"k8s:management.cattle.io/catalogs",
	"k8s:management.cattle.io/clustercatalogs",
	"k8s:management.cattle.io/clusterregistrationtokens",
	"k8s:management.cattle.io/projectcatalogs",
	"k8s:management.cattle.io/samltokens",
	"k8s:management.cattle.io/tokens",
	"k8s:metallb.io/bgppeers",
	"k8s:monitoring.coreos.com/prometheusagents",
	"k8s:monitoring.coreos.com/prometheuses",
	"k8s:monitoring.coreos.com/thanosrulers",
	"k8s:monitoring.rhobs/prometheusagents",
	"k8s:monitoring.rhobs/prometheuses",
	"k8s:monitoring.rhobs/thanosrulers",
	"k8s:oauth.openshift.io/oauthaccesstokens",
	"k8s:oauth.openshift.io/oauthclients",
	"k8s:oauth.openshift.io/useroauthaccesstokens",
	"k8s:operator.victoriametrics.com/vmagents",
	"k8s:operator.victoriametrics.com/vmsingles",
	"k8s:operator.victoriametrics.com/vmusers",
	"k8s:route.openshift.io/routes",
	"k8s:submariner.io/servicediscoveries",
	"k8s:submariner.io/submariners",
	"k8s:velero.io/downloadrequests",
}

// lentTypes are the types that another plugin reads with a grant. A type joins this list only when nothing an object of
// it holds is a credential; otherwise it gets a mark (package facts) and joins neverLentTypes.
var lentTypes = []string{
	// A custom resource (acme.example.com/widgets) is lent: the plugin cannot know what its fields hold, so a kind that
	// nobody marked is lent as its page shows it.
	// Some kinds were looked at and are not marked. The identity providers of OpenShift (config.openshift.io/oauths)
	// name Secrets. The name of an authorization code is a hash. The fake store of External Secrets holds the values of
	// a test. The keystore password of a Certificate opens only what a Secret keeps. An ACME token and the link of a
	// dashboard that is shared on purpose are public. A scrape config's access key is an identifier. The promotion token
	// of a CloudNativePG cluster is a state of the database. A create-only kind, a TokenRequest among them, is never read.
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
	"k8s:acme.cert-manager.io/challenges",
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
	"k8s:cert-manager.io/certificates",
	"k8s:certificates.k8s.io/certificatesigningrequests",
	"k8s:certificates.k8s.io/clustertrustbundles",
	"k8s:certificates.k8s.io/podcertificaterequests",
	"k8s:config.openshift.io/oauths",
	"k8s:coordination.k8s.io/leasecandidates",
	"k8s:coordination.k8s.io/leases",
	"k8s:discovery.k8s.io/endpointslices",
	"k8s:eks.amazonaws.com/nodeclasses",
	"k8s:external-secrets.io/secretstores",
	"k8s:flowcontrol.apiserver.k8s.io/flowschemas",
	"k8s:flowcontrol.apiserver.k8s.io/prioritylevelconfigurations",
	"k8s:grafana.integreatly.org/grafanadashboards",
	"k8s:internal.apiserver.k8s.io/storageversions",
	"k8s:karpenter.azure.com/aksnodeclasses",
	"k8s:karpenter.k8s.aws/ec2nodeclasses",
	"k8s:karpenter.k8s.gcp/gcenodeclasses",
	"k8s:lifecycle.k8s.io/evictionrequests",
	"k8s:lifecycle.k8s.io/evictions",
	"k8s:monitoring.coreos.com/scrapeconfigs",
	"k8s:networking.k8s.io/ingressclasses",
	"k8s:networking.k8s.io/ingresses",
	"k8s:networking.k8s.io/ipaddresses",
	"k8s:networking.k8s.io/networkpolicies",
	"k8s:networking.k8s.io/servicecidrs",
	"k8s:node.k8s.io/runtimeclasses",
	"k8s:oauth.openshift.io/oauthauthorizetokens",
	"k8s:policy/evictions",
	"k8s:policy/poddisruptionbudgets",
	"k8s:postgresql.cnpg.io/clusters",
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

// A release holds the values of its chart, and its record is a Secret or a ConfigMap. The module describes the type
// anew, with formats of its own, so its mark is looked at apart from the list above.
func TestHelmReleasesAndTheirRecordsAreNeverLent(t *testing.T) {
	types := make(map[string]resourcev2.ResourceType)
	for _, typ := range everyType(t).catalog.Types {
		types[typ.Type] = typ
	}
	for _, token := range []string{helm.ReleaseType, helm.RepositoryType, "k8s:/secrets", "k8s:/configmaps"} {
		typ, ok := types[token]
		require.True(t, ok, token)
		require.True(t, typ.HiddenFromAgents() || typ.History != nil && typ.History.Sensitive, "%s is lent", token)
	}
	require.Contains(t, slices.Collect(func(yield func(string) bool) {
		for _, format := range types[helm.ReleaseType].Representations {
			if !yield(format.ID) {
				return
			}
		}
	}), "helm.release.detail", "the type is the module's")
}
