package resource

import (
	"github.com/omniview/kubernetes/pkg/plugin/nodewait"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"k8s.io/utils/ptr"
)

// What the page asks about, and tells, the terminal it opened for a Node shell. Cancel: the person said no to the host's
// question, or it could not be asked, or it was withdrawn, and no action of this backend heard of it. Waiting: whether the
// terminal of a press is still there to be answered. Neither touches the cluster.
const (
	nodeShellCancelAction  = "kubernetes.node-shell-cancel.v1"
	nodeShellWaitingAction = "kubernetes.node-shell-waiting.v1"
)

// nodeShellUnasked is the one reason a page can give a cancel: the host had no way to ask.
const nodeShellUnasked = "unasked"

func nodeShellDescriptor(id, label, description string, order int32, more map[string]sdkaction.SchemaProperty) sdkaction.Descriptor {
	properties := map[string]sdkaction.SchemaProperty{"terminal": {Type: sdkaction.SchemaString, MinLength: ptr.To(uint64(1)), Description: "The terminal that waits."}}
	for name, property := range more {
		properties[name] = property
	}
	return sdkaction.Descriptor{
		ID: id, Label: label, Description: description, Icon: "square-terminal",
		Group: "inspection", Order: order, Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectRead, Hidden: true,
		Presentation: &sdkaction.Presentation{Agent: ptr.To(false)},
		ParamsSchema: &sdkaction.Schema{Properties: properties, Required: []string{"terminal"}, AdditionalProperties: ptr.To(false)},
	}
}

func nodeShellCancelDescriptor() sdkaction.Descriptor {
	return nodeShellDescriptor(nodeShellCancelAction, "Stop waiting for a Node shell", "Ends the terminal that waits for a Node shell that was not started.", 60,
		map[string]sdkaction.SchemaProperty{"reason": {Type: sdkaction.SchemaString, Enum: []string{nodeShellUnasked}, Description: "Why, when the person was never asked."}})
}

func nodeShellWaitingDescriptor() sdkaction.Descriptor {
	descriptor := nodeShellDescriptor(nodeShellWaitingAction, "Look for a waiting Node shell", "Says whether a terminal still waits for the answer about its Node shell.", 70, nil)
	descriptor.OutputSchema = &sdkaction.Schema{
		Properties: map[string]sdkaction.SchemaProperty{"waiting": {Type: sdkaction.SchemaBoolean, Description: "Whether the terminal still waits."}},
		Required:   []string{"waiting"}, AdditionalProperties: ptr.To(false),
	}
	return descriptor
}

func nodeShellWait(request resourcev2.ActionRequest) (resourcev2.Value, error) {
	input, uid := request.Input.Map, request.Reference.Incarnation
	terminal, reason := input["terminal"], input["reason"]
	words, params := nodewait.NotStarted, 1
	if request.Action == nodeShellCancelAction && reason.Kind == "string" && reason.String == nodeShellUnasked {
		words, params = nodewait.NotAsked, 2
	}
	if len(input) != params || terminal.Kind != "string" || terminal.String == "" || uid == nil {
		return resourcev2.Value{}, resourcev2.NewError("INVALID_REQUEST", "The waiting terminal of one verified Node is required")
	}
	key := nodewait.Key{Connection: request.Route.Connection, Node: request.Reference.Address.ID, UID: *uid, Terminal: terminal.String}
	if request.Action == nodeShellWaitingAction {
		return resourcev2.ValueFromNative(map[string]any{"waiting": nodewait.Waiting(key)})
	}
	nodewait.Cancel(key, words)
	return resourcev2.ValueFromNative(map[string]any{})
}
