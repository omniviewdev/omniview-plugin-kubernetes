package helm

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	"helm.sh/helm/v3/pkg/repo"
)

// Anybody can list a chart on Artifact Hub, with any address.
func TestAnAddressOfAStrangerIsNeverPrivate(t *testing.T) {
	sourceFixture(t)
	var asked atomic.Int64
	inside := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { asked.Add(1) }))
	defer inside.Close()
	former := resolveHost
	defer func() { resolveHost = former }()
	resolveHost = func(context.Context, string, string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil // Every name of the lab is private.
	}
	named := strings.Replace(inside.URL, "127.0.0.1", "localhost", 1)
	for _, address := range []string{inside.URL + "/web.tgz", named + "/web.tgz", strings.Replace(inside.URL, "https", "oci", 1) + "/web:1.0.0", strings.Replace(named, "https", "oci", 1) + "/web:1.0.0"} {
		_, err := FetchPublic(t.Context(), address, "1.0.0", "", "")
		require.Equal(t, "UNSUPPORTED", resource.ErrorCode(err), address)
		_, _, err = KeepSource(t.Context(), "x", address)
		require.Equal(t, "UNSUPPORTED", resource.ErrorCode(err), address)
	}
	for _, address := range []string{"http://charts.test/web.tgz", "file:///etc/passwd", "https://u:p@charts.test/web.tgz", "https://169.254.169.254/latest", "web.tgz", ""} {
		_, err := FetchPublic(t.Context(), address, "1.0.0", "", "")
		require.Equal(t, "UNSUPPORTED", resource.ErrorCode(err), address)
	}
	client, err := PublicClient()
	require.NoError(t, err)
	_, err = client.Get(named) //nolint:bodyclose,noctx // It has none.
	require.ErrorIs(t, err, errPrivate)
	require.Zero(t, asked.Load())
}

// The registry of a stranger can have the name of one that this machine has a login for.
func TestNoLoginGoesToAnAddressOfAStranger(t *testing.T) {
	configured(t, &repo.Entry{Name: "lab", URL: "oci://ghcr.test/org", Username: "bob", Password: "hunter2"}, &repo.ChartVersion{})
	file, err := loadRepoFile()
	require.NoError(t, err)
	target, err := publicTarget("oci://ghcr.test/org/web")
	require.NoError(t, err)
	way, err := wayToRegistry(t.Context(), file, nil, nobody, target)
	require.NoError(t, err)
	require.False(t, way.login)
	require.Empty(t, way.entry.Username)
	way, err = wayToRegistry(t.Context(), file, nil, nil, target)
	require.NoError(t, err)
	require.Equal(t, "bob", way.entry.Username, "the person's own way keeps it")
}
