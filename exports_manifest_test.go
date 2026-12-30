package kubernetes_test

import (
	"os"
	"regexp"
	"strings"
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

// Karpenter's requirement, as its plugin.yaml states it, is granted whole.
func TestKarpenterBorrowsNodesNodeClaimsAndNodePools(t *testing.T) {
	karpenter := []string{"k8s:/nodes", "k8s:karpenter.sh/nodeclaims", "k8s:karpenter.sh/nodepools"}
	grant, err := config.GrantConnections(borrower([]string{"catalog", "get"}, karpenter...), ownManifest(t), config.LendEveryType())
	require.NoError(t, err)
	for _, typ := range karpenter {
		require.True(t, grant.Allows("catalog", typ), typ)
		require.True(t, grant.Allows("get", typ), typ)
		require.False(t, grant.Allows("update", typ), "Karpenter asks to read %s", typ)
	}
}

// The node classes of each cloud that Karpenter runs on. A borrower that requires a type that is not named gets none, so each is named.
func TestKarpenterBorrowsTheNodeClassesOfEveryCloud(t *testing.T) {
	classes := []string{"k8s:karpenter.k8s.aws/ec2nodeclasses", "k8s:eks.amazonaws.com/nodeclasses", "k8s:karpenter.azure.com/aksnodeclasses", "k8s:karpenter.k8s.gcp/gcenodeclasses"}
	grant, err := config.GrantConnections(borrower(readOperations, classes...), ownManifest(t), config.LendEveryType())
	require.NoError(t, err)
	for _, typ := range classes {
		require.True(t, grant.Allows("get", typ), typ)
		require.True(t, grant.Allows("enumerate", typ), typ)
		requireReadOnly(t, typ)
	}
}

// requireReadOnly says that a type is lent to be read alone. The right to change a Node, which is lent, does not reach it.
func requireReadOnly(t *testing.T, typ string) {
	t.Helper()
	for _, types := range [][]string{{typ}, {"k8s:/nodes", typ}} {
		_, err := config.GrantConnections(borrower([]string{"get", "update"}, types...), ownManifest(t), config.LendEveryType())
		require.Error(t, err, "update of %v", types)
	}
}

// What changes the types that Karpenter chooses from, and the room it keeps free.
func TestKarpenterBorrowsNodeOverlaysAndCapacityBuffers(t *testing.T) {
	for _, typ := range []string{"k8s:karpenter.sh/nodeoverlays", "k8s:autoscaling.x-k8s.io/capacitybuffers"} {
		grant, err := config.GrantConnections(borrower(readOperations, typ), ownManifest(t), config.LendEveryType())
		require.NoError(t, err, typ)
		require.True(t, grant.Allows("get", typ), typ)
		require.True(t, grant.Allows("enumerate", typ), typ)
		require.False(t, grant.Allows("update", typ), typ)
		requireReadOnly(t, typ)
	}
}

func TestOnlyNamedTypesAreLent(t *testing.T) {
	owner := ownManifest(t)
	for _, typ := range []string{"k8s:/pods", "k8s:/secrets", "k8s:apps/deployments", "helm:releases"} {
		_, err := config.GrantConnections(borrower(readOperations, typ), owner, config.LendEveryType())
		require.Error(t, err, "read of %s", typ)
	}
	_, err := config.GrantConnections(borrower(append([]string{"update"}, readOperations...), fluxGroups...), owner)
	require.NoError(t, err)
}

// The pages draw a connection by the identity that host 0.38.0 gives it and have no look of their own, so an older host is
// offered no release and refuses the plugin by name.
// The lists name fields inside the items of a list, which an older host does not know either: it leaves the whole list out, and says nothing.
// The page of a chart takes parts of the kit that host 0.39.0 is the first to have.
func TestNoReleaseIsForAHostOlderThan0390(t *testing.T) {
	for file, key := range map[string]string{".github/workflows/release.yml": "min-ide-version", ".github/workflows/feature-channel.yaml": "min-ide-version", "plugin.yaml": "min_ide_version"} {
		content, err := os.ReadFile(file)
		require.NoError(t, err)
		lowest := regexp.MustCompile(`(?m)^\s*` + key + `: "?([^"\s]+)"?$`).FindSubmatch(content)
		require.NotNil(t, lowest, file)
		require.True(t, version.MustParseSemantic(string(lowest[1])).AtLeast(version.MustParseSemantic("0.39.0")), "%s: %s", file, lowest[1])
	}
}

// The way back to Omniview 0.36.0 goes through this manifest: 0.36.0 validates the installed plugin.yaml before it
// loads the plugin, and drops a plugin that it refuses, so that no other version of it can be chosen. Its rule for a
// pattern is that of plugin-sdk v0.20.0, pkg/config/connections.go (validPattern): a text without "*", or
// "<prefix>/*" with no other "*". "*" alone is refused.
func TestOmniview036AcceptsEveryExportedPattern(t *testing.T) {
	for _, pattern := range ownManifest(t).Exports.Connections.ResourceTypes {
		literal := pattern != "" && !strings.Contains(pattern, "*")
		prefix, wildcard := strings.CutSuffix(pattern, "/*")
		require.True(t, literal || wildcard && prefix != "" && !strings.Contains(prefix, "*"), "0.36.0 refuses %q", pattern)
	}
}
