package helmreleases

import (
	"context"
	"slices"
	"strconv"
	"strings"
	"time"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"k8s.io/apimachinery/pkg/util/validation"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/operate"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/releases"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

const (
	compareAction  = "helm.release.compare"
	manifestAction = "helm.release.manifest"
	healthAction   = "helm.releases.health"
	gapsAction     = "helm.releases.gaps"
)

// IsAction says that the module answers an action, and not the code that it replaces.
func IsAction(id string) bool {
	return id == compareAction || id == manifestAction || id == liveAction || id == choicesAction || id == affectedAction || id == healthAction || id == gapsAction || id == outsideAction || id == lendAction || id == besideAction || isChange(id)
}

// readActions answer questions that need more than an address: which revisions, and which object.
// A stored revision does not change what it holds, so neither declares anything to follow.
func readActions() []sdkaction.Descriptor {
	// Agents never get the values of releases, and a masked answer still holds some.
	never := false
	revision := func(description string) sdkaction.SchemaProperty {
		return sdkaction.SchemaProperty{Type: sdkaction.SchemaInteger, Description: description, Minimum: sdkaction.Number("1"), Maximum: sdkaction.Number(strconv.Itoa(1 << 31))}
	}
	text := func(description string) sdkaction.SchemaProperty {
		return sdkaction.SchemaProperty{Type: sdkaction.SchemaString, Description: description}
	}
	return append(besideDescriptors(), []sdkaction.Descriptor{choicesOf(), compareLive(), outsideWrites(), {
		ID: compareAction, Group: "inspection", Order: 90, Label: "Compare revisions", Description: "Compare two stored revisions field by field. Values that can be secret are hidden.",
		Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectRead, Idempotent: true, DeadlineSeconds: 60,
		Presentation: &sdkaction.Presentation{Agent: &never, Palette: &never},
		ParamsSchema: sdkaction.Schema{
			Properties:           map[string]sdkaction.SchemaProperty{"from": revision("The older revision."), "to": revision("The newer revision.")},
			Required:             []string{"from", "to"},
			AdditionalProperties: &never,
		}.Ptr(),
	}, {
		ID: manifestAction, Group: "inspection", Order: 100, Label: "Read a stored object", Description: "Read one object of a stored manifest. Values that can be secret are hidden.",
		Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectRead, Idempotent: true, DeadlineSeconds: 60,
		Presentation: &sdkaction.Presentation{Agent: &never, Palette: &never},
		ParamsSchema: sdkaction.Schema{
			Properties: map[string]sdkaction.SchemaProperty{
				"revision": revision("The stored revision."), "apiVersion": text("The API version in the manifest."), "kind": text("The kind in the manifest."),
				"name": text("The name in the manifest."), "namespace": text("The namespace in the manifest, when it has one."),
				"hook": {Type: sdkaction.SchemaBoolean, Description: "The object is a hook."},
			},
			Required:             []string{"revision", "apiVersion", "kind", "name"},
			AdditionalProperties: &never,
		}.Ptr(),
	}, affectedDescriptor(), {
		ID: healthAction, Group: "inspection", Order: 110, Label: "Check health", Description: "Read the workloads of all releases once. Nothing is followed.",
		Scope: sdkaction.ScopeType, Effect: sdkaction.EffectRead, Idempotent: true, DeadlineSeconds: 60,
		Presentation: &sdkaction.Presentation{Agent: &never, Palette: &never},
		ParamsSchema: sdkaction.Schema{Properties: map[string]sdkaction.SchemaProperty{}, AdditionalProperties: &never}.Ptr(),
	}, {
		ID: gapsAction, Group: "inspection", Order: 220, Label: "Read what a list lacks", Description: "Say which storages of releases are refused or give no answer.",
		Scope: sdkaction.ScopeType, Effect: sdkaction.EffectRead, Idempotent: true, DeadlineSeconds: 60,
		Presentation: &sdkaction.Presentation{Agent: &never, Palette: &never},
		ParamsSchema: sdkaction.Schema{Properties: map[string]sdkaction.SchemaProperty{}, AdditionalProperties: &never}.Ptr(),
	}}...)
}

// checkHealth reads the workloads of the releases in a scope once, for a page of many clusters that follows none.
func checkHealth(ctx context.Context, c *Client, target *resource.TypeActionTarget) (resource.Value, error) {
	if target == nil {
		return resource.Value{}, resource.NewError("INVALID_REQUEST", "This action is about all releases.")
	}
	if err := resource.ValidateScope(target.Scope); err != nil {
		return resource.Value{}, err
	}
	scopes, err := scopesOf(target.Scope)
	if err != nil {
		return resource.Value{}, err
	}
	rows, denied, err := selectedReleases(ctx, c.reader, resource.ReadTarget{Scope: target.Scope, Representation: releaseFormat.ID}, false)
	if err != nil {
		return resource.Value{}, err
	}
	health, silent, err := c.reader.Check(ctx, rows, slices.ContainsFunc(scopes, func(s releases.Scope) bool { return s.Namespace == "" }))
	if err != nil {
		return resource.Value{}, err
	}
	items := make([]any, 0, len(rows))
	for _, row := range rows {
		if found := health[releases.Key{Namespace: row.Namespace, Name: row.Name}]; found != nil {
			items = append(items, map[string]any{"namespace": row.Namespace, "name": row.Name, "revision": row.Revision, "health": found})
		}
	}
	return resource.ValueFromNative(map[string]any{"at": time.Now().UTC().Format(time.RFC3339), "releases": items, "missed": denied, "silent": manifests.List(silent)})
}

// readGaps says what a list of the releases in a scope lacks: the coverage that a window hears of a list has no reason.
func readGaps(ctx context.Context, c *Client, target *resource.TypeActionTarget) (resource.Value, error) {
	if target == nil {
		return resource.Value{}, resource.NewError("INVALID_REQUEST", "This action is about all releases.")
	}
	if err := resource.ValidateScope(target.Scope); err != nil {
		return resource.Value{}, err
	}
	scopes, err := scopesOf(target.Scope)
	if err != nil {
		return resource.Value{}, err
	}
	gaps, err := c.reader.Gaps(ctx, scopes)
	if err != nil {
		return resource.Value{}, err
	}
	items := make([]any, len(gaps))
	for i, gap := range gaps {
		items[i] = map[string]any{"namespace": gap.Namespace, "resource": gap.Resource, "refused": gap.Refused}
	}
	return resource.ValueFromNative(map[string]any{"gaps": items})
}

// namespaceOf answers the one namespace that a type action names.
func namespaceOf(target *resource.TypeActionTarget) (string, error) {
	if err := resource.ValidateScope(target.Scope); err != nil {
		return "", err
	}
	namespace := ""
	for _, c := range target.Scope {
		switch {
		case c.Dimension == "name" && c.Match == resource.ScopeAny: // The input names the new release.
		case c.Dimension == "namespace" && c.Match == resource.ScopeOneOf && c.Values != nil && len(*c.Values) == 1:
			namespace = (*c.Values)[0]
		default:
			return "", errOneNamespace
		}
	}
	if len(validation.IsDNS1123Label(namespace)) != 0 {
		return "", errOneNamespace
	}
	return namespace, nil
}

var errOneNamespace = resource.NewError("INVALID_REQUEST", "Choose one namespace for the release.")

// targetOf answers the release of an action, or for an install its namespace alone.
func targetOf(req resource.ActionRequest) (releases.Key, error) {
	if (req.TypeTarget != nil) != isOfType(req.Action) {
		return releases.Key{}, resource.NewError("INVALID_REQUEST", "This action has another target.")
	}
	if req.TypeTarget != nil {
		namespace, err := namespaceOf(req.TypeTarget)
		return releases.Key{Namespace: namespace}, err
	}
	return releaseOf(req.Reference)
}

// streamAction does what a plan says, and tells how it goes until it ended.
func streamAction(ctx context.Context, c *Client, req resource.ActionRequest, out chan<- operate.Event) error {
	k, err := targetOf(req)
	if err != nil {
		return err
	}
	given, err := inputOf(req.Input)
	if err != nil {
		return err
	}
	if req.Action == operate.InstallAction {
		of, _ := given["release"].(string)
		k.Name, _ = strings.CutPrefix(of, k.Namespace+"/")
	}
	at := operate.Place{ResourceAddress: req.Reference.Address, Route: req.Route, Representation: releaseFormat.ID}
	if of := req.TypeTarget; of != nil {
		at.ResourceAddress = resource.ResourceAddress{Provider: of.Provider, Authority: of.Authority, Type: of.Type, ID: k.Name, Scope: []resource.ScopeEntry{{Dimension: "namespace", Value: k.Namespace}}}
	}
	return c.operations.Stream(ctx, c.from, k, given, req.Action, at, out)
}

func runAction(ctx context.Context, c *Client, req resource.ActionRequest) (resource.Value, error) {
	if req.Action == healthAction {
		return checkHealth(ctx, c, req.TypeTarget)
	}
	if req.Action == gapsAction {
		return readGaps(ctx, c, req.TypeTarget)
	}
	k, err := targetOf(req)
	if err != nil {
		return resource.Value{}, err
	}
	namespace, address := k.Namespace, req.Reference.Address
	if req.Action == choicesAction {
		answer, err := c.operations.Choices(ctx, c.from, namespace)
		if err != nil {
			return resource.Value{}, err
		}
		return resource.ValueFromNative(answer)
	}
	if req.TypeTarget != nil {
		answer, err := planOfInstall(ctx, c, req.Route.Connection, namespace, req.Action, req.Input)
		if err != nil {
			return resource.Value{}, err
		}
		return resource.ValueFromNative(answer)
	}
	if isChange(req.Action) {
		answer, err := changeRelease(ctx, c, k, req.Action, req.Input)
		if err != nil {
			return resource.Value{}, err
		}
		return resource.ValueFromNative(answer)
	}
	c.reader.Touch(namespace, address.ID, manifests.Glanced)
	// The controller checked the input against the schema of the action.
	number := func(name string) int {
		value := req.Input.Map[name]
		if value.Kind == "double" { // An integer all the same: the schema admits no other.
			return int(value.Double)
		}
		n, _ := strconv.Atoi(value.Int)
		return n
	}
	var answer map[string]any
	switch req.Action {
	case compareAction:
		from, to := number("from"), number("to")
		if from < 1 || to < 1 || from == to {
			return resource.Value{}, resource.NewError("INVALID_INPUT", "Choose two different revisions.")
		}
		comparison, err := c.reader.Compare(ctx, namespace, address.ID, from, to)
		if err != nil {
			return resource.Value{}, err
		}
		answer = comparison.Object()
	case liveAction:
		if answer, err = c.operations.CompareLive(ctx, c.from, k, number("revision"), req.Input.Map["storage"].String); err != nil {
			return resource.Value{}, err
		}
	case outsideAction:
		if answer, err = c.operations.Outside(ctx, c.from, k, number("revision"), req.Input.Map["storage"].String); err != nil {
			return resource.Value{}, err
		}
	case manifestAction:
		in := req.Input.Map
		object := manifests.Object{APIVersion: in["apiVersion"].String, Kind: in["kind"].String, Name: in["name"].String, Namespace: in["namespace"].String}
		masked, err := c.reader.Manifest(ctx, namespace, address.ID, number("revision"), object, in["hook"].Bool)
		if err != nil {
			return resource.Value{}, err
		}
		answer = masked.Fields()
	case lendAction, besideAction:
		var err error
		if req.Action == lendAction {
			answer, err = c.lend(ctx, req.Route.Connection, k, req.Input.Map)
		} else {
			answer, err = c.compareWith(ctx, req.Route.Connection, k, req.Input.Map["ticket"].String)
		}
		if err != nil {
			return resource.Value{}, err
		}
	case affectedAction:
		var err error
		if answer, err = c.operations.Affected(ctx, c.from, k, req.Input.Map["plan"].String); err != nil {
			return resource.Value{}, err
		}
	default:
		return resource.Value{}, resource.NewError("UNSUPPORTED", "Helm has no such action.")
	}
	return resource.ValueFromNative(answer)
}
