package helmcharts

import (
	"context"
	"encoding/hex"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

	"github.com/omniview/kubernetes/pkg/plugin/helm"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/helmsources"
)

var (
	chartName   = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,249}$`)
	versionText = regexp.MustCompile(`^v?[0-9][0-9A-Za-z.+-]{0,127}$`)
	releaseText = regexp.MustCompile(`^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$`)
	digestText  = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
	registryID  = regexp.MustCompile(`^oci:[a-z0-9.-]{1,253}(:[0-9]{1,5})?(/[a-z0-9]([a-z0-9._-]*[a-z0-9])?){0,16}$`)
	// maskedID is the id of a registry in whose path a part can be a token. The hash tells two apart that are shown alike.
	maskedID = regexp.MustCompile(`^(oci:[a-z0-9.-]{1,253}(?::[0-9]{1,5})?(?:/(?:\*\*\*|[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)){1,16})~[0-9a-f]{12}$`)
)

const hubKind = "hub"

const (
	repositoryPrefix = "repo:"
	registryPrefix   = "oci:"
)

// Registry is a source that the plugin keeps itself, because the Helm client has no list of them. Its address is one to
// show.
type Registry struct{ ID, Name, Address string }

// source is a place that charts come from. It has one id everywhere.
type source struct {
	id, label string
	// name is that of the repository in the file of Helm, or on Artifact Hub.
	name string
	// path is where its index is. A registry has none.
	path string
	// address is that of the repository, without a login.
	address string
	// mark tells the whole address of a repository from another one, and of a registry the one that is shown.
	mark string
}

func (s source) registry() bool { return strings.HasPrefix(s.id, registryPrefix) }

func (s source) kind() string {
	switch {
	case s.registry():
		return "registry"
	case strings.HasPrefix(s.id, hubPrefix):
		return hubKind
	}
	return "repository"
}

// reference is the address of a chart in a registry, by the id of the registry: helm knows the whole of a masked one.
func (s source) reference(name string) string {
	return "oci://" + strings.TrimPrefix(s.id, registryPrefix) + "/" + name
}

// registryLabel is the id of a registry as a person reads it, or nothing for a text that is none.
func registryLabel(id string) string {
	if found := maskedID.FindStringSubmatch(id); found != nil {
		id = found[1]
	} else if !registryID.MatchString(id) {
		return ""
	}
	return strings.TrimPrefix(id, registryPrefix)
}

// configured lists every source, by the order of the file of Helm, and then the registries of the plugin.
func (m *Module) configured() ([]source, error) {
	repositories, err := helm.ConfiguredRepositories()
	if err != nil {
		return nil, err
	}
	out := make([]source, 0, len(repositories))
	registry := func(id, name, address string) {
		label := plain(name, 253)
		if label == "" {
			label = registryLabel(id)
		}
		if registryLabel(id) != "" && !slices.ContainsFunc(out, func(s source) bool { return s.id == id }) {
			out = append(out, source{id: id, label: label, address: address, mark: helmsources.AddressMark(address)})
		}
	}
	paths := make([]string, 0, len(repositories))
	for _, r := range repositories {
		if r.Index == "" {
			registry(r.ID, r.Name, r.Address)
			continue
		}
		paths = append(paths, r.Index)
		out = append(out, source{id: repositoryPrefix + r.Name, label: plain(r.Label, 253), name: r.Name, path: r.Index, address: r.Address, mark: r.Mark})
	}
	if m.registries != nil {
		for _, r := range m.registries() {
			registry(r.ID, r.Name, r.Address)
		}
	}
	m.indexes.keep(paths)
	return out, nil
}

func refused(code, field, text string) error {
	return &resource.ResourceOperationError{Code: code, Message: text, Fields: map[string]string{"/" + field: text}}
}

// sourceOf answers the source of an id. A chart can be opened from a registry that nobody configured.
// With a mark it has to be the one with that address: another one can have taken its name.
func (m *Module) sourceOf(id, mark string) (source, error) {
	if hubSource.MatchString(id) {
		if !m.hub.listed() {
			return source{}, errHubRemoved
		}
		return source{id: id, label: hubLabel, name: strings.TrimPrefix(id, hubPrefix)}, nil
	}
	open := registryID.MatchString(id)
	if !open && !strings.HasPrefix(id, repositoryPrefix) && !maskedID.MatchString(id) {
		return source{}, refused("INVALID_INPUT", "source", "This is no source of charts.")
	}
	all, err := m.configured()
	if err != nil {
		return source{}, err
	}
	if at := slices.IndexFunc(all, func(s source) bool { return s.id == id }); at >= 0 {
		if mark != "" && !all[at].registry() && mark != all[at].mark {
			return source{}, refused("CONFLICT", "source", "Source changed")
		}
		return all[at], nil
	}
	if open {
		address := "oci://" + registryLabel(id)
		return source{id: id, label: registryLabel(id), address: address, mark: helmsources.AddressMark(address)}, nil
	}
	return source{}, refused("NOT_FOUND", "source", "This source is not configured.")
}

// ref is one version of a chart.
type ref struct{ Source, Mark, Name, Version, Digest string }

func (r ref) check() error {
	switch {
	case !chartName.MatchString(r.Name):
		return refused("INVALID_INPUT", "name", "This is no name of a chart.")
	case !versionText.MatchString(r.Version):
		return refused("INVALID_INPUT", "version", "Name one exact version.")
	case r.Digest != "" && !digestText.MatchString(r.Digest):
		return refused("INVALID_INPUT", "digest", "Write the digest as sha256: and 64 digits.")
	}
	return nil
}

// place is where the package of a version is now. The index can name another one tomorrow, and the name of a source
// another repository, so what was opened belongs to all of this.
type place struct {
	ref
	source source
	// url and digest are what the index says. A registry says nothing before it is asked.
	url, digest string
	// home is the address of the repository of a chart of Artifact Hub.
	home string
}

func (m *Module) place(ctx context.Context, s source, r ref) (place, error) {
	is := place{ref: r, source: s}
	switch s.kind() {
	case "registry":
		return is, nil
	case hubKind:
		return m.hubPlace(ctx, is)
	}
	x, state, err := m.indexes.load(ctx, s.path)
	if err != nil {
		return is, err
	}
	if state != ready {
		return is, refused("NOT_FOUND", "source", "The index of this source is not here. Refresh the source.")
	}
	c := x.find(r.Name)
	if c == nil {
		return is, refused("NOT_FOUND", "name", "The index of this source has no such chart.")
	}
	at := c.place(r.Version)
	if at < 0 || c.versions[at].url == "" {
		return is, refused("NOT_FOUND", "version", "The index of this source has no such version of the chart.")
	}
	v := c.versions[at]
	if is.url = v.url; v.stated {
		is.digest = hex.EncodeToString(v.digest[:])
	}
	return is, nil
}

func (m *Module) fetch(ctx context.Context, p place) (host.Package, error) {
	switch p.source.kind() {
	case hubKind:
		found, err := m.hub.fetch(ctx, p.url, p.Version, p.digest, hubLabel)
		// Over https the package is compared when it is opened.
		if err == nil && strings.HasPrefix(p.url, "oci://") && p.digest != "" && found.ManifestDigest != "sha256:"+p.digest && digestOf(found.Data) != "sha256:"+p.digest {
			return found, refused("CONFLICT", "digest", "The registry has another package than the one that Artifact Hub states.")
		}
		found.Repository = p.home
		return found, err
	case "registry":
		return helm.FetchChart(ctx, host.ChartRef{Reference: p.source.reference(p.Name), Version: p.Version})
	}
	return helm.FetchIndexed(ctx, host.ChartRef{Repository: p.source.name, Chart: p.Name, Version: p.Version, Mark: p.source.mark}, p.url, p.digest)
}

// tags holds what registries listed for a short time: a page asks again whenever it opens.
type tags struct {
	mu    sync.Mutex
	known map[string]listed
}

type listed struct {
	versions []string
	partial  bool
	until    time.Time
}

const (
	tagsFor  = time.Minute
	tagsKept = 6 * time.Hour // For what does not ask the registry.
	maxKnown = 64
)

func (t *tags) of(ctx context.Context, reference string) (listed, error) {
	now := time.Now()
	t.mu.Lock()
	found, ok := t.known[reference]
	t.mu.Unlock()
	if ok && now.Before(found.until) {
		return found, nil
	}
	versions, partial, err := helm.RegistryVersions(ctx, reference)
	if err != nil {
		return listed{}, err
	}
	found = listed{versions, partial, now.Add(tagsFor)}
	if partial { // The rest may come with the next question.
		return found, nil
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.known == nil || len(t.known) >= maxKnown {
		t.known = make(map[string]listed)
	}
	t.known[reference] = found
	return found, nil
}
