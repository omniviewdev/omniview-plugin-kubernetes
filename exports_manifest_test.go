package kubernetes_test

import (
	"os"
	"regexp"
	"testing"

	"github.com/omniview/kubernetes/pkg/pluginid"
	"github.com/omniviewdev/plugin-sdk/pkg/config"
	"github.com/stretchr/testify/require"
	"k8s.io/apimachinery/pkg/util/version"
)

var readOperations = []string{"catalog", "get", "enumerate"}

var fluxGroups = []string{
	"k8s:kustomize.toolkit.fluxcd.io/*",
	"k8s:helm.toolkit.fluxcd.io/*",
	"k8s:source.toolkit.fluxcd.io/*",
	"k8s:notification.toolkit.fluxcd.io/*",
	"k8s:image.toolkit.fluxcd.io/*",
}

func ownManifest(t *testing.T) config.PluginMeta {
	t.Helper()
	file, err := os.Open("plugin.yaml")
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, file.Close()) })
	var meta config.PluginMeta
	require.NoError(t, meta.Load(file))
	return meta
}

// borrower is a plugin that asks this one for the operations on the types.
func borrower(operations []string, types ...string) config.PluginMeta {
	return config.PluginMeta{ID: "acme", Requires: &config.RequiresSpec{Connections: []config.ConnectionRequirement{
		{Plugin: pluginid.ID, Operations: operations, ResourceTypes: types},
	}}}
}

// Another plugin reads any type it names: a built-in kind, a group of a cluster's own, a Helm type. The host holds back
// the sensitive ones on each call (pkg/plugin/resource, TestEveryTypeOfThePluginIsDecidedAsLentOrNever).
func TestAnotherPluginReadsAnyTypeAndUpdatesFluxAlone(t *testing.T) {
	owner := ownManifest(t)

	grant, err := config.GrantConnections(borrower(readOperations, "k8s:/nodes", "k8s:karpenter.sh/*", "helm:charts"), owner, config.LendEveryType())
	require.NoError(t, err)
	require.True(t, grant.Allows("get", "k8s:/nodes"))
	require.True(t, grant.Allows("enumerate", "k8s:karpenter.sh/nodepools"))
	require.False(t, grant.Allows("get", "k8s:/pods"), "a plugin reads what it asked for")

	for _, typ := range []string{"k8s:/nodes", "k8s:apps/deployments", "k8s:karpenter.sh/*", "helm:releases"} {
		_, err := config.GrantConnections(borrower([]string{"update"}, typ), owner, config.LendEveryType())
		require.Error(t, err, "update of %s", typ)
	}
	_, err = config.GrantConnections(borrower([]string{"update"}, fluxGroups...), owner, config.LendEveryType())
	require.NoError(t, err)
}

// A host that does not say it holds sensitive types back gets no more than it did: the five Flux groups.
func TestAHostThatDoesNotHoldSensitiveTypesBackLendsFluxAlone(t *testing.T) {
	owner := ownManifest(t)
	_, err := config.GrantConnections(borrower(readOperations, "k8s:/nodes"), owner)
	require.Error(t, err)
	_, err = config.GrantConnections(borrower(append([]string{"update"}, readOperations...), fluxGroups...), owner)
	require.NoError(t, err)
}

// A host older than 0.37.0 takes "*" for no pattern and loads nothing of the plugin, so no release is offered to one.
func TestNoReleaseIsOfferedToAHostThatRefusesTheExport(t *testing.T) {
	require.Contains(t, ownManifest(t).Exports.Connections.ResourceTypes, "*")
	workflow, err := os.ReadFile(".github/workflows/release.yml")
	require.NoError(t, err)
	lowest := regexp.MustCompile(`(?m)^\s*min-ide-version: "([^"]+)"`).FindSubmatch(workflow)
	require.NotNil(t, lowest)
	require.True(t, version.MustParseSemantic(string(lowest[1])).AtLeast(version.MustParseSemantic("0.37.0")), "min-ide-version %s", lowest[1])
}
