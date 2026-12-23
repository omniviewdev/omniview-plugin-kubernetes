package resource

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/connid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"

	logging "github.com/omniviewdev/plugin-sdk/log"
	"github.com/omniviewdev/plugin-sdk/pkg/ident"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	pkgsettings "github.com/omniviewdev/plugin-sdk/settings"
	"github.com/omniviewdev/plugin-sdk/settings/settingstest"
)

// claims is what each connection of a list says it was called, under "file context".
func claims(connections []types.Connection) map[string]types.FormerIDs {
	out := make(map[string]types.FormerIDs, len(connections))
	for _, connection := range connections {
		path, _ := connection.Data["kubeconfig"].(string)
		name, _ := connection.Data[connid.DataKeyContext].(string)
		out[filepath.Base(path)+" "+name] = connection.FormerIDs
	}
	return out
}

// A connection was called by its context's name before its id was derived from the file too. The plugin says so of every
// connection it lists, and that it does, so that a host keeps what a person set under the old id.
func TestEveryListedConnectionClaimsItsContextName(t *testing.T) {
	dir := t.TempDir()
	first, second := filepath.Join(dir, "team-a"), filepath.Join(dir, "team-b")
	arn := "arn:aws:eks:us-east-1:" + eksAccount + ":cluster/hm2-ops"
	writeInventoryKubeconfig(t, first, "https://10.0.0.1:6443", "prod", arn)
	writeInventoryKubeconfig(t, second, "https://10.0.0.2:6443", "prod")
	provider, err := newKubernetesProvider(zap.NewNop().Sugar(), func(string) {})
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, provider.Close()) })
	ctx := connectionTestSession(context.Background(), first, second)

	features, err := provider.Features(ctx)
	require.NoError(t, err)
	assert.Contains(t, features.Traits, resourcev2.FeatureConnectionFormerIDs)
	connections, err := provider.LoadConnections(ctx)
	require.NoError(t, err)

	assert.Equal(t, map[string]types.FormerIDs{
		"team-a prod":   {"prod"},
		"team-b prod":   {"prod"},
		"team-a " + arn: {arn},
	}, claims(connections))
}

// nextSnapshot is the next list the watch sends that holds want connections.
func nextSnapshot(t *testing.T, updates <-chan []types.Connection, want int) []types.Connection {
	t.Helper()
	deadline := time.After(10 * time.Second)
	for {
		select {
		case snapshot, open := <-updates:
			require.True(t, open)
			if len(snapshot) == want {
				return snapshot
			}
		case <-deadline:
			t.Fatalf("no list of %d connections", want)
		}
	}
}

func TestAWatchedListClaimsContextNames(t *testing.T) {
	dir := t.TempDir()
	first, second := filepath.Join(dir, "first"), filepath.Join(dir, "second")
	writeConnectionTestConfig(t, first, "before")
	writeConnectionTestConfig(t, second, "added")
	config := &settingstest.StubProvider{StringSlices: map[string][]string{"kubeconfigs": {first}}}
	ctx, cancel := context.WithCancel(resourcev2.WithSession(context.Background(), resourcev2.Session{PluginConfig: config}))
	defer cancel()
	p := &kubeConnectionProvider{logger: zap.NewNop().Sugar()}
	updates, err := p.WatchConnections(ctx)
	require.NoError(t, err)
	assert.Equal(t, map[string]types.FormerIDs{"first before": {"before"}}, claims(nextSnapshot(t, updates, 1)))

	// The watched file is replaced.
	replacement := filepath.Join(dir, "replacement")
	writeInventoryKubeconfig(t, replacement, "https://10.0.0.1:6443", "after", "other")
	require.NoError(t, os.Rename(replacement, first))
	assert.Equal(t, map[string]types.FormerIDs{"first after": {"after"}, "first other": {"other"}},
		claims(nextSnapshot(t, updates, 2)))

	// The setting gains a file.
	config.StringSlices["kubeconfigs"] = []string{first, second}
	require.NoError(t, config.Publish(ctx, pkgsettings.NewChangeSet(map[string]pkgsettings.Change{
		"kubeconfigs": {Old: []string{first}, New: []string{first, second}},
	})))
	assert.Equal(t, map[string]types.FormerIDs{"first after": {"after"}, "first other": {"other"}, "second added": {"added"}},
		claims(nextSnapshot(t, updates, 3)))
}

// linkTo makes a link to the kubeconfig at path, and skips the test where the file system makes none.
func linkTo(t *testing.T, path, link string) {
	t.Helper()
	if err := os.Symlink(path, link); err != nil {
		t.Skip("this file system makes no link: " + err.Error())
	}
}

// One file that is reached by several configured paths is listed once, under the id of the first. The ids of the other
// paths are claimed by it, so that what a person set under one of them holds when the order of the paths, or which of them
// are configured, changes which id is listed.
func TestAContextReachedByTwoPathsClaimsTheIdOfEach(t *testing.T) {
	dir := t.TempDir()
	file, link := filepath.Join(dir, "config"), filepath.Join(dir, "link")
	writeInventoryKubeconfig(t, file, "https://10.0.0.1:6443", "prod")
	linkTo(t, file, link)

	for loaderName, load := range inventoryLoaders(t) {
		alone := func(path string) types.Connection {
			listed := load(path)
			require.Len(t, listed, 1, loaderName)
			return listed[0]
		}
		both := func(first, second string) types.Connection {
			listed := load(first, second)
			require.Len(t, listed, 1, loaderName)
			return listed[0]
		}
		ofFile, ofLink := alone(file).ID, alone(link).ID
		require.NotEqual(t, ofFile, ofLink, loaderName)

		// The link is added before the file.
		linkFirst := both(link, file)
		assert.Equal(t, ofLink, linkFirst.ID, loaderName)
		assert.Equal(t, types.FormerIDs{"prod", ofFile}, linkFirst.FormerIDs, loaderName)
		// The two are reordered.
		fileFirst := both(file, link)
		assert.Equal(t, ofFile, fileFirst.ID, loaderName)
		assert.Equal(t, types.FormerIDs{"prod", ofLink}, fileFirst.FormerIDs, loaderName)
		// The first is removed: the id that is left was claimed, so the host has what was set written under it.
		assert.Contains(t, fileFirst.FormerIDs, ofLink, loaderName)
		// One path listed twice is one id, which claims no other.
		assert.Equal(t, types.FormerIDs{"prod"}, both(file, file).FormerIDs, loaderName)
	}
}

// A connection that is reached by more paths than it can claim would be listed with an incomplete claim, so its context is
// left out, and that is said without the name.
func TestAContextReachedByMorePathsThanItCanClaimIsNotListed(t *testing.T) {
	sink := captureConnectionLogs(t)
	dir := t.TempDir()
	file := filepath.Join(dir, "config")
	writeInventoryKubeconfig(t, file, "https://10.0.0.1:6443", "canary")
	paths := []string{file}
	// The context's name is one claim: the other paths may be one fewer than the most.
	for i := range types.MaxFormerIDs {
		link := filepath.Join(dir, fmt.Sprintf("link-%d", i))
		linkTo(t, file, link)
		paths = append(paths, link)
	}
	p := &kubeConnectionProvider{logger: zap.NewNop().Sugar()}

	within, err := p.loadConnectionsFromPaths(paths[:types.MaxFormerIDs])
	require.NoError(t, err)
	require.Len(t, within, 1)
	assert.Len(t, within[0].FormerIDs, types.MaxFormerIDs)

	past, err := p.loadConnectionsFromPaths(paths)
	require.NoError(t, err)
	assert.Empty(t, past)
	records := sink.Records()
	assert.True(t, slices.ContainsFunc(records, func(record logging.Record) bool {
		return record.Message == "kubeconfig contexts left out: more paths reach their file than can be claimed"
	}), "it is said in the log")
	assert.NotContains(t, fmt.Sprint(records), "canary", "without the name")
}

// A host that trusts the claims applies no rule saved under another id, so a connection whose old id cannot be said is not
// listed at all, and one oversized name costs no other connection. A context with no name had no old id a rule could be
// saved under, and claims none.
func TestAContextWhoseNameCannotBeClaimedIsNotListed(t *testing.T) {
	sink := captureConnectionLogs(t)
	longest := strings.Repeat("n", ident.MaxConnectionIDBytes)
	oversized := "canary" + strings.Repeat("n", ident.MaxConnectionIDBytes)
	path := filepath.Join(t.TempDir(), "config")
	writeInventoryKubeconfig(t, path, "https://10.0.0.1:6443", "prod", longest, oversized, "")
	provider, err := newKubernetesProvider(zap.NewNop().Sugar(), func(string) {})
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, provider.Close()) })

	connections, err := provider.LoadConnections(connectionTestSession(context.Background(), path))

	require.NoError(t, err, "the list is accepted")
	listed := claims(connections)
	assert.Equal(t, map[string]types.FormerIDs{"config prod": {"prod"}, "config " + longest: {longest}, "config ": nil}, listed)
	records := sink.Records()
	assert.True(t, slices.ContainsFunc(records, func(record logging.Record) bool {
		return record.Message == "kubeconfig contexts left out: their names cannot be claimed as former ids"
	}), "it is said in the log")
	assert.NotContains(t, fmt.Sprint(records), "canary", "without the name")
}
