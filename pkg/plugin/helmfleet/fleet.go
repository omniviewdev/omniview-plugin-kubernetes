// Package helmfleet answers, for charts that are installed somewhere, what the index of one repository on this machine
// has of them. It reads no cluster and fetches nothing. A release does not store where its chart came from, so an answer
// says only what a repository has under the same name, and never that it is the source of the release.
package helmfleet

import (
	"context"
	"slices"
	"time"

	"github.com/Masterminds/semver/v3"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"helm.sh/helm/v3/pkg/repo"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// CompareAction compares installed charts with the index of the repository that it is about.
const CompareAction = "compare-charts"

// maxCharts is how many installed charts one request names. A reader with more asks again.
const maxCharts = 500

// Index answers the index of a configured repository that is on this machine, and when it was fetched.
type Index func(ctx context.Context, repository string) (*repo.IndexFile, time.Time, error)

// Registration adds the action to the type of the repositories. Every other request goes to former as before.
func Registration[T any](former resource.Registration[T], index Index) resource.Registration[T] {
	out := former
	out.Actions = append(slices.Clone(former.Actions), descriptor())
	out.Action = func(ctx context.Context, client *T, request resource.ActionRequest) (resource.Value, error) {
		if request.Action != CompareAction {
			return former.Action(ctx, client, request)
		}
		return compare(ctx, request, index)
	}
	return out
}

func descriptor() sdkaction.Descriptor {
	text := func(what string) sdkaction.SchemaProperty {
		return sdkaction.SchemaProperty{Type: sdkaction.SchemaString, Description: what}
	}
	return sdkaction.Descriptor{
		ID: CompareAction, Label: "Compare Charts", Icon: "arrow-up", Group: "inspection", Order: 20,
		Description: "Say which installed charts have a newer version in the index of this repository on this machine",
		Scope:       sdkaction.ScopeInstance, Effect: sdkaction.EffectRead,
		ParamsSchema: &sdkaction.Schema{
			Properties: map[string]sdkaction.SchemaProperty{"charts": {
				Type: sdkaction.SchemaArray, Description: "The installed charts, at most 500",
				Items: &sdkaction.SchemaProperty{
					Type: sdkaction.SchemaObject, AdditionalProperties: new(false), Required: []string{"name", "version"},
					Properties: map[string]sdkaction.SchemaProperty{"name": text("The name of the chart"), "version": text("The version that is installed"), "appVersion": text("The version of the app that the installed chart states")},
				},
			}},
			Required: []string{"charts"}, AdditionalProperties: new(false),
		},
	}
}

func compare(ctx context.Context, request resource.ActionRequest, index Index) (resource.Value, error) {
	charts, err := chartsIn(request.Input)
	if err != nil {
		return resource.Value{}, err
	}
	file, fetched, err := index(ctx, request.Reference.Address.ID)
	if err != nil {
		return resource.Value{}, err
	}
	found := make([]any, 0, len(charts))
	for i, c := range charts {
		if at, ok := look(file.Entries[c.name], c); ok {
			found = append(found, map[string]any{
				"at": int64(i), "name": c.name, "version": c.version, "newest": shown(at.newest), "appVersion": shown(at.app),
				"step": string(at.step), "deprecated": at.deprecated, "listed": at.listed,
			})
		}
	}
	return resource.ValueFromNative(map[string]any{
		"success": true, "data": map[string]any{"charts": found, "refreshed": fetched.UTC().Format(time.RFC3339)},
	})
}

func shown(text string) string { return manifests.Clip(manifests.Plain(text), manifests.MaxText) }

type installed struct{ name, version, app string }

func chartsIn(input resource.Value) ([]installed, error) {
	given, err := resource.NativeFromValue(input)
	if err != nil {
		return nil, err
	}
	fields, _ := given.(map[string]any)
	items, ok := fields["charts"].([]any)
	if !ok || len(items) == 0 || len(items) > maxCharts {
		return nil, resource.NewError("INVALID_REQUEST", "Name 1 to 500 charts.")
	}
	out := make([]installed, len(items))
	for i, item := range items {
		fields, _ := item.(map[string]any)
		name, _ := fields["name"].(string)
		version, _ := fields["version"].(string)
		app, _ := fields["appVersion"].(string)
		if name == "" || version == "" || len(name) > manifests.MaxText || len(version) > manifests.MaxText || len(app) > manifests.MaxText {
			return nil, resource.NewError("INVALID_REQUEST", "Each chart needs its name and its version.")
		}
		out[i] = installed{name, version, app}
	}
	return out, nil
}

// step is how far the newest version is from the installed one.
type step string

const (
	major step = "major"
	minor step = "minor"
	patch step = "patch"
	// current: the repository has nothing newer.
	current step = "current"
	// preRelease: all that the repository has newer are pre-releases, which nobody is offered.
	preRelease step = "preRelease"
	// unknown: one of the two is no semantic version, so nobody can say which is newer.
	unknown step = "unknown"
)

type entry struct {
	newest, app string
	step        step
	// deprecated: the author gave the chart up, as its newest version says.
	deprecated bool
	// listed: the repository has the installed version too, with the same version of the app where both state one.
	listed bool
}

// look answers what an index has of a chart. ok is false when it has none of the name.
func look(versions repo.ChartVersions, c installed) (out entry, ok bool) {
	from, invalid := semver.NewVersion(c.version)
	var newest *repo.ChartVersion
	var to, first *semver.Version
	for _, v := range versions { // Helm sorts them when it reads the index, the newest first.
		if v == nil || v.Metadata == nil {
			continue
		}
		if !ok {
			ok, out.deprecated = true, v.Deprecated
		}
		out.listed = out.listed || v.Version == c.version && (c.app == "" || v.AppVersion == "" || shown(v.AppVersion) == c.app)
		if newest != nil {
			continue
		}
		parsed, err := semver.NewVersion(v.Version)
		if err != nil {
			continue
		}
		if first == nil {
			first = parsed
		}
		if parsed.Prerelease() == "" {
			newest, to = v, parsed
			out.deprecated = v.Deprecated
		}
	}
	switch {
	case !ok:
		return entry{}, false
	case newest == nil:
		out.step = preRelease
		return out, true
	}
	out.newest, out.app = newest.Version, newest.AppVersion
	switch {
	case invalid != nil:
		out.step = unknown
	case !to.GreaterThan(from):
		out.step = current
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
	return out, true
}
