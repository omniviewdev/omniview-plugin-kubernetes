package resourcers

import (
	"context"
	"errors"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/nodewait"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// The yes of a Node shell. The terminal that waits for it (`nodewait`) is open by then, from the press on the page, and creates its
// privileged Pod only when this runs, which the host lets happen only after its question to the person.
const nodeShellStartAction = "node-shell-start"

// nodeShellAnswer is the time that the answer of a yes that ran out has to reach the host.
const nodeShellAnswer = 2 * time.Second

// nodeShellTold is the refusal of a start whose reason the terminal has said: the page adds nothing to it (`ui/src/kinds/nodes/shell.tsx`).
const nodeShellTold = "No Node shell was started. The terminal says why."

func nodeShellStartDescriptor() sdkaction.Descriptor {
	text := func(description string) sdkaction.SchemaProperty {
		return sdkaction.SchemaProperty{Type: sdkaction.SchemaString, MinLength: new(uint64(1)), Description: description}
	}
	return sdkaction.Descriptor{
		ID: nodeShellStartAction, Label: "Node shell", Description: "Opens a root shell on the node, from a privileged Pod.",
		Icon: "square-terminal", Group: "maintenance", Order: 20, Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectWrite, Hidden: true,
		// A write with a question is a yes or a no: the Pod is deleted with the shell, so nobody types the node's name.
		Confirmation: &sdkaction.Confirmation{
			Title:   "Open a shell on node {name}?",
			Message: "Runs as root on the node.",
			Label:   "Open shell",
		},
		Presentation:    &sdkaction.Presentation{Agent: new(false)},
		DeadlineSeconds: 30,
		ParamsSchema: &sdkaction.Schema{
			Properties: map[string]sdkaction.SchemaProperty{
				"terminal":  text("The terminal that waits for this answer."),
				"image":     text("The image of the privileged Pod."),
				"namespace": text("The namespace the Pod is created in."),
			},
			Required:             []string{"terminal", "image", "namespace"},
			AdditionalProperties: new(false),
		},
	}
}

func startNodeShell(ctx context.Context, input resource.ActionRequest) (resource.Value, error) {
	params, err := nativeActionParams(input.Input)
	terminal, _ := params["terminal"].(string)
	image, _ := params["image"].(string)
	namespace, _ := params["namespace"].(string)
	uid := input.Reference.Incarnation
	if err != nil || len(params) != 3 || terminal == "" || image == "" || namespace == "" || uid == nil ||
		input.TypeTarget != nil || input.Reference.Address.Type != "k8s:/nodes" || len(input.Reference.Address.Scope) != 0 {
		return resource.Value{}, resource.NewError("INVALID_REQUEST", "A Node shell starts for one verified Node, with its terminal, image and namespace")
	}
	key := nodewait.Key{Connection: input.Route.Connection, Node: input.Reference.Address.ID, UID: *uid, Terminal: terminal}
	// The host does not wait past the deadline of the action, and a run that is cut off there cannot say that nothing was started. So
	// the yes ends a moment before.
	if ends, ok := ctx.Deadline(); ok {
		early, cancel := context.WithDeadline(ctx, ends.Add(-nodeShellAnswer))
		defer cancel()
		ctx = early
	}
	// It answers when the terminal says what came of the yes: one that closed, or that could not make the Pod, started nothing.
	switch started, err := nodewait.Confirm(ctx, key, nodewait.Start{Image: image, Namespace: namespace}); {
	case errors.Is(err, nodewait.ErrTold):
		return resource.Value{}, resource.NewError("CONFLICT", nodeShellTold)
	case errors.Is(err, nodewait.ErrUnsure):
		return resource.Value{}, unknownNativeWriteOutcome(err, "The Pod of the Node shell may have been made. The terminal names it.")
	case err != nil:
		return resource.Value{}, err
	case !started:
		return resource.Value{}, resource.NewError("CONFLICT", "No Node shell was started.")
	}
	return resource.ValueFromNative(map[string]any{})
}
