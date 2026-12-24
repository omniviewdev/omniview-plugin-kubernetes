package facts

import (
	"slices"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

var configMaps = groupResource{"", "configmaps"}

// History declares what a host that keeps history may record of the native kind
// a group and resource name serve: the declaration of a sensitive kind, nil for
// every other.
//
// Secrets hold credentials, and ConfigMaps hold arbitrary user configuration
// that often holds credentials too, so history keeps who uses them and when they
// existed and no label and no fact. Nothing else needs a declaration:
//
//   - ServiceAccounts name the Secrets that hold their tokens and never hold a
//     token; the token Secrets are Secrets.
//   - The token review and request kinds can only be created, so no observation
//     of them reaches history.
//   - Helm releases keep their values in the body, which history never records,
//     and declare only the chart coordinates as facts (ReleaseFields).
//   - Any other kind, a custom resource included, declares its facts one by one
//     (Fields), and its labels are what selectors match on: the SDK's guard
//     withholds one whose key or value looks like a credential, which is all
//     the labels of Kubernetes objects need, so the plugin declares no pattern.
//
// The core Secret and ConfigMap are the ones declared: a kind of another group
// that is called secrets is another kind, as the Secret projection reads it.
func History(group, resourceName string) *resource.HistoryPolicy {
	switch (groupResource{group, resourceName}) {
	case secrets, configMaps:
		return &resource.HistoryPolicy{Sensitive: true}
	}
	return nil
}

// credentialKinds are the kinds of other projects, by API group, whose published
// schema has a member that holds a credential itself, not a reference to a
// Secret. A comment names the member. A kind is here only when its schema proves
// it: a member whose name sounds like a secret is no proof, and a hash, an
// obfuscated copy, an identifier or a public token is no credential.
//
// A kind that nobody marked is lent as its page shows it, a credential in it
// too.
var credentialKinds = map[string][]string{
	// OpenShift
	"route.openshift.io": {
		"routes", // spec.tls.key: a private key
	},
	"oauth.openshift.io": {
		"oauthclients",          // secret, additionalSecrets
		"oauthaccesstokens",     // refreshToken, authorizeToken
		"useroauthaccesstokens", // the same object, of one user
	},
	"build.openshift.io": {
		"buildconfigs", // spec.triggers[].<provider>.secret
	},
	"machineconfiguration.openshift.io": {
		"controllerconfigs", // spec.internalRegistryPullSecret
		"machineconfigs",    // spec.config, an Ignition file that holds the cluster's pull secret
	},
	// Cluster API: bootstrapToken.token of a join.
	"bootstrap.cluster.x-k8s.io": {
		"kubeadmconfigs",
		"kubeadmconfigtemplates",
		"talosconfigs",         // status.talosConfig, data
		"talosconfigtemplates", // spec.template.spec.data
	},
	"controlplane.cluster.x-k8s.io": {
		"kubeadmcontrolplanes",
		"kubeadmcontrolplanetemplates",
		"taloscontrolplanes", // the data of a machine configuration
	},
	// Prometheus Operator and its Red Hat build: bearerToken of remote write, read and the API server, deprecated and in clear text.
	"monitoring.coreos.com": {"prometheuses", "prometheusagents", "thanosrulers"},
	"monitoring.rhobs":      {"prometheuses", "prometheusagents", "thanosrulers"},
	// VictoriaMetrics.
	"operator.victoriametrics.com": {
		"vmagents",  // spec.apiServerConfig.bearerToken
		"vmsingles", // spec.apiServerConfig.bearerToken
		"vmusers",   // spec.password, spec.bearerToken
	},
	// Grafana Operator.
	"grafana.integreatly.org": {
		"grafanas",           // spec.route.spec.tls.key
		"grafanadatasources", // spec.datasource.secureJsonData
	},
	// Rancher.
	"management.cattle.io": {
		"tokens",                    // token
		"samltokens",                // token
		"clusterregistrationtokens", // status.token
		"catalogs",                  // spec.password
		"clustercatalogs",           // spec.password
		"projectcatalogs",           // spec.password
	},
	// Keycloak, both operators: client secrets and the values of users' credentials.
	"k8s.keycloak.org": {"keycloakrealmimports"},
	"keycloak.org":     {"keycloakclients", "keycloakrealms", "keycloakusers"},
	// Argo Rollouts: basicAuth.password and oauth2.clientSecret of a metric provider. Argo Workflows: oss.securityToken of an artifact.
	"argoproj.io": {
		"analysisruns",
		"analysistemplates",
		"clusteranalysistemplates",
		"clusterworkflowtemplates",
		"cronworkflows",
		"workflowartifactgctasks",
		"workfloweventbindings",
		"workflows",
		"workflowtaskresults",
		"workflowtasksets",
		"workflowtemplates",
	},
	// KEDA: spec.hashiCorpVault.credential.token.
	"keda.sh": {"triggerauthentications", "clustertriggerauthentications"},
	// Datadog Operator: credentials.apiKey and the cluster agent's token.
	"datadoghq.com": {"datadogagents", "datadogagentprofiles", "datadogagentinternals"},
	// Kong.
	"configuration.konghq.com": {
		"kongcertificates",         // spec.key: a private key
		"kongkeys",                 // spec.pem.private_key
		"kongcredentialapikeys",    // spec.key
		"kongcredentialbasicauths", // spec.password
		"kongcredentialhmacs",      // spec.secret
		"kongcredentialjwts",       // spec.secret
	},
	"konnect.konghq.com": {
		"konnectapiauthconfigurations", // spec.token
	},
	// MetalLB and frr-k8s: the BGP password.
	"metallb.io": {
		"bgppeers", // spec.password
	},
	"frrk8s.metallb.io": {
		"frrconfigurations", // neighbors[].password
	},
	// Zalando Postgres Operator.
	"acid.zalan.do": {
		"postgresqls",            // spec.clone.s3_secret_access_key
		"operatorconfigurations", // the S3 secret access key and the Scalyr API key
	},
	// Submariner: the broker's API token and the IPsec pre-shared key.
	"submariner.io": {"submariners", "servicediscoveries"},
	// Velero: status.downloadURL, a signed link.
	"velero.io": {"downloadrequests"},
}

// AgentValues declares what AI agents may read of the native kind a group and
// resource name serve, apart from what History keeps of it: a ConfigMap is
// configuration that an agent reads as the person does, though history keeps no
// fact of it, and the values of a Secret and of a kind that holds a credential
// (credentialKinds) are never an agent's. Every other kind says nothing.
//
// A host also lends no type that is hidden from agents to another plugin, and
// this plugin exports every type: a kind with a credential is marked here.
func AgentValues(group, resourceName string) resource.AgentValues {
	switch key := (groupResource{group, resourceName}); {
	case key == configMaps:
		return resource.AgentValuesReadable
	case key == secrets || slices.Contains(credentialKinds[group], resourceName):
		return resource.AgentValuesHidden
	}
	return resource.AgentValuesUnset
}

// RepositoryHistory declares what a host that keeps history may record of a Helm
// repository: only its identity and timestamps. A repository is local Helm
// configuration that holds the credentials of a registry (a user name, the paths
// of its TLS keys) and a URL that can hold them too.
func RepositoryHistory() *resource.HistoryPolicy {
	return &resource.HistoryPolicy{Sensitive: true}
}
