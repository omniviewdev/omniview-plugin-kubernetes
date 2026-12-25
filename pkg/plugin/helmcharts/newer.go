package helmcharts

import (
	"cmp"
	"context"
	"slices"
	"strings"
	"time"

	"github.com/Masterminds/semver/v3"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// maxInstalled is how many installed charts one request names. A reader with more asks again.
const maxInstalled = 500

type installed struct{ name, version, app string }

// wanted is an installed chart that a newer version is sought for, on a cluster with this Kubernetes.
type wanted struct {
	installed
	kube string
}

// is says whether a version of a source can be the installed one: the same number, and the same version of the app where
// both state one.
func (c installed) is(v version) bool {
	app := plain(c.app, manifests.MaxText)
	return v.text == c.version && (app == "" || v.app == "" || v.app == app)
}

func wantedIn(charts any) ([]wanted, error) {
	items, ok := charts.([]any)
	if !ok || len(items) > maxInstalled {
		return nil, refused("INVALID_INPUT", "charts", "Name at most 500 charts.")
	}
	out := make([]wanted, len(items))
	for i, item := range items {
		fields, _ := item.(map[string]any)
		text := func(name string) string { value, _ := fields[name].(string); return value }
		c := wanted{installed{text("name"), text("version"), text("appVersion")}, text("kubeVersion")}
		if c.name == "" || c.version == "" || max(len(c.name), len(c.version), len(c.app), len(c.kube)) > manifests.MaxText {
			return nil, refused("INVALID_INPUT", "charts", "Each chart needs its name and its version.")
		}
		out[i] = c
	}
	return out, nil
}

// newer says for each source what it has of charts that are installed somewhere. It asks no server and no cluster: of a
// registry it knows only the tags that somebody listed. A release does not store where its chart came from, so a source
// that has the name is not said to be the one of the release.
func (m *Module) newer(ctx context.Context, charts []wanted) (map[string]any, error) {
	sources, err := m.read(ctx)
	if err != nil {
		return nil, err
	}
	told := make([]any, len(sources))
	for i, s := range sources {
		found := make([]any, 0)
		for at, c := range charts {
			if versions := m.known(s, c.name); versions != nil {
				found = append(found, look(versions, c, !s.registry()).answer(at, c.installed))
			}
		}
		one := s.answer()
		one["address"], one["installed"] = s.address, found
		told[i] = one
	}
	return map[string]any{"sources": told}, nil
}

// known are the versions of a chart that are on this machine, the newest first.
func (m *Module) known(s searched, name string) []version {
	if s.registry() {
		return m.tags.held(s.reference(name))
	}
	if s.index != nil {
		if c := s.index.find(name); c != nil {
			return c.versions
		}
	}
	return nil
}

// How far the newest version is from the installed one.
const (
	major = "major"
	minor = "minor"
	patch = "patch"
	// current: the source has nothing newer.
	current = "current"
	// preRelease: all that the source has newer are pre-releases, which nobody is offered.
	preRelease = "preRelease"
	// unfit: what the source has newer needs another Kubernetes than that of the cluster.
	unfit = "unfit"
	// unordered: one of the two is no semantic version, so nobody can say which is newer.
	unordered = "unknown"
)

type offer struct {
	newest, app, step string
	// digest is that of the newest one, where the index states it.
	digest string
	// deprecated: the author gave the chart up, as its newest version says.
	deprecated bool
	// has: the source has a version of the same number.
	has bool
	// listed: it is the installed one, with the same version of the app where both state one. A registry only has tags,
	// which say nothing of the chart, so it never proves that.
	listed bool
}

func (o offer) answer(at int, c installed) map[string]any {
	return map[string]any{"at": int64(at), "name": c.name, "version": c.version, "newest": o.newest, "appVersion": o.app, "step": o.step, "digest": o.digest, "deprecated": o.deprecated, "has": o.has, "listed": o.listed}
}

// look compares an installed chart with the versions of a source, of which there is at least one. described says that the
// source tells more of them than their numbers.
func look(versions []version, c wanted, described bool) offer {
	out := offer{deprecated: versions[0].deprecated}
	for _, v := range versions {
		out.has = out.has || v.text == c.version
		out.listed = out.listed || described && c.is(v)
	}
	stable := slices.IndexFunc(versions, func(v version) bool { number, _, _ := strings.Cut(v.text, "+"); return !strings.Contains(number, "-") })
	if stable < 0 {
		out.step = preRelease
		return out
	}
	// The newest one says whether the author gave the chart up. The one to take is the newest that nothing speaks against.
	out.deprecated = versions[stable].deprecated
	newest := versions[stable]
	at := slices.IndexFunc(versions, func(v version) bool { return helmreleases.Offered(v.text, v.kube, v.deprecated, c.kube) })
	if at >= 0 {
		newest = versions[at]
	}
	out.newest, out.app = newest.text, newest.app
	if newest.stated {
		out.digest = "sha256:" + hexOf(newest.digest[:])
	}
	from, err := semver.NewVersion(c.version)
	to, wrong := semver.NewVersion(newest.text)
	first, none := semver.NewVersion(versions[0].text)
	switch {
	case cmp.Or(err, wrong, none) != nil:
		out.step = unordered
	case at < 0 || !to.GreaterThan(from):
		out.step = current
		if slices.ContainsFunc(versions, func(v version) bool {
			number, err := semver.NewVersion(v.text)
			return err == nil && number.GreaterThan(from) && helmreleases.Offered(v.text, "", v.deprecated, "") && helmreleases.Excludes(v.kube, c.kube)
		}) {
			out.step = unfit
			return out
		}
		if from.Prerelease() != "" && first.GreaterThan(from) {
			out.step = preRelease
		}
	case to.Major() != from.Major():
		out.step = major
	case to.Minor() != from.Minor():
		out.step = minor
	default:
		out.step = patch
	}
	return out
}

// held answers the tags that somebody listed of a chart lately, or nil. Nobody is asked.
func (t *tags) held(reference string) []version {
	t.mu.Lock()
	found, ok := t.known[reference]
	t.mu.Unlock()
	if !ok || len(found.versions) == 0 || time.Since(found.until) > tagsKept {
		return nil
	}
	out := make([]version, len(found.versions))
	for i, text := range found.versions {
		out[i] = version{text: text}
	}
	return out
}
