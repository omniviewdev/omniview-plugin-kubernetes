package helmreleases

import (
	"context"
	"errors"
	"maps"
	"reflect"
	"slices"
	"strconv"
	"time"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"k8s.io/apimachinery/pkg/util/validation"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/operate"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/releases"
)

// Worker does the work of a process that the module starts from the binary of the plugin, and answers true there. It has
// to be the first call of the program. Without it no chart is opened.
func Worker() bool { return operate.Worker() }

// ChartContents is what can be read of a chart that is not installed.
type ChartContents = operate.Contents

// ReadChart opens a package in a process of its own, with a limit of memory and time. An error of it can be printed.
func ReadChart(ctx context.Context, data []byte) (ChartContents, error) {
	return operate.ReadChart(ctx, data)
}

// ChartPackage and ChartDifference are what a person reads of a chart before it is chosen.
type (
	ChartPackage    = operate.Package
	ChartDifference = operate.Difference
	ChartMaintainer = operate.Maintainer
	ChartPart       = operate.Part
	ChartDefinition = operate.BroughtDefinition
	ChartImage      = operate.Image
	ChartField      = operate.Field
	ChartFile       = operate.File
	ChartChanges    = operate.Changes
	ChartChange     = operate.Change
	ChartOutline    = operate.Outline
	ChartKind       = operate.OutlineKind
	ChartSpace      = operate.OutlineSpace
	ChartUpgrade    = operate.OutlineChange
	ChartLoss       = operate.OutlineLoss
	OutlinePackage  = operate.OutlinePackage
	OutlineRelease  = operate.OutlineRelease
)

// DescribeChart and CompareCharts open packages as ReadChart does.
func DescribeChart(ctx context.Context, data []byte) (*ChartPackage, error) {
	return operate.DescribeChart(ctx, data)
}
func CompareCharts(ctx context.Context, from, to []byte) (*ChartDifference, error) {
	return operate.CompareCharts(ctx, from, to)
}

// OutlineChart says what a package makes with its own values, rendered for a version of Kubernetes. No cluster is asked.
func OutlineChart(ctx context.Context, data []byte, name, version, kube string) (*ChartOutline, error) {
	return operate.OutlineChart(ctx, data, name, version, kube)
}

// OutlineUpgrade says what a package makes in the place of a former version, and what that upgrade does.
func OutlineUpgrade(ctx context.Context, former, next OutlinePackage, name, kube string, release OutlineRelease) (out *ChartOutline, change, own *ChartUpgrade, _ error) {
	return operate.OutlineUpgrade(ctx, former, next, name, kube, release)
}

// What can be wrong with an index.
var ErrNoIndex, ErrIndexLimit = operate.ErrNoIndex, operate.ErrIndexLimit

// ReadIndex answers the short form of the index in a file, as JSON with the names that Helm has and the newest version
// first. Like a chart it is read in a process of its own, and the answer is bounded. What describes a chart (the
// description, the keywords, the icon, the home page and the maintainers) stands only at its first version and at its
// newest one that is no pre-release.
func ReadIndex(ctx context.Context, path string) ([]byte, error) { return operate.ReadIndex(ctx, path) }

// Stable says that a version is no pre-release.
func Stable(version string) bool { return operate.Stable(version) }

// Excludes says that a chart does not allow the Kubernetes of a cluster. A chart that names no range, and a cluster whose
// version nobody knows, exclude nothing.
func Excludes(asks, cluster string) bool { return operate.Excludes(asks, cluster) }

// Offered says that a version can be chosen for a person who named none: no pre-release, not given up by its author, and
// allowed on the cluster.
func Offered(version, asks string, deprecated bool, cluster string) bool {
	return Stable(version) && !deprecated && !Excludes(asks, cluster)
}

// ReadIndexNames answers only the names of its charts.
func ReadIndexNames(ctx context.Context, path string) ([]string, error) {
	return operate.ReadIndexNames(ctx, path)
}

const (
	// RunType is a change of a release as it runs. Its address is that of the release: each has one run at most.
	RunType = "helm:runs"

	planRollback = "helm.release.rollback.plan"
	planUpgrade  = "helm.release.upgrade.plan"
	planInstall  = "helm.release.install.plan"
	planRecovery = "helm.release.recovery.plan"
	stopRun      = "helm.run.stop"
	readLogs     = "helm.run.logs"

	planUninstall = "helm.release.uninstall.plan"

	// longest is how long the events of a change can be followed. A wait has a limit of an hour, and a change can have
	// more than one. One that takes longer goes on, and its run still tells how it ends.
	longest = sdkaction.MaxDeadlineSeconds
)

var runFormat = resource.Representation{ID: "helm.run", Revision: "1"}

// Operations are the plans and runs of one connection. They outlive its clients, so that a page finds its run again
// after a reconnect.
type Operations struct{ *operate.Operations }

func NewOperations() *Operations { return &Operations{operate.New()} }

// changeActions change a release, or plan it. None is offered to an agent.
func changeActions() []sdkaction.Descriptor {
	never := false
	hidden := func(primary bool) *sdkaction.Presentation {
		return &sdkaction.Presentation{Primary: primary, Agent: &never, Palette: &never}
	}
	text := func(description string) sdkaction.SchemaProperty {
		return sdkaction.SchemaProperty{Type: sdkaction.SchemaString, Description: description}
	}
	number := func(description string) sdkaction.SchemaProperty {
		return sdkaction.SchemaProperty{Type: sdkaction.SchemaInteger, Description: description, Minimum: sdkaction.Number("1"), Maximum: sdkaction.Number(strconv.Itoa(1 << 31))}
	}
	choice := func(description string, of ...string) sdkaction.SchemaProperty {
		return sdkaction.SchemaProperty{Type: sdkaction.SchemaString, Description: description, Enum: of}
	}
	storage := choice("The store that holds the records, when both hold a release of this name.", "secret", "configmap")
	yes := text("The accept of a check, as a plan had it.")
	accept := sdkaction.SchemaProperty{Type: sdkaction.SchemaArray, Items: &yes, Description: "Accept the risk of these checks. Each holds for the objects and the data that the plan named, and for no others."}
	accepted := text("The risks that were accepted.")
	note := text("One line about this change, stored in the release and read by everybody who can read that. It is given with the start, and no plan has one.")
	limit := sdkaction.SchemaProperty{Type: sdkaction.SchemaInteger, Description: "The limit of each wait. It is given with the start, and changes nothing that a plan says.", Minimum: sdkaction.Number("60"), Maximum: sdkaction.Number("3600")}
	schema := func(required []string, properties map[string]sdkaction.SchemaProperty) *sdkaction.Schema {
		return sdkaction.Schema{Properties: properties, Required: required, AdditionalProperties: &never}.Ptr()
	}
	// What names a chart, for an install and for the copy of a release.
	chartFields := map[string]sdkaction.SchemaProperty{
		"source":     choice("Where the chart comes from: a configured repository, a registry, or a repository on Artifact Hub.", operate.FromRepository, operate.FromRegistry, operate.FromHub),
		"repository": text("The name of the configured repository."), "mark": text("Which address that repository has to have: a hash of it."), "chart": text("The name of the chart in it."), "reference": text("The chart in a registry: oci://host/path/chart."),
		"version": text("One exact version."), "digest": text("The digest that the package must have: sha256:…"),
		"values": text("The values, as YAML. They are kept only as long as the plan."),
	}
	place := text("A place in the values, as the plan of a copy names it.")
	copyFields := map[string]sdkaction.SchemaProperty{
		"copy":         text("What another release answered when it was asked to lend. Its values go into the new one, but for those that can be a secret, an address or a tie to its place."),
		"leave":        {Type: sdkaction.SchemaArray, Items: &place, Description: "Places where the default of the chart applies."},
		"leaveUnnamed": {Type: sdkaction.SchemaBoolean, Description: "Leave out the values whose names are not told."},
	}
	with := func(more ...map[string]sdkaction.SchemaProperty) map[string]sdkaction.SchemaProperty {
		out := maps.Clone(chartFields)
		for _, fields := range more {
			maps.Copy(out, fields)
		}
		return out
	}
	return []sdkaction.Descriptor{{
		ID: copyAction, Group: "inspection", Order: 210, Label: "Plan a copy", Description: "Fetch a chart, and say which values of another release go into a new one of it and which are left out. No value is told.",
		Scope: sdkaction.ScopeType, Effect: sdkaction.EffectRead, OpenWorld: true, DeadlineSeconds: 180, Presentation: hidden(false),
		ParamsSchema: schema([]string{"copy", "source", "version"}, with(copyFields)),
	}, {
		ID: planRollback, Group: "inspection", Order: 110, Label: "Plan a rollback", Description: "Say what a rollback would change. Nothing is changed, and values that can be secret are hidden.",
		Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectRead, DeadlineSeconds: 180, Presentation: hidden(false),
		ParamsSchema: schema([]string{"to"}, map[string]sdkaction.SchemaProperty{
			"to": number("The stored revision to go back to."), "repair": {Type: sdkaction.SchemaBoolean, Description: "Refuse any revision but the deployed one."}, "wait": choice("What to wait for.", operate.WaitHooks, operate.WaitWorkloads),
			"timeoutSeconds": {Type: sdkaction.SchemaInteger, Description: "The limit of each wait.", Minimum: sdkaction.Number("60"), Maximum: sdkaction.Number("3600")},
			"onFailure":      choice("What to do when applying fails.", operate.Leave, operate.RemoveCreated), "storage": storage,
			"accept": accept,
		}),
	}, {
		ID: operate.RollbackAction, Group: "helm", Order: 20, Label: "Roll back", Description: "Roll a release back as a plan says. The run tells each step.", Icon: "undo",
		Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectDestructive, Streaming: true, Cancellation: sdkaction.CancellationStop, DeadlineSeconds: longest, Presentation: hidden(false),
		Confirmation: &sdkaction.Confirmation{
			Title:   "Roll back Helm release {name}?",
			Message: "Applies the reviewed rollback, including any data loss it names.",
			Label:   "Roll back",
		},
		ParamsSchema: schema([]string{"plan", "digest", "release", "from", "to", "result", "summary"}, map[string]sdkaction.SchemaProperty{
			"plan": text("The plan that was reviewed."), "digest": text("Its digest."), "release": text("Namespace and name."), "from": number("The newest revision now."),
			"to": number("The revision to go back to."), "result": number("The revision that is stored."), "summary": text("What the plan does."), "deletesData": text("What holds data and is deleted."),
			"rights": text("What the release can do more than before."), "accepted": accepted, "note": note, "timeoutSeconds": limit,
		}),
	}, {
		ID: planUpgrade, Group: "inspection", Order: 130, Label: "Plan an upgrade", Description: "Fetch a chart, render it once, and say what an upgrade would change. Nothing is changed, and values that can be secret are hidden.",
		Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectRead, OpenWorld: true, DeadlineSeconds: 180, Presentation: hidden(false),
		ParamsSchema: schema([]string{"source"}, map[string]sdkaction.SchemaProperty{
			"source":     choice("Where the chart comes from: the release itself, a configured repository, or a registry.", operate.FromRelease, operate.FromRepository, operate.FromRegistry),
			"repository": text("The name of the configured repository."), "mark": text("Which address that repository has to have: a hash of it."), "chart": text("The name of the chart in it."), "reference": text("The chart in a registry: oci://host/path/chart."),
			"version": text("One exact version."), "digest": text("The digest that the package must have: sha256:…"),
			"values":         text("The values that change, as YAML. They are kept only as long as the plan."),
			"strategy":       choice("What happens to the values of the release.", operate.ResetThenReuse, operate.Reset, operate.Reuse),
			"wait":           choice("What to wait for.", operate.WaitHooks, operate.WaitWorkloads),
			"timeoutSeconds": {Type: sdkaction.SchemaInteger, Description: "The limit of each wait.", Minimum: sdkaction.Number("60"), Maximum: sdkaction.Number("3600")},
			"onFailure":      choice("What to do when the upgrade fails.", operate.Leave, operate.RollBack), "storage": storage,
			"accept": accept,
		}),
	}, {
		ID: operate.UpgradeAction, Group: "helm", Order: 10, Label: "Upgrade", Description: "Upgrade a release as a plan says. The run tells each step.", Icon: "arrow-up",
		Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectDestructive, Streaming: true, Cancellation: sdkaction.CancellationStop, DeadlineSeconds: longest, Presentation: hidden(false),
		Confirmation: &sdkaction.Confirmation{
			Title:   "Upgrade Helm release {name}?",
			Message: "Applies the reviewed upgrade, including any data loss it names.",
			Label:   "Upgrade",
		},
		ParamsSchema: schema([]string{"plan", "digest", "release", "from", "result", "chart", "summary"}, map[string]sdkaction.SchemaProperty{
			"plan": text("The plan that was reviewed."), "digest": text("Its digest."), "release": text("Namespace and name."), "from": number("The newest revision now."),
			"result": number("The revision that is stored."), "chart": text("The chart and its version."), "source": text("Where the chart comes from."), "package": text("The digest of the package."), "summary": text("What the plan does."),
			"deletesData": text("What holds data and is deleted."), "onFailure": text("What a rollback after a failure deletes."), "rights": text("What the release can do more than before."),
			"accepted": accepted, "note": note, "timeoutSeconds": limit,
		}),
	}, {
		ID: planInstall, Group: "inspection", Order: 140, Label: "Plan an install", Description: "Fetch a chart, render it once, and say what an install would make. Nothing is changed, and values that can be secret are hidden.",
		Scope: sdkaction.ScopeType, Effect: sdkaction.EffectRead, OpenWorld: true, DeadlineSeconds: 180, Presentation: hidden(false),
		ParamsSchema: schema([]string{"name", "source", "version"}, with(copyFields, map[string]sdkaction.SchemaProperty{
			"name":            text("The name of the new release."),
			"createNamespace": {Type: sdkaction.SchemaBoolean, Description: "Make the namespace when it is missing."},
			"skipCrds":        {Type: sdkaction.SchemaBoolean, Description: "Do not make the definitions of the crds folder."},
			"wait":            choice("What to wait for.", operate.WaitHooks, operate.WaitWorkloads),
			"timeoutSeconds":  {Type: sdkaction.SchemaInteger, Description: "The limit of each wait.", Minimum: sdkaction.Number("60"), Maximum: sdkaction.Number("3600")},
			"onFailure":       choice("What to do when the install fails.", operate.Leave, operate.Uninstall),
			"storage":         choice("The store for the record.", "secret", "configmap"),
			"accept":          accept,
		})),
	}, {
		ID: operate.InstallAction, Group: "helm", Order: 30, Label: "Install", Description: "Install a chart as a plan says. The run tells each step.", Icon: "package-plus",
		Scope: sdkaction.ScopeType, Effect: sdkaction.EffectWrite, Streaming: true, Cancellation: sdkaction.CancellationStop, DeadlineSeconds: longest, Presentation: hidden(false),
		Confirmation: &sdkaction.Confirmation{
			Title:   "Install {params.chart} as {params.release}?",
			Message: "Makes the reviewed release. Existing objects are not changed.",
			Label:   "Install",
		},
		ParamsSchema: schema([]string{"plan", "digest", "release", "result", "chart", "package", "summary"}, map[string]sdkaction.SchemaProperty{
			"plan": text("The plan that was reviewed."), "digest": text("Its digest."), "release": text("Namespace and name."), "result": number("The revision that is stored."),
			"chart": text("The chart and its version."), "source": text("Where the chart comes from."), "package": text("The digest of the package."), "summary": text("What the plan does."), "namespace": text("The namespace that is made."),
			"clusterWide": text("What acts outside of the namespace."), "onFailure": text("What happens after a failure."), "accepted": accepted, "note": note, "timeoutSeconds": limit,
		}),
	}, {
		ID: planUninstall, Group: "inspection", Order: 150, Label: "Plan an uninstall", Description: "Say what an uninstall would delete and what it would leave. Nothing is changed.",
		Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectRead, DeadlineSeconds: 180, Presentation: hidden(false),
		ParamsSchema: schema(nil, map[string]sdkaction.SchemaProperty{
			"keepHistory":    {Type: sdkaction.SchemaBoolean, Description: "Keep the records of the release."},
			"skipHooks":      {Type: sdkaction.SchemaBoolean, Description: "Do not run the hooks of the chart."},
			"timeoutSeconds": {Type: sdkaction.SchemaInteger, Description: "The limit of each wait.", Minimum: sdkaction.Number("60"), Maximum: sdkaction.Number("3600")},
			"storage":        storage,
			"accept":         accept,
		}),
	}, {
		ID: operate.UninstallAction, Group: "helm", Order: 50, Label: "Uninstall", Description: "Uninstall a release as a plan says. The run tells each step.", Icon: "trash",
		Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectDestructive, Streaming: true, Cancellation: sdkaction.CancellationStop, DeadlineSeconds: longest, Presentation: hidden(false),
		Confirmation: &sdkaction.Confirmation{
			Title:   "Uninstall Helm release {name}?",
			Message: "Deletes what the reviewed plan names, including any data loss.",
			Label:   "Uninstall",
		},
		ParamsSchema: schema([]string{"plan", "digest", "release", "result", "summary", "history"}, map[string]sdkaction.SchemaProperty{
			"plan": text("The plan that was reviewed."), "digest": text("Its digest."), "release": text("Namespace and name."), "result": number("The newest revision."),
			"summary": text("What the plan does."), "history": text("What happens to the records."), "deletesData": text("What holds data and is deleted."), "accepted": accepted, "timeoutSeconds": limit,
		}),
	}, {
		ID: planRecovery, Group: "inspection", Order: 120, Label: "Plan a recovery", Description: "Say what is known of a Helm operation without a result. Nothing is changed.",
		Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectRead, DeadlineSeconds: 60, Presentation: hidden(false),
		ParamsSchema: schema(nil, map[string]sdkaction.SchemaProperty{"storage": storage}),
	}, {
		ID: operate.RecoverAction, Group: "helm", Order: 60, Label: "Mark as failed", Description: "Mark the record of a Helm operation without a result as failed.",
		Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectWrite, DeadlineSeconds: 60, Presentation: hidden(false),
		Confirmation: &sdkaction.Confirmation{
			Title:   "Mark the unfinished operation of {name} as failed?",
			Message: "No other client may still work on it. Marks the pending revision as failed.",
			Label:   "Mark as failed",
		},
		ParamsSchema: schema([]string{"plan", "digest", "release", "revision", "summary"}, map[string]sdkaction.SchemaProperty{
			"plan": text("The plan that was reviewed."), "digest": text("Its digest."), "release": text("Namespace and name."), "revision": number("The pending revision."), "summary": text("What the plan does."),
		}),
	}}
}

func isChange(id string) bool {
	return isInstall(id) || slices.Contains([]string{planRollback, operate.RollbackAction, planUpgrade, operate.UpgradeAction, planUninstall, operate.UninstallAction, planRecovery, operate.RecoverAction}, id)
}

// isInstall says that an action makes a release, so that its target is the type and not a release.
func isInstall(id string) bool {
	return id == planInstall || id == copyAction || id == operate.InstallAction
}

// isOfType says that an action is about a namespace, and names no release.
func isOfType(id string) bool { return isInstall(id) || id == choicesAction }

func planOfInstall(ctx context.Context, c *Client, connection, namespace, action string, input resource.Value) (map[string]any, error) {
	given, err := inputOf(input)
	if err != nil {
		return nil, err
	}
	k := releases.Key{Namespace: namespace}
	k.Name, _ = given["name"].(string)
	options, asked := chosen(given)
	var made *copied
	if action == copyAction || asksCopy(given) {
		of, err := c.copyOf(ctx, connection, given, asked)
		if err != nil {
			return nil, err
		}
		if action == copyAction {
			return of.answer(), nil
		}
		if err := of.decided(); err != nil {
			return nil, err
		}
		made, asked.Values, asked.Emptied = &of, of.Merged, of.Emptied
	}
	options.New = &operate.NewRelease{}
	options.New.CreateNamespace, _ = given["createNamespace"].(bool)
	if made != nil {
		options.New.CopyOf = &made.source
	}
	options.New.SkipDefinitions, _ = given["skipCrds"].(bool)
	options.Strategy = ""
	if options.Storage == "" {
		options.Storage = c.storage
	}
	plan, err := c.operations.PlanInstall(ctx, c.from, k, options, asked)
	if err != nil || made == nil {
		return plan, err
	}
	plan["copy"] = made.answer()
	return plan, made.sameChart(plan)
}

// chosen reads what the plans of all changes ask for.
func chosen(given map[string]any) (operate.Options, operate.Upgrade) {
	options := operate.Options{Wait: operate.WaitWorkloads, OnFailure: operate.Leave, Timeout: 5 * time.Minute, Strategy: operate.ResetThenReuse}
	if seconds, ok := given["timeoutSeconds"].(int64); ok {
		options.Timeout = time.Duration(seconds) * time.Second
	}
	ids, _ := given["accept"].([]any)
	for _, id := range ids {
		if text, _ := id.(string); !slices.Contains(options.Accept, text) {
			options.Accept = append(options.Accept, text)
		}
	}
	var asked operate.Upgrade
	for name, value := range map[string]*string{
		"wait": &options.Wait, "onFailure": &options.OnFailure, "storage": &options.Storage, "strategy": &options.Strategy,
		"values": &asked.Values, "source": &asked.Source.Kind, "repository": &asked.Source.Repository, "chart": &asked.Source.Chart,
		"reference": &asked.Source.Reference, "version": &asked.Source.Version, "digest": &asked.Source.Digest,
		"mark": &asked.Source.Mark,
	} {
		if text, ok := given[name].(string); ok {
			*value = text
		}
	}
	return options, asked
}

func runActions() []sdkaction.Descriptor {
	never := false
	return []sdkaction.Descriptor{{
		ID: stopRun, Group: "helm", Order: 10, Label: "Stop", Description: "Start no further change of this run. What was changed stays changed.", Icon: "ban",
		Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectWrite, DeadlineSeconds: 30, Presentation: &sdkaction.Presentation{Agent: &never, Palette: &never},
		Confirmation: &sdkaction.Confirmation{
			Title:   "Stop the change of {name}?",
			Message: "Starts no further change. What was changed stays changed.",
			Label:   "Stop",
		},
		ParamsSchema: sdkaction.Schema{
			Properties: map[string]sdkaction.SchemaProperty{"run": {Type: sdkaction.SchemaString, Description: "The run to stop."}}, Required: []string{"run"}, AdditionalProperties: &never,
		}.Ptr(),
	}, {
		// A program can write a secret into its log, so no agent has this.
		ID: readLogs, Group: "inspection", Order: 20, Label: "Read the last lines", Description: "Read the last log lines of the Pods that failed in this run.",
		Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectRead, DeadlineSeconds: 10, Presentation: &sdkaction.Presentation{Agent: &never, Palette: &never},
		ParamsSchema: sdkaction.Schema{
			Properties: map[string]sdkaction.SchemaProperty{"run": {Type: sdkaction.SchemaString, Description: "The run."}}, Required: []string{"run"}, AdditionalProperties: &never,
		}.Ptr(),
	}}
}

// changeRelease answers one of changeActions.
func changeRelease(ctx context.Context, c *Client, k releases.Key, action string, input resource.Value) (map[string]any, error) {
	given, err := inputOf(input)
	if err != nil {
		return nil, err
	}
	switch action {
	case planRollback, planUpgrade:
		options, asked := chosen(given)
		if action == planUpgrade {
			return c.operations.PlanUpgrade(ctx, c.from, k, options, asked)
		}
		options.Strategy = ""
		to, _ := given["to"].(int64)
		options.To = int(to)
		options.Repair, _ = given["repair"].(bool)
		return c.operations.Plan(ctx, c.from, k, options)
	case planUninstall:
		options, _ := chosen(given)
		options = operate.Options{Timeout: options.Timeout, Storage: options.Storage, Accept: options.Accept, Away: &operate.Away{}}
		options.Away.KeepHistory, _ = given["keepHistory"].(bool)
		options.Away.SkipHooks, _ = given["skipHooks"].(bool)
		return c.operations.PlanUninstall(ctx, c.from, k, options)
	case planRecovery:
		storage, _ := given["storage"].(string)
		return c.operations.PlanRecovery(ctx, c.from, k, storage)
	}
	return c.operations.Recover(ctx, c.from, k, given)
}

// inputOf answers an input with every whole number as one type. The controller checked it against the schema.
func inputOf(input resource.Value) (map[string]any, error) {
	native, err := resource.NativeFromValue(input)
	if err != nil {
		return nil, err
	}
	given, _ := native.(map[string]any)
	for name, value := range given {
		switch v := value.(type) {
		case float64:
			given[name] = int64(v)
		case uint64:
			given[name] = int64(v)
		}
	}
	return given, nil
}

// RunResourceType describes the runs. scope is that of the releases.
func RunResourceType() resource.ResourceType {
	out := resource.ResourceType{
		Type: RunType, DisplayName: "Run", Plural: "Runs", Description: "A change of a Helm release that Omniview made, step by step. It is kept in memory: after a restart Helm's record is all that is known.",
		IdentityDimensions: []resource.Dimension{{Name: "namespace"}}, QueryDimensions: []resource.Dimension{{Name: "namespace"}, {Name: "name", SelectsID: true}},
		Representations: []resource.Representation{runFormat}, DefaultRepresentation: runFormat.ID, AgentValues: resource.AgentValuesHidden,
	}
	scope := resource.QueryScope{{Dimension: "namespace", Match: resource.ScopeAny}, {Dimension: "name", Match: resource.ScopeAny}}
	for _, operation := range []resource.Operation{resource.OperationGet, resource.OperationEnumerate, resource.OperationAction} {
		out.Capabilities = append(out.Capabilities, resource.Capability{Operation: operation, Scope: scope})
	}
	out.Capabilities = append(out.Capabilities, resource.Capability{Operation: resource.OperationSourceUpdates, Scope: scope, Guarantee: resource.ContinuityBestEffort})
	return out
}

func RunDefinition() resource.ResourceDefinition {
	return resource.ResourceDefinition{ColumnDefs: []resource.ColumnDefinition{
		{ID: "name", Header: "Release", Accessors: "metadata.name"},
		{ID: "namespace", Header: "Namespace", Accessors: "metadata.namespace"},
		{ID: "operation", Header: "Operation", Accessors: "operation"},
		{ID: "state", Header: "State", Accessors: "state", ColorMap: map[string]string{
			"checking": "info", "running": "info", "stopping": "warning", "succeeded": "success", "failed": "danger", "stopped": "neutral", "refused": "warning", "recorded": "neutral", "unknown": "warning",
		}},
		{ID: "started", Header: "Started", Accessors: "started", Formatter: "AGE"},
	}}
}

// RunRegistration answers the runs of a connection. T is the plugin's client of a connection, and client finds the module's.
func RunRegistration[T any](client func(context.Context, *T, resource.AccessRoute) (*Client, error)) resource.Registration[T] {
	return resource.Registration[T]{
		Type: RunType, Actions: runActions(),
		Get: func(ctx context.Context, native *T, req resource.GetRequest) (resource.Record, error) {
			c, err := client(ctx, native, req.Route)
			if err != nil {
				return resource.Record{}, err
			}
			k, err := releaseOf(req.Reference)
			if err != nil {
				return resource.Record{}, err
			}
			address := req.Reference.Address
			body, _, err := c.run(ctx, k)
			if err != nil {
				return resource.Record{}, classify(err)
			}
			return runRecord(body, k, origin{address.Provider, address.Authority, address.Type})
		},
		Enumerate: func(ctx context.Context, native *T, req resource.EnumerateRequest) (resource.SourcePage, error) {
			c, err := client(ctx, native, req.Target.Route)
			if err != nil {
				return resource.SourcePage{}, err
			}
			f, err := newRunFollow(c, req.Target)
			if err != nil {
				return resource.SourcePage{}, err
			}
			rows, _, err := f.rows(ctx)
			if err != nil {
				return resource.SourcePage{}, classify(err)
			}
			page := resource.SourcePage{Records: []resource.Record{}, Coverage: resource.Coverage{Kind: "complete"}, Consistency: resource.ConsistencyBestEffort}
			for _, k := range sortedKeys(rows) {
				record, err := runRecord(rows[k], k, f.from)
				if err != nil {
					return resource.SourcePage{}, err
				}
				page.Records = append(page.Records, record)
			}
			total := strconv.Itoa(len(page.Records))
			page.Count = resource.Count{Kind: "exact", Value: &total}
			return page, nil
		},
		Source: func(ctx context.Context, native *T, req resource.SourceRequest, emit resource.SourceEmitter) error {
			c, err := client(ctx, native, req.Target.Route)
			if err != nil {
				return err
			}
			f, err := newRunFollow(c, req.Target)
			if err != nil {
				return err
			}
			return classify(f.follow(ctx, emit))
		},
		Action: func(ctx context.Context, native *T, req resource.ActionRequest) (resource.Value, error) {
			c, err := client(ctx, native, req.Route)
			if err != nil {
				return resource.Value{}, err
			}
			k, err := releaseOf(req.Reference)
			if err != nil {
				return resource.Value{}, err
			}
			var answer map[string]any
			switch id := req.Input.Map["run"].String; req.Action {
			case stopRun:
				answer, err = c.operations.Stop(k, id)
			case readLogs:
				answer, err = c.operations.Logs(ctx, c.from, k, id)
			default:
				return resource.Value{}, resource.NewError("UNSUPPORTED", "A run has no such action.")
			}
			if err != nil {
				return resource.Value{}, classify(err)
			}
			return resource.ValueFromNative(answer)
		},
	}
}

func releaseOf(reference resource.ResourceReference) (releases.Key, error) {
	if reference.Incarnation != nil {
		return releases.Key{}, resource.NewError("RESET_REQUIRED", "Helm cannot verify a release incarnation.")
	}
	k := releases.Key{Namespace: reference.Address.Scope[0].Value, Name: reference.Address.ID}
	if len(validation.IsDNS1123Label(k.Namespace)) != 0 || len(validation.IsDNS1123Subdomain(k.Name)) != 0 {
		return releases.Key{}, resource.NewError("INVALID_REQUEST", "Choose a valid namespace and release name.")
	}
	return k, nil
}

// run answers the run that is known of a release, or else what its newest record says. stored says that
// the next change is to be looked for in the records.
func (c *Client) run(ctx context.Context, k releases.Key) (body map[string]any, stored bool, err error) {
	if run := c.operations.Run(k); run != nil {
		if !run.Unsure() {
			return run.Object(), false, nil
		}
		// Helm's record wins over what was seen of it.
		_ = c.operations.Settle(ctx, c.from, run)
		return run.Object(), run.Unsure(), nil
	}
	found, _, err := c.operations.Look(ctx, c.from, k)
	if err != nil {
		return nil, false, err
	}
	return found.Object(), true, nil
}

func runRecord(object map[string]any, k releases.Key, from origin) (resource.Record, error) {
	body, err := resource.ValueFromNative(object)
	if err != nil {
		return resource.Record{}, err
	}
	return resource.Record{Reference: from.reference(k), Body: body, Representation: runFormat, Coverage: resource.Coverage{Kind: "complete"}}, nil
}

// runFollow is a reader of runs: of one release, which always has an answer, or of all that are in memory.
type runFollow struct {
	c      *Client
	from   origin
	scopes []releases.Scope
	one    *releases.Key
	sent   map[releases.Key]map[string]any
}

func newRunFollow(c *Client, target resource.ReadTarget) (*runFollow, error) {
	target, _, err := resource.CanonicalReadTarget(target)
	if err != nil {
		return nil, err
	}
	scopes, err := scopesOf(target.Scope)
	if err != nil {
		return nil, err
	}
	f := &runFollow{c: c, from: origin{target.Provider, target.Authority, target.Type}, scopes: scopes, sent: make(map[releases.Key]map[string]any)}
	if k, err := oneRelease(scopes); err == nil {
		f.one = &k
	}
	return f, nil
}

func covers(s releases.Scope, k releases.Key) bool {
	return (s.Namespace == "" || s.Namespace == k.Namespace) && (len(s.Names) == 0 || slices.Contains(s.Names, k.Name))
}

func sortedKeys[V any](of map[releases.Key]V) []releases.Key {
	out := make([]releases.Key, 0, len(of))
	for k := range of {
		out = append(out, k)
	}
	slices.SortFunc(out, releases.Key.Compare)
	return out
}

func (f *runFollow) rows(ctx context.Context) (rows map[releases.Key]map[string]any, stored bool, err error) {
	rows = make(map[releases.Key]map[string]any)
	if f.one != nil {
		body, stored, err := f.c.run(ctx, *f.one)
		if resource.ErrorCode(err) == "NOT_FOUND" {
			return rows, true, nil
		}
		if err == nil {
			rows[*f.one] = body
		}
		return rows, stored, err
	}
	for _, run := range f.c.operations.Runs() {
		if slices.ContainsFunc(f.scopes, func(s releases.Scope) bool { return covers(s, run.Key) }) {
			rows[run.Key] = run.Object()
		}
	}
	return rows, false, nil
}

// follow answers the runs and then every change of them. A release without a run is followed by its records.
func (f *runFollow) follow(ctx context.Context, emit resource.SourceEmitter) error {
	changed, leave := f.c.operations.Watch()
	defer leave()
	ctx, stop := context.WithCancel(ctx)
	defer stop()
	coverage := resource.SourceCoverage{Enumeration: resource.EnumerationExhausted, Consistency: resource.ConsistencyBestEffort, Limitations: []string{}}
	recorded := make(chan struct{}, 1)
	if f.one != nil {
		watch, err := f.c.reader.Follow(ctx, f.scopes, false)
		switch {
		case err == nil:
			defer watch.Close()
			go func() {
				for {
					if _, err := watch.Next(ctx); err != nil {
						return
					}
					select {
					case recorded <- struct{}{}:
					default:
					}
				}
			}()
		case ctx.Err() != nil:
			return ctx.Err()
		default: // A run is told all the same.
			coverage.Limitations = append(coverage.Limitations, "Helm's records are not followed. A release without a run is read once.")
		}
	}
	rows, stored, err := f.rows(ctx)
	if err != nil {
		return err
	}
	var first []resource.SourceObservation
	for _, k := range sortedKeys(rows) {
		record, err := runRecord(rows[k], k, f.from)
		if err != nil {
			return err
		}
		first = append(first, resource.SourceObservation{Record: resource.CompactSourceRecord(record)})
		f.sent[k] = rows[k]
	}
	if len(first) != 0 {
		if err := emit.Snapshot(ctx, first); err != nil {
			return err
		}
	}
	if err := emit.EndSnapshot(ctx, coverage, resource.ContinuityBestEffort); err != nil {
		return err
	}
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-changed:
			if stored && f.one != nil && f.c.operations.Run(*f.one) == nil {
				continue // Another release changed.
			}
		case <-recorded:
			if !stored {
				continue // The run says more than its record.
			}
		}
		if rows, stored, err = f.rows(ctx); err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			var told *resource.ResourceOperationError
			if errors.As(err, &told) {
				return err
			}
			continue // The page keeps what it has. The next change is read again.
		}
		var changes []resource.SourceChange
		for _, k := range sortedKeys(rows) {
			if reflect.DeepEqual(f.sent[k], rows[k]) {
				continue
			}
			record, err := runRecord(rows[k], k, f.from)
			if err != nil {
				return err
			}
			f.sent[k] = rows[k]
			changes = append(changes, resource.SourceChange{Kind: resource.SourceChangeUpsert, Observation: &resource.SourceObservation{Record: resource.CompactSourceRecord(record)}})
		}
		for _, k := range sortedKeys(f.sent) {
			if rows[k] == nil {
				delete(f.sent, k)
				reference := f.from.reference(k)
				changes = append(changes, resource.SourceChange{Kind: resource.SourceChangeRemove, Reference: &reference})
			}
		}
		if len(changes) != 0 {
			if err := emit.Changes(ctx, changes, nil); err != nil {
				return err
			}
		}
	}
}
