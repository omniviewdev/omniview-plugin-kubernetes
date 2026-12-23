package facts

import resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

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

// AgentValues declares what AI agents may read of the native kind a group and
// resource name serve, apart from what History keeps of it: a ConfigMap is
// configuration that an agent reads as the person does, though history keeps no
// fact of it, and the values of a Secret are never an agent's. Every other kind
// says nothing.
func AgentValues(group, resourceName string) resource.AgentValues {
	switch (groupResource{group, resourceName}) {
	case configMaps:
		return resource.AgentValuesReadable
	case secrets:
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
