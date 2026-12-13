package helm

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"
	"go.uber.org/zap"
	"helm.sh/helm/v3/pkg/action"
	"helm.sh/helm/v3/pkg/chartutil"
	"helm.sh/helm/v3/pkg/cli"
	"helm.sh/helm/v3/pkg/release"
	"helm.sh/helm/v3/pkg/storage/driver"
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

func (r *ReleaseResourcer) getReadConfig(
	ctx context.Context,
	client *clients.ClientSet,
	namespace string,
) (*action.Configuration, error) {
	session, _ := resource.SessionFromContext(ctx)
	if session.Connection == nil || client == nil || client.RESTConfig == nil {
		return nil, fmt.Errorf("no connection in context")
	}
	return newNamedReleaseConfig(ctx, client.RESTConfig, client.HTTPClient, namespace)
}

// releaseToMap converts a Helm release to a map for the SDK.
func releaseToMap(rel *release.Release) map[string]interface{} {
	data, err := json.Marshal(rel)
	if err != nil {
		return map[string]interface{}{"name": rel.Name, "namespace": rel.Namespace}
	}
	var result map[string]interface{}
	if err := decodeNativeJSON(data, &result); err != nil {
		return map[string]interface{}{"name": rel.Name, "namespace": rel.Namespace}
	}
	result = normalizeJSONNumbers(result).(map[string]interface{})
	result["version"] = int64(rel.Version)
	if len(rel.Config) > 0 {
		result["config"] = rel.Config
	}
	return result
}

// ================================= ACTIONS ================================= //

func (r *ReleaseResourcer) GetActions(
	_ context.Context,
	_ *clients.ClientSet,
) ([]sdkaction.Descriptor, error) {
	chartVersionParams := &sdkaction.Schema{
		Properties: map[string]sdkaction.SchemaProperty{
			"chart":                  {Type: sdkaction.SchemaString, Description: "Chart reference (e.g. repo/chart)"},
			"values":                 {Type: sdkaction.SchemaObject, Description: "Override values"},
			"version":                {Type: sdkaction.SchemaString, Description: "Chart version constraint"},
			"reuse_values":           {Type: sdkaction.SchemaBoolean, Description: "Reuse existing values from the release"},
			"expectedSourceRevision": {Type: sdkaction.SchemaString, Description: "Opaque source revision observed when the upgrade draft was opened"},
		},
		Required: []string{"chart", "expectedSourceRevision"},
	}

	installParams := &sdkaction.Schema{
		Properties: map[string]sdkaction.SchemaProperty{
			"name":    {Type: sdkaction.SchemaString, Description: "New release name"},
			"chart":   {Type: sdkaction.SchemaString, Description: "Chart reference (e.g. repo/chart)"},
			"values":  {Type: sdkaction.SchemaObject, Description: "Override values"},
			"version": {Type: sdkaction.SchemaString, Description: "Chart version constraint"},
		},
		Required: []string{"name", "chart"},
	}

	return []sdkaction.Descriptor{
		{
			ID:          "upgrade",
			Label:       "Upgrade Release",
			Description: "Upgrade an installed release with new chart or values",
			Icon:        "arrow-up",
			Scope:       sdkaction.ScopeInstance,
			Effect:      sdkaction.EffectWrite,
			Group:       "helm",
			Order:       10,
			OpenWorld:   true,
			Confirmation: &sdkaction.Confirmation{
				Title:   "Upgrade Helm release {name}?",
				Message: "Helm will apply the selected chart and values. This may replace or remove resources and interrupt workloads.",
				Label:   "Upgrade Release",
			},
			Presentation: &sdkaction.Presentation{Primary: true, Agent: new(false)},
			ParamsSchema: chartVersionParams,
		},
		{
			ID:          "rollback",
			Label:       "Rollback Release",
			Description: "Rollback a release to a previous revision",
			Icon:        "undo",
			Scope:       sdkaction.ScopeInstance,
			Effect:      sdkaction.EffectDestructive,
			Group:       "helm",
			Order:       20,
			Confirmation: &sdkaction.Confirmation{
				Title:   "Roll back Helm release {name}?",
				Message: "Helm will apply a previous revision. This can interrupt workloads and does not restore application data.",
				Label:   "Roll Back Release",
			},
			ParamsSchema: &sdkaction.Schema{
				Properties: map[string]sdkaction.SchemaProperty{
					"revision": {Type: sdkaction.SchemaInteger, Minimum: sdkaction.Number("0"), Description: "Revision number to rollback to (0 = previous)"},
				},
			},
		},
		{
			ID:          "uninstall",
			Label:       "Uninstall",
			Description: "Uninstall a Helm release and remove its release history",
			Icon:        "trash",
			Scope:       sdkaction.ScopeInstance,
			Effect:      sdkaction.EffectDestructive,
			Group:       "helm",
			Order:       50,
			Confirmation: &sdkaction.Confirmation{
				Title:   "Uninstall Helm release {name}?",
				Message: "Helm will remove the release and its history. This can delete managed resources and interrupt workloads.",
				Label:   "Uninstall",
			},
			Presentation: &sdkaction.Presentation{Agent: new(false)},
			ParamsSchema: &sdkaction.Schema{
				Properties: map[string]sdkaction.SchemaProperty{
					"expectedSourceRevision": {Type: sdkaction.SchemaString, MinLength: new(uint64(1)), Description: "Opaque source revision observed for the installed release"},
				},
				Required:             []string{"expectedSourceRevision"},
				AdditionalProperties: new(false),
			},
		},
		{
			ID:           "get-values",
			Label:        "Get Values",
			Description:  "Get the computed values for a release",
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
			Description:  "Get the rendered manifest for a release",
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
			ID:           "install",
			Label:        "Install Chart",
			Description:  "Install a chart as a new release",
			Icon:         "download",
			Scope:        sdkaction.ScopeType,
			Effect:       sdkaction.EffectWrite,
			Group:        "helm",
			Order:        30,
			OpenWorld:    true,
			Presentation: &sdkaction.Presentation{Primary: true, Agent: new(false)},
			ParamsSchema: installParams,
		},
		{
			ID:           "dry-run-install",
			Label:        "Dry Run Install",
			Description:  "Preview what an install would render without applying",
			Icon:         "eye",
			Scope:        sdkaction.ScopeType,
			Effect:       sdkaction.EffectRead,
			Group:        "inspection",
			Order:        60,
			OpenWorld:    true,
			Presentation: &sdkaction.Presentation{Agent: new(false)},
			ParamsSchema: installParams,
		},
		{
			ID:           "dry-run-upgrade",
			Label:        "Dry Run Upgrade",
			Description:  "Preview what an upgrade would render without applying",
			Icon:         "eye",
			Scope:        sdkaction.ScopeInstance,
			Effect:       sdkaction.EffectRead,
			Group:        "inspection",
			Order:        70,
			OpenWorld:    true,
			Presentation: &sdkaction.Presentation{Agent: new(false)},
			ParamsSchema: chartVersionParams,
		},
		{
			ID:           "diff-revisions",
			Label:        "Diff Revisions",
			Description:  "Compare manifests between two revisions",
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
		{
			ID:           "test",
			Label:        "Test Release",
			Description:  "Run test hooks for a release",
			Scope:        sdkaction.ScopeInstance,
			Effect:       sdkaction.EffectWrite,
			Group:        "helm",
			Order:        40,
			ParamsSchema: &sdkaction.Schema{AdditionalProperties: new(false)},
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
	if input.Action == "uninstall" {
		if input.Reference.Incarnation != nil {
			return resource.Value{}, resource.NewError("RESET_REQUIRED", "Helm cannot verify a release incarnation")
		}
		if chartutil.ValidateReleaseName(input.Reference.Address.ID) != nil || len(validation.IsDNS1123Label(namespace)) != 0 {
			return resource.Value{}, resource.NewError("INVALID_REQUEST", "Invalid native Helm release identity")
		}
	}
	fenced := input.Action == "get-values" || input.Action == "upgrade" || input.Action == "dry-run-upgrade" || input.Action == "uninstall"
	var expectedRevision *string
	if fenced {
		expectedRevision, err = releaseActionSourceRevision(input)
		if err != nil {
			return resource.Value{}, err
		}
	}
	trace.SpanFromContext(ctx).AddEvent("configure")
	var cfg *action.Configuration
	switch input.Action {
	case "rollback", "install", "test":
		cfg, err = r.getConfig(ctx, client, namespace)
	default:
		cfg, err = r.getReadConfig(ctx, client, namespace)
	}
	if err != nil {
		return resource.Value{}, err
	}
	switch input.Action {
	case "get-manifest", "get-notes", "get-hooks", "diff-revisions":
		bindSQLReleaseReadStorage(ctx, cfg, input.Reference.Address.ID, 1, nil)
	}
	var snapshot namedReleaseSnapshot
	if fenced {
		snapshot, err = getNamedRelease(ctx, client, cfg, namespace, input.Reference.Address.ID, expectedRevision)
		if err != nil {
			return resource.Value{}, err
		}
	}
	trace.SpanFromContext(ctx).AddEvent("run")

	var run func(context.Context) (resource.Value, error)
	switch input.Action {
	case "upgrade":
		run = func(ctx context.Context) (resource.Value, error) {
			return r.executeUpgrade(ctx, client, cfg, input, snapshot)
		}
	case "rollback":
		run = func(context.Context) (resource.Value, error) { return r.executeRollback(cfg, input) }
	case "uninstall":
		run = func(ctx context.Context) (resource.Value, error) {
			return r.executeUninstall(ctx, client, cfg, snapshot)
		}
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
		run = func(ctx context.Context) (resource.Value, error) { return r.executeGetHistory(ctx, cfg, input) }
	case "install":
		run = func(ctx context.Context) (resource.Value, error) { return r.executeInstall(ctx, cfg, input) }
	case "dry-run-install":
		run = func(ctx context.Context) (resource.Value, error) { return r.executeDryRunInstall(ctx, cfg, input) }
	case "dry-run-upgrade":
		run = func(ctx context.Context) (resource.Value, error) {
			return r.executeDryRunUpgrade(ctx, client, cfg, input, snapshot)
		}
	case "diff-revisions":
		run = func(context.Context) (resource.Value, error) { return r.executeDiffRevisions(cfg, input) }
	case "test":
		run = func(context.Context) (resource.Value, error) { return r.executeTest(cfg, input) }
	default:
		return resource.Value{}, fmt.Errorf("unknown action: %s", input.Action)
	}

	opCtx, span := diag.Tracer().Start(ctx, releaseOpSpanName(input.Action), trace.WithAttributes(
		attribute.String("action", input.Action),
		attribute.String("resource.namespace", namespace),
		attribute.String("resource.id", input.Reference.Address.ID),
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
	cfg, err := r.getReadConfig(ctx, client, namespace)
	if err != nil {
		return resource.SchemaBinding{}, err
	}
	return resolveNamedReleaseSchema(ctx, client, cfg, target)
}

func resolveNamedReleaseSchema(ctx context.Context, client *clients.ClientSet, cfg *action.Configuration, target resource.AuxiliarySchemaTarget) (resource.SchemaBinding, error) {
	snapshot, err := getNamedRelease(ctx, client, cfg, namespaceOf(target.Reference), target.Reference.Address.ID, target.SourceRevision)
	if err != nil {
		return resource.SchemaBinding{}, err
	}
	if err := ctx.Err(); err != nil {
		return resource.SchemaBinding{}, err
	}
	if snapshot.sourceRevision() == nil {
		return resource.SchemaBinding{State: "unavailable"}, nil
	}
	binding := resource.SchemaBinding{State: "unavailable"}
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

func (r *ReleaseResourcer) executeUpgrade(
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
	chartRef, _ := params["chart"].(string)
	values, _ := params["values"].(map[string]interface{})
	reuseValues, _ := params["reuse_values"].(bool)

	if chartRef == "" {
		return resource.Value{}, fmt.Errorf("chart reference is required for upgrade")
	}

	settings := cli.New()
	settings.SetNamespace(namespaceOf(input.Reference))

	version, _ := params["version"].(string)
	chart, err := locateAndLoadChart(ctx, &action.ChartPathOptions{Version: version}, chartRef, settings)
	if err != nil {
		return resource.Value{}, err
	}

	nativeConfig := cfg
	if nativeConfig.Releases == nil {
		nativeConfig, err = r.getConfig(ctx, client, namespaceOf(input.Reference))
		if err != nil {
			return resource.Value{}, err
		}
	}
	// Helm exposes no revision-conditioned upgrade. Recheck after chart and
	// native configuration acquisition, immediately before entering Helm.
	if err := snapshot.verifyCurrent(ctx, client, cfg); err != nil {
		return resource.Value{}, err
	}
	if err := ctx.Err(); err != nil {
		return resource.Value{}, err
	}
	upgrade := action.NewUpgrade(nativeConfig)
	upgrade.Namespace = namespaceOf(input.Reference)
	upgrade.ReuseValues = reuseValues

	rel, err := upgrade.RunWithContext(ctx, input.Reference.Address.ID, chart, values)
	if err != nil {
		return resource.Value{}, fmt.Errorf("failed to upgrade release: %w", err)
	}

	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"data":    releaseToMap(rel),
		"message": fmt.Sprintf("Release %s upgraded to revision %d", rel.Name, rel.Version),
	})
}

func (r *ReleaseResourcer) executeRollback(
	cfg *action.Configuration,
	input resource.ActionRequest,
) (resource.Value, error) {
	params, err := actionParams(input)
	if err != nil {
		return resource.Value{}, err
	}
	revisionF, _ := params["revision"].(int64)
	revision := int(revisionF)

	rollback := action.NewRollback(cfg)
	rollback.Version = revision

	if err := rollback.Run(input.Reference.Address.ID); err != nil {
		return resource.Value{}, fmt.Errorf("failed to rollback release: %w", err)
	}

	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"message": fmt.Sprintf("Release %s rolled back to revision %d", input.Reference.Address.ID, revision),
	})
}

func (r *ReleaseResourcer) executeUninstall(
	ctx context.Context,
	client *clients.ClientSet,
	cfg *action.Configuration,
	snapshot namedReleaseSnapshot,
) (resource.Value, error) {
	if snapshot.identity.version != 0 && snapshot.identity.uid == "" {
		return resource.Value{}, resource.NewError("RESET_REQUIRED", "Helm storage cannot verify the installed release identity")
	}
	nativeConfig := cfg
	if nativeConfig.Releases == nil {
		var err error
		nativeConfig, err = r.getConfig(ctx, client, snapshot.release.Namespace)
		if err != nil {
			return resource.Value{}, err
		}
	}
	// Helm reloads history by name inside Run. Check the history it will actually
	// use, without changing the unwrapped configuration used for current reads.
	writeConfig, writeStorage := *nativeConfig, *nativeConfig.Releases
	writeStorage.Driver = uninstallReleaseDriver{
		Driver: writeStorage.Driver, ctx: ctx, client: client, config: cfg, snapshot: snapshot,
	}
	writeConfig.Releases = &writeStorage
	if err := snapshot.verifyCurrent(ctx, client, cfg); err != nil {
		return resource.Value{}, err
	}
	if err := ctx.Err(); err != nil {
		return resource.Value{}, err
	}
	name := snapshot.release.Name
	if _, err := action.NewUninstall(&writeConfig).Run(name); err != nil {
		return resource.Value{}, fmt.Errorf("failed to uninstall release: %w", err)
	}
	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"message": fmt.Sprintf("Release %s uninstalled", name),
	})
}

// uninstallReleaseDriver fences the history Helm uses to pick the release and
// purge its revisions. Helm still has no atomic revision-conditioned uninstall.
type uninstallReleaseDriver struct {
	driver.Driver
	ctx      context.Context
	client   *clients.ClientSet
	config   *action.Configuration
	snapshot namedReleaseSnapshot
}

func (d uninstallReleaseDriver) Query(labels map[string]string) ([]*release.Release, error) {
	if err := d.ctx.Err(); err != nil {
		return nil, err
	}
	history, err := d.Driver.Query(labels)
	if err != nil {
		return nil, err
	}
	admitted := d.snapshot.release
	var latest *release.Release
	ambiguous := false
	for _, revision := range history {
		if revision == nil || revision.Name != admitted.Name || revision.Namespace != admitted.Namespace || revision.Version < 1 {
			return nil, resource.NewError("RESET_REQUIRED", "Helm uninstall history does not match the installed release")
		}
		if latest == nil || revision.Version > latest.Version {
			latest, ambiguous = revision, false
		} else if revision.Version == latest.Version {
			ambiguous = true
		}
	}
	if latest == nil || ambiguous || latest.Version != admitted.Version || latest.Info == nil || admitted.Info == nil ||
		!latest.Info.FirstDeployed.Equal(admitted.Info.FirstDeployed) {
		return nil, resource.NewError("RESET_REQUIRED", "The installed Helm release revision changed")
	}
	if err := d.snapshot.verifyCurrent(d.ctx, d.client, d.config); err != nil {
		return nil, err
	}
	if err := d.ctx.Err(); err != nil {
		return nil, err
	}
	return history, nil
}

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
			"values": values,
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
			"manifest": rel.Manifest,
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

	notes := ""
	if rel.Info != nil {
		notes = rel.Info.Notes
	}

	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"data": map[string]interface{}{
			"notes": notes,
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
	ctx context.Context,
	cfg *action.Configuration,
	input resource.ActionRequest,
) (resource.Value, error) {
	params, err := actionParams(input)
	if err != nil {
		return resource.Value{}, err
	}
	// Helm's History.Run does not apply Max; bound the SQL query itself.
	limit := maxSQLReleaseHistory
	if max, ok := params["max"].(int64); ok && max > 0 {
		limit = int(min(max, maxSQLReleaseHistory))
	}
	name := input.Reference.Address.ID
	bindSQLReleaseReadStorage(ctx, cfg, name, limit, nil)

	releases, err := action.NewHistory(cfg).Run(name)
	if err != nil {
		return resource.Value{}, fmt.Errorf("failed to get history: %w", err)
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

func (r *ReleaseResourcer) executeInstall(
	ctx context.Context,
	cfg *action.Configuration,
	input resource.ActionRequest,
) (resource.Value, error) {
	params, err := actionParams(input)
	if err != nil {
		return resource.Value{}, err
	}
	chartRef, _ := params["chart"].(string)
	releaseName, _ := params["name"].(string)
	namespace, err := actionNamespace(input)
	if err != nil {
		return resource.Value{}, err
	}
	values, _ := params["values"].(map[string]interface{})
	version, _ := params["version"].(string)

	if chartRef == "" {
		return resource.Value{}, fmt.Errorf("chart reference is required")
	}
	if releaseName == "" {
		return resource.Value{}, fmt.Errorf("release name is required")
	}

	settings := cli.New()
	if namespace != "" {
		settings.SetNamespace(namespace)
	}

	chart, err := locateAndLoadChart(ctx, &action.ChartPathOptions{Version: version}, chartRef, settings)
	if err != nil {
		return resource.Value{}, err
	}

	install := action.NewInstall(cfg)
	install.ReleaseName = releaseName
	install.Namespace = namespace
	install.CreateNamespace = true
	if version != "" {
		install.Version = version
	}

	rel, err := install.Run(chart, values)
	if err != nil {
		return resource.Value{}, fmt.Errorf("failed to install release: %w", err)
	}

	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"data":    releaseToMap(rel),
		"message": fmt.Sprintf("Release %s installed in namespace %s", rel.Name, rel.Namespace),
	})
}

func (r *ReleaseResourcer) executeDryRunInstall(
	ctx context.Context,
	cfg *action.Configuration,
	input resource.ActionRequest,
) (resource.Value, error) {
	params, err := actionParams(input)
	if err != nil {
		return resource.Value{}, err
	}
	chartRef, _ := params["chart"].(string)
	releaseName, _ := params["name"].(string)
	namespace, err := actionNamespace(input)
	if err != nil {
		return resource.Value{}, err
	}
	values, _ := params["values"].(map[string]interface{})
	version, _ := params["version"].(string)

	if chartRef == "" {
		return resource.Value{}, fmt.Errorf("chart reference is required")
	}
	if releaseName == "" {
		return resource.Value{}, fmt.Errorf("release name is required")
	}

	settings := cli.New()
	if namespace != "" {
		settings.SetNamespace(namespace)
	}

	chart, err := locateAndLoadChart(ctx, &action.ChartPathOptions{Version: version}, chartRef, settings)
	if err != nil {
		return resource.Value{}, err
	}

	install := action.NewInstall(cfg)
	install.ReleaseName = releaseName
	install.Namespace = namespace
	install.DryRun = true
	install.ClientOnly = true
	if version != "" {
		install.Version = version
	}

	rel, err := install.RunWithContext(ctx, chart, values)
	if err != nil {
		return resource.Value{}, fmt.Errorf("dry-run install failed: %w", err)
	}

	notes := ""
	if rel != nil && rel.Info != nil {
		notes = rel.Info.Notes
	}

	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"data": map[string]interface{}{
			"manifest": rel.Manifest,
			"notes":    notes,
		},
		"message": "Dry-run install completed",
	})
}

func (r *ReleaseResourcer) executeDryRunUpgrade(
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
	chartRef, _ := params["chart"].(string)
	values, _ := params["values"].(map[string]interface{})
	reuseValues, _ := params["reuse_values"].(bool)
	version, _ := params["version"].(string)

	if chartRef == "" {
		return resource.Value{}, fmt.Errorf("chart reference is required for upgrade")
	}

	settings := cli.New()
	settings.SetNamespace(namespaceOf(input.Reference))

	chart, err := locateAndLoadChart(ctx, &action.ChartPathOptions{Version: version}, chartRef, settings)
	if err != nil {
		return resource.Value{}, err
	}

	name := input.Reference.Address.ID
	if cfg.Releases == nil {
		bindSQLReleaseReadStorage(ctx, cfg, name, 1, snapshot.sourceRevision())
	} else if err := snapshot.verifyCurrent(ctx, client, cfg); err != nil {
		return resource.Value{}, err
	}
	if err := ctx.Err(); err != nil {
		return resource.Value{}, err
	}
	upgrade := action.NewUpgrade(cfg)
	upgrade.Namespace = namespaceOf(input.Reference)
	upgrade.DryRun = true
	upgrade.ReuseValues = reuseValues

	rel, err := upgrade.RunWithContext(ctx, name, chart, values)
	if err != nil {
		return resource.Value{}, fmt.Errorf("dry-run upgrade failed: %w", err)
	}

	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"data": map[string]interface{}{
			"manifest": rel.Manifest,
		},
		"message": "Dry-run upgrade completed",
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

	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"data": map[string]interface{}{
			"revision1": map[string]interface{}{
				"revision": rev1,
				"manifest": rel1.Manifest,
			},
			"revision2": map[string]interface{}{
				"revision": rev2,
				"manifest": rel2.Manifest,
			},
		},
	})
}

func (r *ReleaseResourcer) executeTest(
	cfg *action.Configuration,
	input resource.ActionRequest,
) (resource.Value, error) {
	test := action.NewReleaseTesting(cfg)

	rel, err := test.Run(input.Reference.Address.ID)
	if err != nil {
		return resource.Value{}, fmt.Errorf("release test failed: %w", err)
	}

	hooks := make([]interface{}, 0)
	for _, hook := range rel.Hooks {
		events := make([]interface{}, 0, len(hook.Events))
		for _, e := range hook.Events {
			events = append(events, string(e))
		}
		hooks = append(hooks, map[string]interface{}{
			"name":   hook.Name,
			"kind":   hook.Kind,
			"events": events,
			"lastRun": map[string]interface{}{
				"started_at":   hook.LastRun.StartedAt.Time,
				"completed_at": hook.LastRun.CompletedAt.Time,
				"phase":        string(hook.LastRun.Phase),
			},
		})
	}

	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"data": map[string]interface{}{
			"hooks": hooks,
		},
		"message": fmt.Sprintf("Release %s tests completed", input.Reference.Address.ID),
	})
}

func decodeNativeJSON(data []byte, out any) error {
	d := json.NewDecoder(bytes.NewReader(data))
	d.UseNumber()
	return d.Decode(out)
}
