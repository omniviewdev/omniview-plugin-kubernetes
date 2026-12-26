package resource

import (
	"slices"
	"testing"

	"github.com/stretchr/testify/require"
)

// A host asks a person to type a word before a delete that takes other things with it: a namespace and what is in it, a
// definition and its objects. Parts that an object made itself, a deployment's pods, are not that.
func TestOnlyANamespaceAndADefinitionAreSaidToDeleteWhatTheyHold(t *testing.T) {
	read := searchDiscovery(
		searchList("v1",
			searchResource("namespaces", "Namespace", false, nil, nil),
			searchResource("pods", "Pod", true, nil, nil),
		),
		searchList("apps/v1", searchResource("deployments", "Deployment", true, nil, nil)),
		searchList("apiextensions.k8s.io/v1", searchResource("customresourcedefinitions", "CustomResourceDefinition", false, nil, nil)),
		// A type of a cluster's own with the same resource name is not the one Kubernetes serves.
		searchList("example.com/v1", searchResource("namespaces", "Namespace", false, nil, nil)),
	)

	var said []string
	for token, typ := range searchTypes(t, read) {
		if typ.DeletesContents {
			said = append(said, token)
		}
	}
	slices.Sort(said)

	require.Equal(t, []string{"k8s:/namespaces", "k8s:apiextensions.k8s.io/customresourcedefinitions"}, said)
}
