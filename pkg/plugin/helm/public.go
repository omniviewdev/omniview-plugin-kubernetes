package helm

import (
	"context"
	"net/http"
	neturl "net/url"
	"strings"
	"sync"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"helm.sh/helm/v3/pkg/registry"
	"helm.sh/helm/v3/pkg/repo"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
)

// What Artifact Hub names was chosen by nobody here: anybody can list a chart there. So such an address gets no login of
// this machine, has to be public, and is asked over https alone. A repository that a person configured has other rules.

// nobody stands for the host that no person chose.
var nobody = new(neturl.URL)

var errNotPublic = resource.NewError("UNSUPPORTED", "This package is not at a public address over https or oci.")

// publicTarget reads an address that a stranger names.
func publicTarget(address string) (*neturl.URL, error) {
	target, err := neturl.Parse(address)
	if err != nil || target.Hostname() == "" || target.User != nil || target.Scheme != "https" && target.Scheme != registry.OCIScheme {
		return nil, errNotPublic
	}
	return target, nil
}

// PublicClient asks public addresses without any login, and follows no redirect.
func PublicClient() (*http.Client, error) {
	client, err := repositoryClient(new(repo.Entry), nobody)
	if err != nil {
		return nil, err
	}
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return client, nil
}

// FetchPublic gets the package of a version from an address that a stranger names. digest is the one that is stated of a
// package over https, or nothing. A registry names what it has by its own digest.
func FetchPublic(ctx context.Context, address, version, digest, origin string) (host.Package, error) {
	target, err := publicTarget(address)
	if err != nil {
		return host.Package{}, err
	}
	ctx, cancel := context.WithTimeout(ctx, packageTimeout)
	defer cancel()
	if target.Scheme == registry.OCIScheme {
		reference, _ := splitTag(target.String())
		return fetchFromRegistry(ctx, nil, nil, nobody, reference, version, origin)
	}
	client, err := repositoryClient(new(repo.Entry), nobody)
	if err != nil {
		return host.Package{}, err
	}
	out, err := fetchOver(ctx, client, new(repo.Entry), nobody, target)
	if err != nil {
		return host.Package{}, err
	}
	out.Origin = origin
	if digest != "" {
		out.Digest = "sha256:" + digest
	}
	return out, nil
}

// keeping are the sources whose index is on its way. Nobody waits for them but who ends what they read.
var keeping sync.WaitGroup

// KeepSource puts a source that Artifact Hub names into the plugin's own list. When what is stored of it does not have the
// chart in this version, its index is fetched, or its registry asked for the versions, behind the back of whoever waits
// for an install. It answers the id of the source.
func KeepSource(name, address, chart, version string) (string, error) {
	if _, err := publicTarget(address); err != nil {
		return "", err
	}
	id, err := sourceList.Keep(strings.TrimSpace(name), address, chart)
	if err != nil {
		return "", err
	}
	source, indexed := strings.CutPrefix(id, "repo:")
	keeping.Go(func() {
		ctx := context.Background()
		if indexed {
			if index, ok, err := loadConfiguredIndex(ctx, source); err == nil && ok && index.Has(chart, version) {
				return
			}
		}
		_, _ = sourceList.Refresh(ctx, id) // It has a limit of its own, and the list says what came of it.
	})
	return id, nil
}
