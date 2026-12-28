package helm

import (
	"context"
	"errors"
	"net/http"
	neturl "net/url"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/Masterminds/semver/v3"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"helm.sh/helm/v3/pkg/cli"
	"helm.sh/helm/v3/pkg/helmpath"
	"helm.sh/helm/v3/pkg/registry"
	"helm.sh/helm/v3/pkg/repo"
	remote "oras.land/oras-go/v2/registry/remote"
	"oras.land/oras-go/v2/registry/remote/auth"
	"oras.land/oras-go/v2/registry/remote/credentials"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/helmsources"
)

const (
	tagsTimeout = 30 * time.Second
	maxTags     = 10_000
	maxTagPages = 100
)

// Configured is a repository of the Helm client of this machine, without its login.
type Configured struct {
	// ID is that of the list of chart sources.
	ID, Name string
	// Label is the name that a person knows.
	Label string
	// Address is one to show.
	Address string
	// Mark tells the whole address from another one (helmsources.AddressMark).
	Mark string
	// Index is where the client keeps the index. A registry has none.
	Index string
}

// ConfiguredRepositories lists the repositories of the Helm client of this machine.
func ConfiguredRepositories() ([]Configured, error) {
	file, err := loadRepoFile()
	if err != nil {
		return nil, resource.NewError("UNAVAILABLE", "The list of repositories of the Helm client cannot be read.")
	}
	cache := cli.New().RepositoryCache
	out := make([]Configured, 0, len(file.Repositories))
	for _, entry := range file.Repositories {
		if entry == nil {
			continue
		}
		one := Configured{ID: helmsources.IDOf(entry), Name: entry.Name, Label: sourceList.Title(entry), Address: publicURL(entry.URL), Mark: helmsources.AddressMark(entry.URL)}
		if !registry.IsOCI(entry.URL) {
			one.Index = filepath.Join(cache, helmpath.CacheIndexFile(entry.Name))
		}
		out = append(out, one)
	}
	return out, nil
}

// FetchIndexed gets a package from the address that the index of a configured repository gives, as FetchChart does.
func FetchIndexed(ctx context.Context, ref host.ChartRef, url, digest string) (host.Package, error) {
	ctx, cancel := context.WithTimeout(ctx, packageTimeout)
	defer cancel()
	file, err := loadRepoFile()
	if err != nil {
		return host.Package{}, resource.NewError("UNAVAILABLE", "The list of repositories of the Helm client cannot be read.")
	}
	entry := file.Get(ref.Repository)
	if entry == nil {
		return host.Package{}, chartRefusal("NOT_FOUND", "source", "No repository of this name is configured.")
	}
	if ref.Mark != "" && ref.Mark != helmsources.AddressMark(entry.URL) {
		return host.Package{}, chartRefusal("CONFLICT", "source", "Source changed")
	}
	return fetchIndexed(ctx, file, entry, ref, url, digest)
}

// ErrNoTags says that a registry does not serve the list of tags.
var ErrNoTags = errors.New("the registry does not list tags")

var (
	errEnoughTags = errors.New("enough tags")
	exactVersion  = regexp.MustCompile(`^v?[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$`)
)

// RegistryVersions lists the tags of a chart in a registry that are versions, the newest first, with the logins that the
// Helm client of this machine has. A registry tells nothing else of them. partial says that it has more tags than these.
func RegistryVersions(ctx context.Context, reference string) (versions []string, partial bool, _ error) {
	ctx, cancel := context.WithTimeout(ctx, tagsTimeout)
	defer cancel()
	file, err := loadRepoFile()
	if err != nil {
		return nil, false, resource.NewError("UNAVAILABLE", "The list of repositories of the Helm client cannot be read.")
	}
	whole, ok := sourceList.Whole(reference)
	if !ok {
		return nil, false, chartRefusal("NOT_FOUND", "source", "This registry is not in the list of chart sources any more.")
	}
	target, err := neturl.Parse(whole)
	if err != nil || target.Host == "" {
		return nil, false, chartRefusal("INVALID_INPUT", "source", "This is no address of a chart in a registry.")
	}
	target.User = nil
	way, err := wayToRegistry(ctx, file, nil, nil, target)
	if err != nil {
		return nil, false, err
	}
	defer way.client.CloseIdleConnections()
	repository, err := remote.NewRepository(target.Host + target.Path)
	if err != nil {
		return nil, false, chartRefusal("INVALID_INPUT", "source", "This is no address of a chart in a registry.")
	}
	asking := &auth.Client{Client: way.client}
	if way.login {
		if asking.Credential, err = registryLogin(way.entry, target.Host); err != nil {
			return nil, false, resource.NewError("UNAVAILABLE", "The logins of the Helm client for registries cannot be read.")
		}
	}
	repository.PlainHTTP, repository.Client = way.plainHTTP, asking
	seen, pages := 0, 0
	found := make(map[string]*semver.Version)
	err = repository.Tags(ctx, "", func(tags []string) error {
		for _, tag := range tags {
			// A tag cannot have the plus of a version, so Helm writes another sign.
			if text := strings.ReplaceAll(tag, "_", "+"); exactVersion.MatchString(text) {
				if version, err := semver.NewVersion(text); err == nil {
					found[text] = version
				}
			}
		}
		if seen, pages = seen+len(tags), pages+1; seen >= maxTags || pages >= maxTagPages {
			return errEnoughTags
		}
		return nil
	})
	if err != nil && len(found) == 0 && !errors.Is(err, errEnoughTags) { // What was listed before a failure is still true.
		switch code := int(way.bounded.code.Load()); {
		case way.bounded.tooLarge.Load(), code == http.StatusMethodNotAllowed, code == http.StatusNotImplemented, code == http.StatusBadRequest:
			return nil, false, ErrNoTags
		default:
			return nil, false, fetchFailure(ctx, err, code, way.bounded.login.Load())
		}
	}
	out := make([]string, 0, len(found))
	for text := range found {
		out = append(out, text)
	}
	slices.SortFunc(out, func(a, b string) int {
		if order := found[b].Compare(found[a]); order != 0 {
			return order
		}
		return strings.Compare(a, b)
	})
	return out, err != nil, nil
}

// registryLogin finds a login as the Helm client does: that of the configured repository for its own host, then where the
// Helm and Docker clients keep theirs.
func registryLogin(entry *repo.Entry, host string) (auth.CredentialFunc, error) {
	if entry.Username != "" && entry.Password != "" {
		return auth.StaticCredential(host, auth.Credential{Username: entry.Username, Password: entry.Password}), nil
	}
	options := credentials.StoreOptions{DetectDefaultNativeStore: true}
	store, err := credentials.NewStore(cli.New().RegistryConfig, options)
	if err != nil {
		return nil, err
	}
	if docker, err := credentials.NewStoreFromDocker(options); err == nil {
		return credentials.Credential(credentials.NewStoreWithFallbacks(store, docker)), nil
	}
	return credentials.Credential(store), nil
}
