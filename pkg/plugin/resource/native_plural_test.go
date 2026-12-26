package resource

import (
	"testing"

	"github.com/stretchr/testify/require"
)

// A host counts objects by the plural that the type declares: the resource name that the cluster serves, in the kind's own letters.
func TestAKindSaysWhatMoreThanOneOfItIsCalled(t *testing.T) {
	read := searchDiscovery(
		searchList("v1",
			searchResource("pods", "Pod", true, nil, nil),
			searchResource("endpoints", "Endpoints", true, nil, nil),
		),
		searchList("networking.k8s.io/v1",
			searchResource("networkpolicies", "NetworkPolicy", true, nil, nil),
			searchResource("ingresses", "Ingress", true, nil, nil),
		),
		searchList("example.com/v1",
			searchResource("indices", "Index", true, nil, nil),
			// A resource name that is not the kind's says nothing.
			searchResource("nodes", "NodeMetrics", false, nil, nil),
		),
	)

	said := map[string]string{}
	for _, typ := range searchTypes(t, read) {
		said[typ.DisplayName] = typ.Plural
	}

	require.Equal(t, map[string]string{
		"Pod": "Pods", "Endpoints": "Endpoints", "NetworkPolicy": "NetworkPolicies", "Ingress": "Ingresses", "Index": "Indices", "NodeMetrics": "",
	}, said)
}
