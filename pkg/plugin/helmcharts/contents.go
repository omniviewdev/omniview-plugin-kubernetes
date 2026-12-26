package helmcharts

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/helm"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
)

const (
	// Packages are held so that each tab of a page does not fetch and open one again. A tag of a registry can move, so not for long.
	packageFor = 10 * time.Minute
	// unnamedFor is for one whose digest nobody names, not the source and not who asks.
	unnamedFor      = time.Minute
	maxPackages     = 16
	maxPackageBytes = 64 << 20
)

func hexOf(sum []byte) string { return hex.EncodeToString(sum) }

func digestOf(data []byte) string {
	sum := sha256.Sum256(data)
	return "sha256:" + hexOf(sum[:])
}

// opened is a package, with what is in it once somebody looked.
type opened struct {
	host.Package
	sum  string
	what *helmreleases.ChartPackage
	// unstated says that the source names no digest. A registry always has one for what it gives, and that is no other word for it.
	unstated bool
	size     int
	at       time.Time
}

// other says that these are not the bytes that the source states. They are never held.
func (o *opened) other() bool { return o.Digest != "" && o.Digest != o.sum }

// packages holds what was opened last. Everybody who asks for the same one waits for one fetch.
type packages struct {
	mu     sync.Mutex
	opened []*slot // the one that was used last at the end
}

type slot struct {
	is   place
	busy chan struct{} // holds one: who fetches or opens it
	*opened
}

func (p *packages) slot(is place) *slot {
	p.mu.Lock()
	defer p.mu.Unlock()
	at := slices.IndexFunc(p.opened, func(s *slot) bool { return s.is == is })
	if at < 0 {
		p.opened = append(p.opened, &slot{is: is, busy: make(chan struct{}, 1)})
		p.trim()
	} else {
		used := p.opened[at]
		p.opened = append(slices.Delete(p.opened, at, at+1), used)
	}
	return p.opened[len(p.opened)-1]
}

// trim lets the oldest go, and never the last. It is called with the lock held.
func (p *packages) trim() {
	size, from := 0, len(p.opened)
	for i, s := range slices.Backward(p.opened) {
		if s.opened != nil {
			size += s.size
		}
		if i != len(p.opened)-1 && (size > maxPackageBytes || len(p.opened)-i > maxPackages) {
			break
		}
		from = i
	}
	p.opened = slices.Delete(p.opened, 0, from)
}

// find answers where the package of a version is now.
func (m *Module) find(ctx context.Context, r ref) (place, error) {
	if err := r.check(); err != nil {
		return place{}, err
	}
	from, err := m.sourceOf(r.Source, r.Mark)
	if err != nil {
		return place{}, err
	}
	r.Digest, r.Mark = "", ""
	return m.place(ctx, from, r)
}

// get answers a package that is held, or fetches it: once for the page of a chart, its values and the plans with it.
// What the page needs besides is read in a process of its own, for one that describes. When neither the source nor digest names the
// one that is held, another one can have the same version by now: a page takes it for a minute, and a plan not at all.
func (m *Module) get(ctx context.Context, is place, describes, plans bool, digest string) (*opened, error) {
	s := m.packages.slot(is)
	select {
	case s.busy <- struct{}{}:
		defer func() { <-s.busy }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	m.packages.mu.Lock()
	held := s.opened
	m.packages.mu.Unlock()
	named := held != nil && (is.digest != "" || digest != "" && (digest == held.sum || digest == held.ManifestDigest))
	usable := held != nil && (named && time.Since(held.at) <= packageFor || !named && !plans && time.Since(held.at) <= unnamedFor)
	if usable && (held.what != nil || !describes) {
		return held, nil
	}
	next := &opened{}
	if usable {
		*next = *held
	} else {
		found, err := m.fetch(ctx, is)
		if err != nil {
			return nil, err
		}
		*next = opened{Package: found, sum: digestOf(found.Data), at: time.Now(), unstated: is.source.kind() == hubKind && is.digest == "", size: len(found.Data)}
		if next.other() {
			return next, nil
		}
	}
	var problem error
	if describes {
		problem = next.describe(ctx, is.ref)
	}
	m.packages.mu.Lock()
	s.opened = next // One that cannot be described is as good for a plan, which says itself what is wrong with it.
	m.packages.trim()
	m.packages.mu.Unlock()
	return next, problem
}

func (o *opened) describe(ctx context.Context, r ref) error {
	what, err := helmreleases.DescribeChart(ctx, o.Data)
	if err != nil {
		return err
	}
	if what.Name != r.Name || strings.TrimPrefix(what.Version, "v") != strings.TrimPrefix(r.Version, "v") {
		return refused("CONFLICT", "version", "The package says that it is another chart or version.")
	}
	o.what = what
	for _, text := range what.Texts {
		o.size += len(text)
	}
	return nil
}

// open answers a package with what is in it, whose digest is the one that its source and the caller state.
func (m *Module) open(ctx context.Context, r ref) (*opened, error) {
	is, err := m.find(ctx, r)
	if err != nil {
		return nil, err
	}
	held, err := m.get(ctx, is, true, false, r.Digest)
	if err != nil {
		return nil, err
	}
	if held.other() {
		return nil, refused("CONFLICT", "digest", "The package is not the one that its source states: the digest differs. It was not opened.")
	}
	if r.Digest != "" && r.Digest != held.sum && r.Digest != held.ManifestDigest {
		return nil, refused("CONFLICT", "digest", "The package does not have the digest that was asked for.")
	}
	return held, nil
}

// Chart answers a package for a plan, which compares the digests itself. It is the one that the page of the chart shows,
// as long as that is held and the plan or the source names its digest.
func (m *Module) Chart(ctx context.Context, r host.ChartRef) (host.Package, error) {
	if r.Hub {
		return m.hubChart(ctx, r)
	}
	of := ref{Source: repositoryPrefix + r.Repository, Mark: r.Mark, Name: r.Chart, Version: r.Version}
	if at := strings.LastIndex(r.Reference, "/"); at >= 0 {
		of = ref{Source: registryPrefix + strings.TrimPrefix(r.Reference[:at], "oci://"), Name: r.Reference[at+1:], Version: r.Version}
	}
	is, err := m.find(ctx, of)
	if err != nil {
		return helm.FetchChart(ctx, r) // It says why there is none in the words of a plan.
	}
	held, err := m.get(ctx, is, false, true, r.Digest)
	if err != nil {
		return host.Package{}, err
	}
	out := held.Package
	if r.Reference != "" {
		out.Origin = r.Reference
	}
	return out, nil
}

// address answers a web address that a person can be shown, or nothing.
func address(text string) string {
	at, err := url.Parse(text)
	if err != nil || at.Scheme != "https" && at.Scheme != "http" || at.Host == "" || at.User != nil {
		return ""
	}
	return text
}

func (o *opened) answer(cluster string) map[string]any {
	p := o.what
	sources := make([]string, 0, len(p.Sources))
	for _, text := range p.Sources {
		if text = address(text); text != "" {
			sources = append(sources, text)
		}
	}
	stated := "none"
	if o.Digest != "" && !o.unstated {
		stated = "matches"
	}
	more := make(map[string]any)
	for name, count := range p.More {
		if count != 0 {
			more[name] = int64(count)
		}
	}
	return map[string]any{
		"name": p.Name, "version": p.Version, "appVersion": p.AppVersion, "description": p.Description, "type": p.Type, "deprecated": p.Deprecated,
		"kubeVersion": p.KubeVersion, "fits": fits(p.KubeVersion, cluster, true), "cluster": cluster, "home": address(p.Home), "icon": facts.IconAddress(p.Icon), "sources": manifests.List(sources), "keywords": manifests.List(p.Keywords),
		"maintainers": each(p.Maintainers, func(m chartMaintainer) map[string]any {
			return map[string]any{"name": m.Name, "email": m.Email, "url": address(m.URL)}
		}),
		"licence": map[string]any{"text": p.Licence.Text, "path": p.Licence.Path},
		"dependencies": each(p.Dependencies, func(d chartPart) map[string]any {
			return map[string]any{"name": d.Name, "alias": d.Alias, "version": d.Version, "locked": d.Locked, "repository": d.Repository, "condition": d.Condition, "tags": manifests.List(d.Tags), "included": d.Included}
		}),
		"crds": each(p.CRDs, func(d chartDefinition) map[string]any {
			return map[string]any{"name": d.Name, "kind": d.Kind, "versions": manifests.List(d.Versions), "path": d.Path}
		}),
		"images":     each(p.Images, func(i chartImage) map[string]any { return map[string]any{"image": i.Image, "path": i.Path} }),
		"imagesFrom": "defaults",
		"fields": each(p.Fields, func(f chartField) map[string]any {
			return map[string]any{"path": f.Path, "type": f.Type, "typed": f.Typed, "only": f.Only, "description": f.Description, "required": f.Required, "default": f.Default, "enum": manifests.List(f.Enum), "line": int64(f.Line), "from": f.From}
		}),
		"closed": manifests.List(p.Closed), "remoteSchema": p.RemoteSchema,
		"files": each(p.Files, func(f chartFile) map[string]any {
			return map[string]any{"path": f.Path, "kind": f.Kind, "size": int64(f.Size), "state": f.State}
		}),
		"more": more, "address": o.Address, "host": hostOf(cmp.Or(o.Repository, o.Address)),
		"trust": map[string]any{"digest": o.sum, "stated": stated, "manifestDigest": o.ManifestDigest, "provenance": o.Signature},
	}
}

func each[T any](of []T, tell func(T) map[string]any) []any {
	out := make([]any, len(of))
	for i, one := range of {
		out[i] = tell(one)
	}
	return out
}

func (o *opened) file(path string) (map[string]any, error) {
	at := slices.IndexFunc(o.what.Files, func(f chartFile) bool { return f.Path == path })
	if at < 0 {
		return nil, refused("NOT_FOUND", "path", "The chart has no such file.")
	}
	return map[string]any{"path": path, "state": o.what.Files[at].State, "text": o.what.Texts[path]}, nil
}

// compare answers what changed from one version to another.
func (m *Module) compare(ctx context.Context, r ref, from, to string) (map[string]any, error) {
	if from == to {
		return nil, refused("INVALID_INPUT", "to", "Choose two different versions.")
	}
	var both [2]*opened
	for i, version := range []string{from, to} {
		one, err := m.open(ctx, ref{Source: r.Source, Mark: r.Mark, Name: r.Name, Version: version})
		if err != nil {
			return nil, err
		}
		both[i] = one
	}
	changed, err := helmreleases.CompareCharts(ctx, both[0].Data, both[1].Data)
	if err != nil {
		return nil, err
	}
	told := func(c chartChanges) map[string]any {
		return map[string]any{"more": int64(c.More), "items": each(c.Items, func(one chartChange) map[string]any {
			return map[string]any{"path": one.Path, "change": one.Change, "before": one.Before, "after": one.After}
		})}
	}
	return map[string]any{
		"values": told(changed.Values), "schema": told(changed.Schema), "templates": told(changed.Templates), "images": told(changed.Images), "dependencies": told(changed.Dependencies),
	}, nil
}
