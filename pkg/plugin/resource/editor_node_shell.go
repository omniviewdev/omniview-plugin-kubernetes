package resource

import (
	"github.com/omniview/kubernetes/pkg/plugin/nodewait"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"k8s.io/utils/ptr"
)

// What the page tells the terminal it opened for a Node shell that is not coming: the person said no to the host's question,
// or the question was withdrawn, and no action of this backend heard of it. It changes nothing in the cluster.
const nodeShellCancelAction = "kubernetes.node-shell-cancel.v1"

func nodeShellCancelDescriptor() sdkaction.Descriptor {
	return sdkaction.Descriptor{
		ID: nodeShellCancelAction, Label: "Stop waiting for a Node shell", Description: "Ends the terminal that waits for a Node shell that was not started.", Icon: "x",
		Group: "inspection", Order: 60, Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectRead, Hidden: true,
		Presentation: &sdkaction.Presentation{Agent: ptr.To(false)},
		ParamsSchema: &sdkaction.Schema{
			Properties:           map[string]sdkaction.SchemaProperty{"terminal": {Type: sdkaction.SchemaString, MinLength: ptr.To(uint64(1)), Description: "The terminal that waits."}},
			Required:             []string{"terminal"},
			AdditionalProperties: ptr.To(false),
		},
	}
}

func nodeShellCancel(request resourcev2.ActionRequest) (resourcev2.Value, error) {
	terminal, uid := request.Input.Map["terminal"], request.Reference.Incarnation
	if len(request.Input.Map) != 1 || terminal.Kind != "string" || terminal.String == "" || uid == nil {
		return resourcev2.Value{}, resourcev2.NewError("INVALID_REQUEST", "The waiting terminal of one verified Node is required")
	}
	nodewait.Cancel(nodewait.Key{Connection: request.Route.Connection, Node: request.Reference.Address.ID, UID: *uid, Terminal: terminal.String})
	return resourcev2.ValueFromNative(map[string]any{})
}
