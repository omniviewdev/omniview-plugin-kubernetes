// Package helmcharts lets a person look for charts and into them before one is installed: one search over the indexes of
// all sources, the versions of a chart, what is in its package, and what changed between two of them. It writes nothing.
// Artifact Hub is asked by an action of its own, so no other search can send anything (hub.go).
//
// It comes before the charts of package helm: Registration takes its own actions and leaves the others. Every package is
// opened in a process of its own, by package helmreleases. A chart of a registry has no record, so all actions name the
// source, the chart and the version in their input. They are actions of the type, for a page that says which charts a
// cluster has and takes, and of the plugin itself, for one that is read in no connection.
package helmcharts

import (
	"context"
	"os"
	"slices"
	"strings"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"helm.sh/helm/v4/pkg/chart/common"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases"
)

type (
	chartMaintainer = helmreleases.ChartMaintainer
	chartPart       = helmreleases.ChartPart
	chartDefinition = helmreleases.ChartDefinition
	chartImage      = helmreleases.ChartImage
	chartField      = helmreleases.ChartField
	chartFile       = helmreleases.ChartFile
	chartChanges    = helmreleases.ChartChanges
	chartChange     = helmreleases.ChartChange
	chartOutline    = helmreleases.ChartOutline
	chartKind       = helmreleases.ChartKind
	chartSpace      = helmreleases.ChartSpace
	chartLoss       = helmreleases.ChartLoss
	chartUpgrade    = helmreleases.ChartUpgrade
)

const (
	searchAction   = "helm.charts.search"
	versionsAction = "helm.charts.versions"
	readAction     = "helm.charts.read"
	fileAction     = "helm.charts.file"
	compareAction  = "helm.charts.compare"
	renderAction   = "helm.charts.render"
	newerAction    = "helm.charts.newer"
	hubAction      = "helm.charts.hub"
)

// IsAction says that this package answers an action of the type of charts.
func IsAction(id string) bool { return strings.HasPrefix(id, "helm.charts.") }

// Options is what the module gets of the plugin. T is the plugin's client of a connection.
type Options[T any] struct {
	// Installs answers the releases that are held for a connection. It asks the cluster nothing.
	Installs func(context.Context, *T, resource.AccessRoute) Installs
}

// Module holds the parsed indexes and the packages that were opened last. All connections share it: charts are the same for each.
type Module struct {
	registries func() ([]Registry, bool)
	indexes    indexes
	tags       *tags
	origins    *origins
	packages   packages
	hub        *hub
	outlines   outlines
}

// New returns the module. registries lists the registries that the plugin keeps itself and says whether these are all, and store opens the folder of its
// files. Both can be missing.
func New(registries func() ([]Registry, bool), store func() (*os.Root, error)) *Module {
	return &Module{registries: registries, tags: newTags(store), origins: newOrigins(store), hub: newHub()}
}

// ListVersions asks a registry which versions of a chart it has, and holds them for what asks nobody.
func (m *Module) ListVersions(ctx context.Context, reference string) {
	_, _ = m.tags.of(ctx, reference)
}

// PluginActions are the same actions without a connection: which releases there are and which Kubernetes is unknown then.
func (m *Module) PluginActions() *resource.PluginActionRegistration {
	return &resource.PluginActionRegistration{Actions: slices.Concat(descriptors(sdkaction.ScopePlugin), hubDescriptors(sdkaction.ScopePlugin)), Action: func(ctx context.Context, req resource.ActionRequest) (resource.Value, error) {
		return m.answer(ctx, req, func() Installs { return Installs{} })
	}}
}

// Registration puts the actions of the module before those of former.
func Registration[T any](former resource.Registration[T], m *Module, o Options[T]) resource.Registration[T] {
	out := former
	out.Actions = slices.Concat(former.Actions, descriptors(sdkaction.ScopeType), hubDescriptors(sdkaction.ScopeType))
	out.Action = func(ctx context.Context, client *T, req resource.ActionRequest) (resource.Value, error) {
		if !IsAction(req.Action) {
			return former.Action(ctx, client, req)
		}
		if req.TypeTarget == nil {
			return resource.Value{}, resource.NewError("INVALID_REQUEST", "This action is about the charts of all sources.")
		}
		return m.answer(ctx, req, func() Installs { return o.Installs(ctx, client, req.Route) })
	}
	return out
}

func (m *Module) answer(ctx context.Context, req resource.ActionRequest, installs func() Installs) (resource.Value, error) {
	answer, err := m.run(ctx, req, installs)
	if err != nil {
		return resource.Value{}, err
	}
	return resource.ValueFromNative(answer)
}

func (m *Module) run(ctx context.Context, req resource.ActionRequest, installs func() Installs) (map[string]any, error) {
	native, err := resource.NativeFromValue(req.Input)
	if err != nil {
		return nil, err
	}
	in, _ := native.(map[string]any)
	text := func(name string) string { value, _ := in[name].(string); return value }
	asked := ref{Source: text("source"), Mark: text("mark"), Name: text("name"), Version: text("version"), Digest: text("digest")}
	// The page knows which Kubernetes its cluster has. A chart comes from its source, so nothing here asks a cluster.
	cluster := clusterVersion(text("kubeVersion"))
	switch req.Action {
	case searchAction:
		q, err := queryOf(in)
		if err != nil {
			return nil, err
		}
		return m.search(ctx, q, installs())
	case versionsAction:
		if only, _ := in["releasesOnly"].(bool); only {
			held := installs()
			releases, _ := held.of(asked.Name)
			return map[string]any{"installs": held.state(), "releases": releases}, nil
		}
		return m.versions(ctx, asked.Source, asked.Mark, asked.Name, cluster, installs())
	case readAction:
		found, err := m.open(ctx, asked)
		if err != nil {
			return nil, err
		}
		return found.answer(cluster), nil
	case fileAction:
		found, err := m.open(ctx, asked)
		if err != nil {
			return nil, err
		}
		return found.file(text("path"))
	case renderAction:
		found, err := m.open(ctx, asked)
		if err != nil {
			return nil, err
		}
		var former *opened
		if text("from") != "" {
			if former, err = m.open(ctx, ref{Source: asked.Source, Mark: asked.Mark, Name: asked.Name, Version: text("from")}); err != nil {
				return nil, err
			}
		}
		release := helmreleases.OutlineRelease{Name: text("release"), Namespace: text("namespace")}
		if release != (helmreleases.OutlineRelease{}) && (!releaseText.MatchString(release.Name) || !releaseText.MatchString(release.Namespace) || len(release.Name) > 53 || len(release.Namespace) > 63) {
			return nil, refused("INVALID_INPUT", "release", "Name a release and its namespace.")
		}
		return m.outlines.answer(ctx, former, found, cluster, release)
	case compareAction:
		return m.compare(ctx, asked, text("from"), text("to"))
	case hubAction:
		q, err := hubQueryOf(in)
		if err != nil {
			return nil, err
		}
		return m.hubSearch(ctx, q)
	case newerAction:
		charts, err := wantedIn(in["charts"])
		if err != nil {
			return nil, err
		}
		return m.newer(ctx, charts)
	}
	return nil, resource.NewError("UNSUPPORTED", "Charts have no such action.")
}

// clusterVersion answers a version of Kubernetes as a page said it, or nothing where it is none.
func clusterVersion(said string) string {
	if len(said) > 100 {
		return ""
	}
	if _, err := common.ParseKubeVersion(said); err != nil {
		return ""
	}
	return said
}

func queryOf(in map[string]any) (query, error) {
	q := query{limit: number(in["limit"], defaultListed), offset: number(in["offset"], 0)}
	text, _ := in["query"].(string)
	if len(text) > maxQuery {
		return q, refused("INVALID_INPUT", "query", "Search with at most 100 characters.")
	}
	q.words = strings.Fields(strings.ToLower(text))
	q.text = strings.Join(q.words, " ")
	if q.limit < 1 || q.limit > maxListed || q.offset < 0 {
		return q, refused("INVALID_INPUT", "limit", "Ask for 1 to 200 charts.")
	}
	ids, _ := in["sources"].([]any)
	for _, id := range ids {
		if id, _ := id.(string); id != "" {
			q.sources = append(q.sources, id)
		}
	}
	q.deprecated, _ = in["deprecated"].(string)
	q.kube, _ = in["kubeVersion"].(string)
	q.sort, _ = in["sort"].(string)
	q.installed, _ = in["installed"].(bool)
	q.updates, _ = in["updates"].(bool)
	return q, nil
}

// hubDescriptors stand apart, so that no other action asks Artifact Hub. A page in a cluster may ask it too. The question is
// about no cluster and carries none: hubQueryOf reads the input alone.
func hubDescriptors(scope sdkaction.Scope) []sdkaction.Descriptor {
	never := false
	text := func(description string) sdkaction.SchemaProperty {
		return sdkaction.SchemaProperty{Type: sdkaction.SchemaString, Description: description}
	}
	return []sdkaction.Descriptor{{
		ID: hubAction, Group: "inspection", Order: 160, Label: "Search Artifact Hub", Description: "Send a search to Artifact Hub", Scope: scope, Effect: sdkaction.EffectRead, Idempotent: true, OpenWorld: true, Hidden: true, DeadlineSeconds: 180,
		Presentation: &sdkaction.Presentation{Agent: &never, Palette: &never},
		ParamsSchema: sdkaction.Schema{AdditionalProperties: &never, Properties: map[string]sdkaction.SchemaProperty{
			"query":    text("The words of the person."),
			"category": {Type: sdkaction.SchemaInteger, Description: "The category of Artifact Hub.", Minimum: sdkaction.Number("1"), Maximum: sdkaction.Number("11")},
			"official": {Type: sdkaction.SchemaBoolean, Description: "Only charts of those who make the app."},
			"sort":     {Type: sdkaction.SchemaString, Description: "The order.", Enum: []string{"match", "stars", "updated"}},
			"offset":   {Type: sdkaction.SchemaInteger, Description: "How many to leave out.", Minimum: sdkaction.Number("0")},
			"fresh":    {Type: sdkaction.SchemaBoolean, Description: "Ask, also for what is held."},
			"held":     {Type: sdkaction.SchemaBoolean, Description: "Answer only from what is held, and ask nobody."},
		}}.Ptr(),
	}}
}

func descriptors(scope sdkaction.Scope) []sdkaction.Descriptor {
	never := false
	text := func(description string) sdkaction.SchemaProperty {
		return sdkaction.SchemaProperty{Type: sdkaction.SchemaString, Description: description}
	}
	yes := func(description string) sdkaction.SchemaProperty {
		return sdkaction.SchemaProperty{Type: sdkaction.SchemaBoolean, Description: description}
	}
	one := text("The id of a source.")
	named := func(more map[string]sdkaction.SchemaProperty) map[string]sdkaction.SchemaProperty {
		more["mark"] = text("Which address the source has to have: a hash of it.")
		more["source"], more["name"] = one, text("The name of the chart.")
		return more
	}
	read := func(id, label, description string, order int32, network bool, required []string, properties map[string]sdkaction.SchemaProperty) sdkaction.Descriptor {
		return sdkaction.Descriptor{
			ID: id, Group: "inspection", Order: order, Label: label, Description: description, Scope: scope, Effect: sdkaction.EffectRead, Idempotent: true, OpenWorld: network, DeadlineSeconds: 180,
			Presentation: &sdkaction.Presentation{Agent: &never, Palette: &never},
			ParamsSchema: sdkaction.Schema{Properties: properties, Required: required, AdditionalProperties: &never}.Ptr(),
		}
	}
	return []sdkaction.Descriptor{
		read(searchAction, "Search charts", "Search the indexes of all sources that are on this machine", 100, false, nil, map[string]sdkaction.SchemaProperty{
			"query": text("Words that the name, the keywords or the description have."), "sources": {Type: sdkaction.SchemaArray, Items: &one, Description: "Only charts of these sources."},
			"deprecated": {Type: sdkaction.SchemaString, Description: "Whether deprecated charts are listed.", Enum: []string{"any", "no", "only"}},
			"installed":  yes("Only charts that a release has."), "updates": yes("Only charts that are newer than a release of them."),
			"kubeVersion": text("The Kubernetes of the cluster. Only a version that it allows is an update."),
			"sort":        {Type: sdkaction.SchemaString, Description: "The order.", Enum: []string{"match", "name", "updated"}},
			"offset":      {Type: sdkaction.SchemaInteger, Description: "How many to leave out.", Minimum: sdkaction.Number("0")},
			"limit":       {Type: sdkaction.SchemaInteger, Description: "How many to list.", Minimum: sdkaction.Number("1"), Maximum: sdkaction.Number("200")},
		}),
		read(versionsAction, "List versions", "List the versions of a chart, from the index on this machine or from its registry", 110, true, []string{"source", "name"}, named(map[string]sdkaction.SchemaProperty{
			"kubeVersion":  text("The Kubernetes of the cluster. No cluster is asked for it: without it, whether a chart fits is not known."),
			"releasesOnly": {Type: sdkaction.SchemaBoolean, Description: "Answer only which releases have a chart of this name, as far as they are read. No source is asked."},
		})),
		read(readAction, "Read a chart", "Read what is in one version of a chart", 120, true, []string{"source", "name", "version"}, named(map[string]sdkaction.SchemaProperty{
			"kubeVersion": text("The Kubernetes of the cluster. No cluster is asked for it: without it, whether a chart fits is not known."),
			"version":     text("One exact version."), "digest": text("The digest that the package has to have."),
		})),
		read(fileAction, "Read a file of a chart", "Read one file of one version of a chart", 130, true, []string{"source", "name", "version", "path"}, named(map[string]sdkaction.SchemaProperty{
			"version": text("One exact version."), "digest": text("The digest that the package has to have."), "path": text("The path in the package."),
		})),
		read(renderAction, "Render a chart", "Say what one version of a chart makes with its own values", 170, true, []string{"source", "name", "version"}, named(map[string]sdkaction.SchemaProperty{
			"kubeVersion": text("The Kubernetes of the cluster. No cluster is asked for it: without it, whether a chart fits is not known."),
			"version":     text("One exact version."), "digest": text("The digest that the package has to have."), "from": text("The version of a release that is upgraded to it."),
			"release": text("The name of that release, where it is known."), "namespace": text("The namespace of that release."),
		})),
		read(compareAction, "Compare versions", "Say what changed between two versions of a chart", 140, true, []string{"source", "name", "from", "to"}, named(map[string]sdkaction.SchemaProperty{
			"from": text("The version to compare with."), "to": text("The version that is looked at."),
		})),
		read(newerAction, "Find newer charts", "Say what each source has of installed charts, as far as it is on this machine", 150, false, []string{"charts"}, map[string]sdkaction.SchemaProperty{
			"charts": {Type: sdkaction.SchemaArray, Description: "The installed charts, at most 500.", Items: &sdkaction.SchemaProperty{
				Type: sdkaction.SchemaObject, AdditionalProperties: &never, Required: []string{"name", "version"},
				Properties: map[string]sdkaction.SchemaProperty{"name": text("The name of the chart."), "version": text("The version that is installed."), "appVersion": text("The version of the app that the installed chart states."), "kubeVersion": text("The Kubernetes of its cluster. Only a version that it allows is offered.")},
			}},
		}),
	}
}
