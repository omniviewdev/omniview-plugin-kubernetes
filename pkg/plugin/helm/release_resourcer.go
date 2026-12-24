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
	"helm.sh/helm/v3/pkg/cli"
	"helm.sh/helm/v3/pkg/release"
	"helm.sh/helm/v3/pkg/releaseutil"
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

// suppliedValues are the values an action brings. An answer of this plugin never holds a value, so one that
// was copied back would replace a secret with the word that stands for it.
func suppliedValues(params map[string]interface{}) (map[string]interface{}, error) {
	values, _ := params["values"].(map[string]interface{})
	if helmreleases.Redacted(values) {
		return nil, resource.NewError("INVALID_INPUT", "The values hold <hidden>, which stands for a value that is not shown. Leave them out and set reuse_values, so that the release keeps its own. A value that is left out without reuse_values goes back to the default of the chart.")
	}
	return values, nil
}

// upgradeValues are the values of an upgrade, and whether the stored ones stay beside them. Helm drops the stored
// ones for any new value, unless it is told not to, so an upgrade has to say which it wants.
func upgradeValues(params map[string]interface{}) (values map[string]interface{}, reuse bool, err error) {
	if values, err = suppliedValues(params); err != nil {
		return nil, false, err
	}
	reuse, stated := params["reuse_values"].(bool)
	if len(values) != 0 && !stated {
		return nil, false, resource.NewError("INVALID_INPUT", "Say with reuse_values whether the release keeps the values that are not given. Without them, passwords and other settings go back to the defaults of the chart.")
	}
	return values, reuse, nil
}

// failure tells a person what Helm failed at without quoting anybody: a template and a server can repeat a value.
type failure struct {
	told  *resource.ResourceOperationError
	cause error
}

func (f failure) Error() string   { return f.told.Error() }
func (f failure) Unwrap() []error { return []error{f.told, f.cause} }

func failed(what string, err error) error {
	var told *resource.ResourceOperationError
	if errors.As(err, &told) || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return err
	}
	if errors.As(resource.NewError("PROVIDER_ERROR", what+": "+helmreleases.Failure(err.Error())), &told) {
		return failure{told, err}
	}
	return err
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
	chartVersionParams := &sdkaction.Schema{
		Properties: map[string]sdkaction.SchemaProperty{
			"chart":                  {Type: sdkaction.SchemaString, Description: "Chart reference (e.g. repo/chart)"},
			"values":                 {Type: sdkaction.SchemaObject, Description: "Override values"},
			"version":                {Type: sdkaction.SchemaString, Description: "Chart version constraint"},
			"reuse_values":           {Type: sdkaction.SchemaBoolean, Description: "Keep the values of the release that are not given. Required when values are given: false sets everything else back to the defaults of the chart"},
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
			Presentation: &sdkaction.Presentation{Agent: new(false)},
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
		{
			ID:           "test",
			Label:        "Test Release",
			Description:  "Run test hooks for a release",
			Scope:        sdkaction.ScopeInstance,
			Effect:       sdkaction.EffectWrite,
			Group:        "helm",
			Order:        40,
			Presentation: &sdkaction.Presentation{Agent: new(false)},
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
	var snapshot namedReleaseSnapshot
	if input.TypeTarget != nil { // What installs a release has none yet.
		cfg, err = r.getConfig(ctx, client, namespace)
	} else {
		cfg, snapshot, err = r.stored(ctx, client, namespace, input.Reference.Address.ID, expectedRevision, fenced)
	}
	if err != nil {
		return resource.Value{}, err
	}
	if input.Action == "rollback" || input.Action == "test" {
		if rel, err := cfg.Releases.Last(input.Reference.Address.ID); err == nil { // Without one, the action says so itself.
			if err := installedWhereStored(rel, namespace); err != nil {
				return resource.Value{}, err
			}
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
		run = func(context.Context) (resource.Value, error) { return r.executeGetHistory(cfg, input) }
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
	values, reuseValues, err := upgradeValues(params)
	if err != nil {
		return resource.Value{}, err
	}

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

	// Helm exposes no revision-conditioned upgrade. Recheck after chart and
	// native configuration acquisition, immediately before entering Helm.
	if err := snapshot.verifyCurrent(ctx, client, cfg); err != nil {
		return resource.Value{}, err
	}
	if err := ctx.Err(); err != nil {
		return resource.Value{}, err
	}
	upgrade := action.NewUpgrade(cfg)
	upgrade.Namespace = namespaceOf(input.Reference)
	upgrade.ReuseValues = reuseValues

	rel, err := upgrade.RunWithContext(ctx, input.Reference.Address.ID, chart, values)
	if err != nil {
		return resource.Value{}, failed("The upgrade failed", err)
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
		return resource.Value{}, failed("The rollback failed", err)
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
	// Helm reloads history by name inside Run. Check the history it will actually
	// use, without changing the unwrapped configuration used for current reads.
	writeConfig, writeStorage := *cfg, *cfg.Releases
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
		return resource.Value{}, failed("The uninstall failed", err)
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
	values, err := suppliedValues(params)
	if err != nil {
		return resource.Value{}, err
	}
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
		return resource.Value{}, failed("The install failed", err)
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
	values, err := suppliedValues(params)
	if err != nil {
		return resource.Value{}, err
	}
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
		return resource.Value{}, failed("The dry run failed", err)
	}

	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"data": map[string]interface{}{
			"manifest": helmreleases.RedactManifests(rel.Manifest)[0],
			"notes":    releaseNotes(rel),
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
	values, reuseValues, err := upgradeValues(params)
	if err != nil {
		return resource.Value{}, err
	}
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
	if err := snapshot.verifyCurrent(ctx, client, cfg); err != nil {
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
		return resource.Value{}, failed("The dry run failed", err)
	}

	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"data": map[string]interface{}{
			"manifest": helmreleases.RedactManifests(rel.Manifest)[0],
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

func (r *ReleaseResourcer) executeTest(
	cfg *action.Configuration,
	input resource.ActionRequest,
) (resource.Value, error) {
	test := action.NewReleaseTesting(cfg)

	rel, err := test.Run(input.Reference.Address.ID)
	if err != nil {
		return resource.Value{}, failed("The test failed", err)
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
