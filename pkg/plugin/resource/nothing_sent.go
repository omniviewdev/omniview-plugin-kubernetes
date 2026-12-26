package resource

import (
	"context"
	"slices"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/writeoutcome"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// The SDK takes every failure of an action for a write of an unknown outcome, unless the plugin proves that nothing was
// written. One rule gives that proof for all actions and changes of the plugin: the run handed out no write. What the
// cluster refused is marked where the write is made (package writeoutcome).

// provenRun runs what may write, and marks its failure where nothing was sent.
func provenRun[R any](ctx context.Context, reads bool, run func(context.Context) (R, error)) (R, error) {
	ctx, sent := writeoutcome.Watch(ctx)
	result, err := run(ctx)
	return result, sent.Prove(err, reads)
}

// readsOnly reports whether actions declares id as an action that writes nothing.
func readsOnly(actions []sdkaction.Descriptor, id string) bool {
	return slices.ContainsFunc(actions, func(action sdkaction.Descriptor) bool {
		return action.ID == id && action.Effect == sdkaction.EffectRead
	})
}

type (
	clientAction = func(context.Context, *clients.ClientSet, resourcev2.ActionRequest) (resourcev2.Value, error)
	clientMutate = func(context.Context, *clients.ClientSet, resourcev2.MutationRequest) (resourcev2.Record, error)
)

func provenAction(actions []sdkaction.Descriptor, next clientAction) clientAction {
	if next == nil {
		return nil
	}
	return func(ctx context.Context, client *clients.ClientSet, request resourcev2.ActionRequest) (resourcev2.Value, error) {
		return provenRun(ctx, readsOnly(actions, request.Action), func(ctx context.Context) (resourcev2.Value, error) {
			return next(ctx, client, request)
		})
	}
}

func provenMutate(next clientMutate) clientMutate {
	if next == nil {
		return nil
	}
	return func(ctx context.Context, client *clients.ClientSet, request resourcev2.MutationRequest) (resourcev2.Record, error) {
		return provenRun(ctx, false, func(ctx context.Context) (resourcev2.Record, error) { return next(ctx, client, request) })
	}
}

// proven gives all that a registration can write with the proof.
func proven(registration resourcev2.Registration[clients.ClientSet]) resourcev2.Registration[clients.ClientSet] {
	registration.Action = provenAction(registration.Actions, registration.Action)
	registration.Mutate, registration.MutateDryRun, registration.MutatePatch = provenMutate(registration.Mutate), provenMutate(registration.MutateDryRun), provenMutate(registration.MutatePatch)
	if next := registration.StreamAction; next != nil {
		actions := registration.Actions
		registration.StreamAction = func(ctx context.Context, client *clients.ClientSet, request resourcev2.ActionRequest, stream chan<- sdkaction.Event[resourcev2.Value, resourcev2.ResourceOperationError, resourcev2.ActivityPresentation]) error {
			_, err := provenRun(ctx, readsOnly(actions, request.Action), func(ctx context.Context) (struct{}, error) {
				return struct{}{}, next(ctx, client, request, stream)
			})
			return err
		}
	}
	return registration
}

func provenPluginActions(registration *resourcev2.PluginActionRegistration) *resourcev2.PluginActionRegistration {
	next := registration.Action
	registration.Action = func(ctx context.Context, request resourcev2.ActionRequest) (resourcev2.Value, error) {
		return provenRun(ctx, readsOnly(registration.Actions, request.Action), func(ctx context.Context) (resourcev2.Value, error) {
			return next(ctx, request)
		})
	}
	return registration
}
