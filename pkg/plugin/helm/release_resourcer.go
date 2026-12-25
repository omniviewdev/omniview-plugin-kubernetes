package helm

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"
	"go.uber.org/zap"
	"helm.sh/helm/v3/pkg/action"
	"helm.sh/helm/v3/pkg/chartutil"
	"helm.sh/helm/v3/pkg/release"
	"helm.sh/helm/v3/pkg/releaseutil"
	"k8s.io/apimachinery/pkg/util/validation"
)

// ReleaseResourcer supplies native release reads, actions, and editor schemas.
type ReleaseResourcer struct {
	log *zap.SugaredLogger
}

// NewReleaseResourcer creates a new ReleaseResourcer.
func NewReleaseResourcer(logger *zap.SugaredLogger) *ReleaseResourcer {
	return &ReleaseResourcer{
		log: logger.Named("HelmReleaseResourcer"),
	}
}

func (r *ReleaseResourcer) getConfig(
	ctx context.Context,
	client *clients.ClientSet,
	namespace string,
) (*action.Configuration, error) {
	session, _ := resource.SessionFromContext(ctx)
	conn := session.Connection
	if conn == nil || client == nil || client.RESTConfig == nil {
		return nil, fmt.Errorf("no connection in context")
	}

	return newActionConfig(ctx, client.RESTConfig, client.HTTPClient, namespace)
}

// stored answers the configuration of the storage that holds a release, and with fenced its latest revision too,
// which has to be the expected one. A release stays where it was installed, whatever Helm is set to now. The storage
// that Helm is set to counts first, and the other one only where that has no such release, or another than expected.
func (r *ReleaseResourcer) stored(ctx context.Context, client *clients.ClientSet, namespace, name string, expected *string, fenced bool) (*action.Configuration, namedReleaseSnapshot, error) {
	cfg, err := r.getConfig(ctx, client, namespace)
	if err != nil {
		return nil, namedReleaseSnapshot{}, err
	}
	look := func(cfg *action.Configuration) (snapshot namedReleaseSnapshot, err error) {
		if fenced {
			return getNamedRelease(ctx, client, cfg, namespace, name, expected)
		}
		_, err = latestReleaseIdentity(ctx, client, storageOf(cfg), namespace, name)
		return snapshot, err
	}
	first := storageOf(cfg)
	if first == "" && !fenced {
		return cfg, namedReleaseSnapshot{}, nil
	}
	snapshot, err := look(cfg)
	if first != "" && (errors.Is(err, errNoRelease) || resource.ErrorCode(err) == "RESET_REQUIRED") {
		other := storedInConfigMaps
		if first == other {
			other = storedInSecrets
		}
		second, failed := newStorageConfig(ctx, client.RESTConfig, client.HTTPClient, namespace, other)
		if failed != nil {
			return nil, namedReleaseSnapshot{}, failed
		}
		if found, failed := look(second); failed == nil {
			return second, found, nil
		}
	}
	if err != nil && !fenced {
		return cfg, snapshot, ctx.Err() // The action itself says what it did not find.
	}
	return cfg, snapshot, err
}

// releaseToMap is a release as the host may have it: the shape of Helm's own record, with the values and
// everything of the manifests and notes that can hold a secret masked.
func releaseToMap(rel *release.Release) map[string]interface{} {
	data, err := json.Marshal(rel)
	if err == nil {
		var result map[string]interface{}
		if result, err = helmreleases.Redact(data); err == nil {
			return result
		}
	}
	return map[string]interface{}{"name": rel.Name, "namespace": rel.Namespace}
}

// releaseNotes are the notes of a release without what a template filled in.
func releaseNotes(rel *release.Release) interface{} {
	info, _ := releaseToMap(rel)["info"].(map[string]interface{})
	return info["notes"]
}

// ================================= ACTIONS ================================= //

func (r *ReleaseResourcer) GetActions(
	_ context.Context,
	_ *clients.ClientSet,
) ([]sdkaction.Descriptor, error) {
	return []sdkaction.Descriptor{
		{
			ID:           "get-values",
			Label:        "Get Values",
			Description:  "Get which values are set for a release. The values themselves are hidden.",
			Scope:        sdkaction.ScopeInstance,
			Effect:       sdkaction.EffectRead,
			Group:        "inspection",
			Order:        10,
			Presentation: &sdkaction.Presentation{Agent: new(false)},
			ParamsSchema: &sdkaction.Schema{
				Properties: map[string]sdkaction.SchemaProperty{
					"all":                    {Type: sdkaction.SchemaBoolean, Description: "Return all computed values (including defaults)"},
					"expectedSourceRevision": {Type: sdkaction.SchemaString, Description: "Require values from this observed installed release source revision"},
				},
			},
		},
		{
			ID:           "get-manifest",
			Label:        "Get Manifest",
			Description:  "Get the rendered manifest for a release. Values that can be secret are hidden.",
			Scope:        sdkaction.ScopeInstance,
			Effect:       sdkaction.EffectRead,
			Group:        "inspection",
			Order:        20,
			Presentation: &sdkaction.Presentation{Agent: new(false)},
			ParamsSchema: &sdkaction.Schema{
				Properties: map[string]sdkaction.SchemaProperty{
					"revision": {Type: sdkaction.SchemaInteger, Minimum: sdkaction.Number("1"), Description: "Specific revision to get manifest for"},
				},
			},
		},
		{
			ID:           "get-notes",
			Label:        "Get Notes",
			Description:  "Get the release notes",
			Scope:        sdkaction.ScopeInstance,
			Effect:       sdkaction.EffectRead,
			Group:        "inspection",
			Order:        30,
			Presentation: &sdkaction.Presentation{Agent: new(false)},
			ParamsSchema: &sdkaction.Schema{AdditionalProperties: new(false)},
		},
		{
			ID:           "get-hooks",
			Label:        "Get Hooks",
			Description:  "Get the release hooks",
			Scope:        sdkaction.ScopeInstance,
			Effect:       sdkaction.EffectRead,
			Group:        "inspection",
			Order:        40,
			Presentation: &sdkaction.Presentation{Agent: new(false)},
			ParamsSchema: &sdkaction.Schema{AdditionalProperties: new(false)},
		},
		{
			ID:           "get-history",
			Label:        "Get History",
			Description:  "Get the revision history for a release",
			Icon:         "history",
			Scope:        sdkaction.ScopeInstance,
			Effect:       sdkaction.EffectRead,
			Group:        "inspection",
			Order:        50,
			Presentation: &sdkaction.Presentation{Agent: new(false)},
			ParamsSchema: &sdkaction.Schema{
				Properties: map[string]sdkaction.SchemaProperty{
					"max": {Type: sdkaction.SchemaInteger, Minimum: sdkaction.Number("1"), Maximum: sdkaction.Number("256"), Description: "Maximum number of revisions to return (default 256)"},
				},
			},
		},
		{
			ID:           "diff-revisions",
			Label:        "Diff Revisions",
			Description:  "Compare manifests between two revisions. Values that can be secret are hidden.",
			Scope:        sdkaction.ScopeInstance,
			Effect:       sdkaction.EffectRead,
			Group:        "inspection",
			Order:        80,
			Presentation: &sdkaction.Presentation{Agent: new(false)},
			ParamsSchema: &sdkaction.Schema{
				Properties: map[string]sdkaction.SchemaProperty{
					"revision1": {Type: sdkaction.SchemaInteger, Minimum: sdkaction.Number("1"), Description: "First revision to compare"},
					"revision2": {Type: sdkaction.SchemaInteger, Minimum: sdkaction.Number("1"), Description: "Second revision to compare"},
				},
				Required: []string{"revision1", "revision2"},
			},
		},
	}, nil
}

func (r *ReleaseResourcer) Action(
	ctx context.Context,
	client *clients.ClientSet,
	input resource.ActionRequest,
) (resource.Value, error) {
	namespace, err := actionNamespace(input)
	if err != nil {
		return resource.Value{}, err
	}
	fenced := input.Action == "get-values"
	var expectedRevision *string
	if fenced {
		expectedRevision, err = releaseActionSourceRevision(input)
		if err != nil {
			return resource.Value{}, err
		}
	}
	trace.SpanFromContext(ctx).AddEvent("configure")
	cfg, snapshot, err := r.stored(ctx, client, namespace, input.Reference.Address.ID, expectedRevision, fenced)
	if err != nil {
		return resource.Value{}, err
	}
	trace.SpanFromContext(ctx).AddEvent("run")

	var run func(context.Context) (resource.Value, error)
	switch input.Action {
	case "get-values":
		run = func(ctx context.Context) (resource.Value, error) {
			return r.executeGetValues(ctx, client, cfg, input, snapshot)
		}
	case "get-manifest":
		run = func(context.Context) (resource.Value, error) { return r.executeGetManifest(cfg, input) }
	case "get-notes":
		run = func(context.Context) (resource.Value, error) { return r.executeGetNotes(cfg, input) }
	case "get-hooks":
		run = func(context.Context) (resource.Value, error) { return r.executeGetHooks(cfg, input) }
	case "get-history":
		run = func(context.Context) (resource.Value, error) { return r.executeGetHistory(cfg, input) }
	case "diff-revisions":
		run = func(context.Context) (resource.Value, error) { return r.executeDiffRevisions(cfg, input) }
	default:
		return resource.Value{}, fmt.Errorf("unknown action: %s", input.Action)
	}

	opCtx, span := diag.Tracer().Start(ctx, releaseOpSpanName(input.Action), trace.WithAttributes(
		attribute.String("action", input.Action),
	))
	start := time.Now()
	value, runErr := run(opCtx)
	c := diag.EndSpan(span, runErr, false)
	fields := append([]interface{}{
		"action", input.Action, "namespace", namespace, "resource_id", input.Reference.Address.ID,
		"duration_ms", time.Since(start).Milliseconds(),
	}, c.LogFields()...)
	if runErr != nil {
		r.log.Debugw("Helm release operation failed", fields...)
	} else {
		r.log.Debugw("Helm release operation finished", fields...)
	}
	return value, runErr
}

// ================================= SCHEMA ================================= //

// ResolveSchema reads one current installed release, never the route inventory.
func (r *ReleaseResourcer) ResolveSchema(ctx context.Context, client *clients.ClientSet, target resource.AuxiliarySchemaTarget) (resource.SchemaBinding, error) {
	if err := validateReference(target.Reference); err != nil {
		return resource.SchemaBinding{}, resource.NewError("INVALID_REQUEST", "An exact Helm release namespace is required")
	}
	if target.Reference.Address.Type != ReleaseType || target.Key != "values" {
		return resource.SchemaBinding{}, resource.NewError("UNSUPPORTED", "Unknown Helm auxiliary schema target")
	}
	if target.Reference.Incarnation != nil {
		return resource.SchemaBinding{}, resource.NewError("RESET_REQUIRED", "Helm cannot verify a release incarnation")
	}
	namespace, name := namespaceOf(target.Reference), target.Reference.Address.ID
	if chartutil.ValidateReleaseName(name) != nil || len(validation.IsDNS1123Label(namespace)) != 0 {
		return resource.SchemaBinding{}, resource.NewError("INVALID_REQUEST", "Invalid native Helm release identity")
	}
	cfg, snapshot, err := r.stored(ctx, client, namespace, name, target.SourceRevision, true)
	if err != nil {
		return resource.SchemaBinding{}, err
	}
	return releaseSchema(ctx, client, cfg, snapshot)
}

func releaseSchema(ctx context.Context, client *clients.ClientSet, cfg *action.Configuration, snapshot namedReleaseSnapshot) (resource.SchemaBinding, error) {
	if err := ctx.Err(); err != nil {
		return resource.SchemaBinding{}, err
	}
	if snapshot.sourceRevision() == nil {
		return resource.SchemaBinding{State: "unavailable"}, nil
	}
	binding := resource.SchemaBinding{State: "unavailable"}
	var err error
	if rel := snapshot.release; rel.Chart != nil {
		if len(rel.Chart.Schema) == 0 {
			binding.State = "absent"
		} else {
			binding, err = helmSchemaBinding(rel.Chart.Schema)
		}
	}
	if currentErr := snapshot.verifyCurrent(ctx, client, cfg); currentErr != nil {
		return resource.SchemaBinding{}, currentErr
	}
	if err := ctx.Err(); err != nil {
		return resource.SchemaBinding{}, err
	}
	return binding, err
}

// ================================= ACTION IMPLEMENTATIONS ================================= //

func (r *ReleaseResourcer) executeGetValues(
	ctx context.Context,
	client *clients.ClientSet,
	cfg *action.Configuration,
	input resource.ActionRequest,
	snapshot namedReleaseSnapshot,
) (resource.Value, error) {
	params, err := actionParams(input)
	if err != nil {
		return resource.Value{}, err
	}
	values := snapshot.release.Config
	if allValues, _ := params["all"].(bool); allValues {
		values, err = chartutil.CoalesceValues(snapshot.release.Chart, values)
		if err != nil {
			return resource.Value{}, fmt.Errorf("failed to get values: %w", err)
		}
	}
	if snapshot.sourceRevision() != nil {
		if err := snapshot.verifyCurrent(ctx, client, cfg); err != nil {
			return resource.Value{}, err
		}
	}
	if err := ctx.Err(); err != nil {
		return resource.Value{}, err
	}

	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"data": map[string]interface{}{
			"values": helmreleases.RedactValues(values),
		},
	})
}

func (r *ReleaseResourcer) executeGetManifest(
	cfg *action.Configuration,
	input resource.ActionRequest,
) (resource.Value, error) {
	params, err := actionParams(input)
	if err != nil {
		return resource.Value{}, err
	}
	get := action.NewGet(cfg)

	// Support fetching a specific revision's manifest.
	if revF, ok := params["revision"].(int64); ok && revF > 0 {
		get.Version = int(revF)
	}

	rel, err := get.Run(input.Reference.Address.ID)
	if err != nil {
		return resource.Value{}, fmt.Errorf("failed to get release: %w", err)
	}

	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"data": map[string]interface{}{
			"manifest": helmreleases.RedactManifests(rel.Manifest)[0],
		},
	})
}

func (r *ReleaseResourcer) executeGetNotes(
	cfg *action.Configuration,
	input resource.ActionRequest,
) (resource.Value, error) {
	get := action.NewGet(cfg)
	rel, err := get.Run(input.Reference.Address.ID)
	if err != nil {
		return resource.Value{}, fmt.Errorf("failed to get release: %w", err)
	}

	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"data": map[string]interface{}{
			"notes": releaseNotes(rel),
		},
	})
}

func (r *ReleaseResourcer) executeGetHooks(
	cfg *action.Configuration,
	input resource.ActionRequest,
) (resource.Value, error) {
	get := action.NewGet(cfg)
	rel, err := get.Run(input.Reference.Address.ID)
	if err != nil {
		return resource.Value{}, fmt.Errorf("failed to get release: %w", err)
	}

	hooks := make([]interface{}, 0, len(rel.Hooks))
	for _, hook := range rel.Hooks {
		h := map[string]interface{}{
			"name":   hook.Name,
			"kind":   hook.Kind,
			"path":   hook.Path,
			"weight": hook.Weight,
		}
		events := make([]interface{}, 0, len(hook.Events))
		for _, e := range hook.Events {
			events = append(events, string(e))
		}
		h["events"] = events
		hooks = append(hooks, h)
	}

	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"data": map[string]interface{}{
			"hooks": hooks,
		},
	})
}

func (r *ReleaseResourcer) executeGetHistory(
	cfg *action.Configuration,
	input resource.ActionRequest,
) (resource.Value, error) {
	params, err := actionParams(input)
	if err != nil {
		return resource.Value{}, err
	}
	releases, err := action.NewHistory(cfg).Run(input.Reference.Address.ID)
	if err != nil {
		return resource.Value{}, fmt.Errorf("failed to get history: %w", err)
	}
	// Helm's History.Run does not apply Max.
	releaseutil.SortByRevision(releases)
	if limit, ok := params["max"].(int64); ok && limit > 0 && limit < int64(len(releases)) {
		releases = releases[int64(len(releases))-limit:]
	}

	revisions := make([]interface{}, 0, len(releases))
	for _, rel := range releases {
		revisions = append(revisions, releaseToMap(rel))
	}

	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"data": map[string]interface{}{
			"revisions": revisions,
		},
	})
}

func (r *ReleaseResourcer) executeDiffRevisions(
	cfg *action.Configuration,
	input resource.ActionRequest,
) (resource.Value, error) {
	params, err := actionParams(input)
	if err != nil {
		return resource.Value{}, err
	}
	rev1F, _ := params["revision1"].(int64)
	rev2F, _ := params["revision2"].(int64)
	rev1 := int(rev1F)
	rev2 := int(rev2F)

	get1 := action.NewGet(cfg)
	get1.Version = rev1
	rel1, err := get1.Run(input.Reference.Address.ID)
	if err != nil {
		return resource.Value{}, fmt.Errorf("failed to get revision %d: %w", rev1, err)
	}

	get2 := action.NewGet(cfg)
	get2.Version = rev2
	rel2, err := get2.Run(input.Reference.Address.ID)
	if err != nil {
		return resource.Value{}, fmt.Errorf("failed to get revision %d: %w", rev2, err)
	}

	manifests := helmreleases.RedactManifests(rel1.Manifest, rel2.Manifest)
	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"data": map[string]interface{}{
			"revision1": map[string]interface{}{
				"revision": rev1,
				"manifest": manifests[0],
			},
			"revision2": map[string]interface{}{
				"revision": rev2,
				"manifest": manifests[1],
			},
		},
	})
}
