package resource

import (
	"testing"

	"github.com/stretchr/testify/require"
)

// A server before 1.13 ignores a dry run and stores what it was asked only to try. The plugin offers a preview for a
// connection only when the server has said a release that honours one, from 1.18; a release it did not say, or said as
// what is not a version, is a release the plugin cannot rely on.
func TestNativeReleaseServesADryRunFromTheFloor(t *testing.T) {
	for _, tc := range []struct {
		gitVersion string
		known      bool
		serves     bool
	}{
		{"v1.18.0", true, true},
		{"v1.18.20", true, true},
		{"v1.19.0", true, true},
		{"v1.34.0", true, true},
		{"v1.31.4-eks-aeac579", true, true},
		{"v1.30.2-gke.1000000", true, true},
		{"v1.29.3+k3s1", true, true},
		{"v1.35.0-vendor", true, true},
		{"v1.34.0-rc.1", true, true},
		{"1.34", true, true},
		{"v1.100.0", true, true}, // A minor is a number: 100 is after 18.
		{"v2.0.0", true, true},
		{"v1.17.17", true, false},
		{"v1.13.0", true, false},
		{"v1.12.10", true, false},
		{"v1.9.11", true, false}, // A minor is a number: 9 is before 18.
		{"v0.0.0-master+$Format:%H$", true, false},
		{"", false, false},
		{" ", false, false},
		{"garbage", false, false},
		{"latest", false, false},
		{"v1", false, false},
		{"v1.", false, false},
		{"1.x", false, false},
		{"v-1.34.0", false, false},
		{"v1.99999999999999999999.0", false, false},
	} {
		t.Run(tc.gitVersion, func(t *testing.T) {
			release := nativeReleaseOf(tc.gitVersion)
			require.Equal(t, tc.known, release.known())
			require.Equal(t, tc.serves, release.servesDryRun())
		})
	}
	t.Run("a release that was not read serves none", func(t *testing.T) {
		require.False(t, nativeRelease{}.known())
		require.False(t, nativeRelease{}.servesDryRun())
		var none *nativeIdentity
		require.False(t, none.releaseOf().servesDryRun(), "a catalog assembled without an identity declares no preview")
	})
}

func serveVersion(f *refreshHTTPFixture, gitVersion string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if gitVersion == "" {
		delete(f.documents, "/version")
		return
	}
	f.documents["/version"] = `{"major":"1","minor":"34","gitVersion":"` + gitVersion + `","platform":"linux/arm64"}`
}

// The release of the server is read when the connection starts, with the facts of the cluster that are read once. A
// refresh carries it forward, and asks again only while the server has not said one: a connection that started while the
// server could not answer is not left without previews until it is started again.
func TestNativeCatalogReadsTheReleaseOfTheServer(t *testing.T) {
	releaseOf := func(p *kubernetesProvider, id string) nativeRelease {
		p.mu.RLock()
		defer p.mu.RUnlock()
		return p.catalogs[id].release
	}
	catalogOf := func(p *kubernetesProvider, id string) *nativeCatalogSnapshot {
		p.mu.RLock()
		defer p.mu.RUnlock()
		return p.catalogs[id]
	}

	t.Run("a release that was said is read once, and a refresh carries it", func(t *testing.T) {
		f, client := newRefreshHTTPFixture(t)
		serveVersion(f, "v1.34.0-eks-aeac579")
		p := refreshTestProvider()
		ctx, connection := refreshTestContext("said")
		require.NoError(t, p.startNativeConnection(ctx, connection, client))
		t.Cleanup(func() { p.retireNativeCatalog(connection.ID, client) })
		require.Equal(t, 1, f.count("/version"))
		require.True(t, releaseOf(p, connection.ID).servesDryRun())

		before := f.count("")
		expireRefresh(p, connection.ID)
		require.NoError(t, p.refreshNativeCatalog(ctx, connection.ID, client))
		require.Greater(t, f.count(""), before, "the refresh read the cluster")
		require.Equal(t, 1, f.count("/version"), "and did not ask for the release again")
		require.True(t, releaseOf(p, connection.ID).servesDryRun())
	})
	t.Run("a release that is too old is a release that was said", func(t *testing.T) {
		f, client := newRefreshHTTPFixture(t)
		serveVersion(f, "v1.12.10")
		p := refreshTestProvider()
		ctx, connection := refreshTestContext("old")
		require.NoError(t, p.startNativeConnection(ctx, connection, client))
		t.Cleanup(func() { p.retireNativeCatalog(connection.ID, client) })
		require.True(t, releaseOf(p, connection.ID).known())
		require.False(t, releaseOf(p, connection.ID).servesDryRun())

		expireRefresh(p, connection.ID)
		require.NoError(t, p.refreshNativeCatalog(ctx, connection.ID, client))
		require.Equal(t, 1, f.count("/version"), "an old server is not asked again: it said")
		require.False(t, releaseOf(p, connection.ID).servesDryRun())
	})
	t.Run("a server that did not say is asked again, and the catalog follows what it says", func(t *testing.T) {
		f, client := newRefreshHTTPFixture(t)
		serveVersion(f, "") // No answer: /version is not found.
		p := refreshTestProvider()
		ctx, connection := refreshTestContext("silent")
		require.NoError(t, p.startNativeConnection(ctx, connection, client))
		t.Cleanup(func() { p.retireNativeCatalog(connection.ID, client) })
		require.Equal(t, 1, f.count("/version"))
		require.False(t, releaseOf(p, connection.ID).known())
		silent := catalogOf(p, connection.ID)

		expireRefresh(p, connection.ID)
		require.NoError(t, p.refreshNativeCatalog(ctx, connection.ID, client))
		require.Equal(t, 2, f.count("/version"), "asked again")
		require.False(t, releaseOf(p, connection.ID).known())
		require.Same(t, silent, catalogOf(p, connection.ID), "nothing changed, so nothing is installed")

		serveVersion(f, "v1.34.0")
		expireRefresh(p, connection.ID)
		require.NoError(t, p.refreshNativeCatalog(ctx, connection.ID, client))
		require.Equal(t, 3, f.count("/version"))
		require.True(t, releaseOf(p, connection.ID).servesDryRun(), "the release it says now is the one the catalog is built for")
		require.NotSame(t, silent, catalogOf(p, connection.ID), "the catalog that was built without it is replaced")

		expireRefresh(p, connection.ID)
		require.NoError(t, p.refreshNativeCatalog(ctx, connection.ID, client))
		require.Equal(t, 3, f.count("/version"), "and is not asked once it has said")
	})
	t.Run("a server that says what is not a version is asked again", func(t *testing.T) {
		f, client := newRefreshHTTPFixture(t)
		serveVersion(f, "latest")
		p := refreshTestProvider()
		ctx, connection := refreshTestContext("odd")
		require.NoError(t, p.startNativeConnection(ctx, connection, client))
		t.Cleanup(func() { p.retireNativeCatalog(connection.ID, client) })
		require.False(t, releaseOf(p, connection.ID).known())
		require.False(t, releaseOf(p, connection.ID).servesDryRun())

		expireRefresh(p, connection.ID)
		require.NoError(t, p.refreshNativeCatalog(ctx, connection.ID, client))
		require.Equal(t, 2, f.count("/version"))
	})
}
