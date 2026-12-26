package helm

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	neturl "net/url"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	"helm.sh/helm/v3/pkg/repo"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/helmsources"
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
	}
	for _, address := range []string{"http://charts.test/web.tgz", "file:///etc/passwd", "https://u:p@charts.test/web.tgz", "https://169.254.169.254/latest", "web.tgz", ""} {
		_, err := FetchPublic(t.Context(), address, "1.0.0", "", "")
		require.Equal(t, "UNSUPPORTED", resource.ErrorCode(err), address)
		if address != "https://169.254.169.254/latest" {
			require.Error(t, KeepSource("x", address, "web", "1.0.0"), address)
		}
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

// A kept source has the rules of a stranger's address for ever: when its name leads elsewhere later, and by a redirect.
func TestAKeptSourceNeverLeadsToAPrivateAddress(t *testing.T) {
	sourceFixture(t)
	var asked atomic.Int64
	inside := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { asked.Add(1) }))
	defer inside.Close()
	former := resolveHost
	defer func() { resolveHost = former }()
	resolveHost = func(context.Context, string, string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("203.0.113.9")}, nil // What was looked up says public. What is dialled does not.
	}
	named := strings.Replace(inside.URL, "127.0.0.1", "localhost", 1)
	id, err := sourceList.Keep("charts", named, "web")
	require.NoError(t, err)
	cause, err := sourceList.Refresh(t.Context(), id)
	require.NoError(t, err)
	require.Equal(t, "private", cause)
	file, err := loadRepoFile()
	require.NoError(t, err)
	entry := file.Repositories[0]
	_, err = fetchPackage(t.Context(), entry, named+"/web.tgz")
	require.Equal(t, "UNSUPPORTED", resource.ErrorCode(err))

	registry := strings.Replace(named, "https", "oci", 1) + "/org"
	id, err = sourceList.Keep("registry", registry, "web")
	require.NoError(t, err)
	cause, err = sourceList.Refresh(t.Context(), id)
	require.NoError(t, err)
	require.Equal(t, "private", cause)
	_, err = FetchChart(t.Context(), host.ChartRef{Reference: registry + "/web", Version: "1.0.0"})
	require.Equal(t, "UNSUPPORTED", resource.ErrorCode(err))
	_, _, err = RegistryVersions(t.Context(), registry+"/web")
	require.Equal(t, "UNSUPPORTED", resource.ErrorCode(err))
	require.Zero(t, asked.Load())
}

// The publisher has a newer version than the index that was fetched with the first install.
func TestALaterInstallFetchesTheIndexOnceMore(t *testing.T) {
	sourceFixture(t)
	var asked atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		index := oneChart
		if asked.Add(1) > 1 {
			index = strings.Replace(oneChart, "entries:\n  web:\n", "entries:\n  web:\n  - {name: web, version: 2.0.0, urls: [web-2.0.0.tgz]}\n", 1)
		}
		_, _ = w.Write([]byte(index))
	}))
	defer server.Close()
	to, err := neturl.Parse(server.URL)
	require.NoError(t, err)
	own := t.TempDir()
	sourceList = helmsources.New(helmsources.Options{MaxIndex: maxIndexBytes, Store: func() (*os.Root, error) { return os.OpenRoot(own) }, Client: func(*repo.Entry, *neturl.URL) (*http.Client, error) {
		return &http.Client{Transport: &http.Transport{DialTLSContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return new(net.Dialer).DialContext(ctx, network, to.Host)
		}}}, nil
	}})
	has := func(version string) func() bool {
		return func() bool {
			index, ok, err := loadConfiguredIndex(t.Context(), sourceList.Own(nil)[0].Name)
			return err == nil && ok && index.Has("web", version)
		}
	}
	for _, version := range []string{"1.0.0", "2.0.0", "2.0.0"} {
		require.NoError(t, KeepSource("good", "https://charts.good.test", "web", version))
		require.Eventually(t, has(version), 20*time.Second, 5*time.Millisecond, version)
	}
	require.EqualValues(t, 2, asked.Load(), "what the index has needs none")
}

func TestReservedAddressesAreNotPublic(t *testing.T) {
	for _, address := range []string{"0.1.2.3", "240.0.0.1", "255.255.255.255", "fec0::1", "2002:0a00:0001::1", "168.63.129.16"} {
		require.False(t, isPublic(netip.MustParseAddr(address)), address)
	}
}
