package signals

import (
	"context"
	"slices"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/signals"

	pluginlogs "github.com/omniview/kubernetes/pkg/plugin/logs"
)

// signalLogs is the id of the logs signal of Pods and of the workloads that control them.
const signalLogs = "logs"

var _ sdk.Streamer = (*provider)(nil)

// logsDescriptor is the logs of a resource, live and by rows.
func (p *provider) logsDescriptor(connection string) sdk.Descriptor {
	types := pluginlogs.Resources()
	targets := make([]sdk.Target, len(types))
	for i, t := range types {
		targets[i] = sdk.Target{Provider: resourceProvider, Type: t}
	}
	// Every type has the same dimensions and options.
	dimensions, options := p.logs.Controls(resourcePods)
	return sdk.Descriptor{
		ID: signalLogs, Kind: sdk.KindLogs, Display: "Logs", Applies: sdk.Applies{Targets: targets},
		Source: sdk.Source{PluginID: pluginID, ConnectionID: connection, Native: true},
		Stream: true, Dimensions: dimensions, Options: options,
	}
}

// logRows reads the lines of the subjects that have logs.
func (p *provider) logRows(ctx context.Context, request sdk.QueryRequest) (sdk.QueryResponse, error) {
	types := pluginlogs.Resources()
	request.Subjects = slices.DeleteFunc(slices.Clone(request.Subjects), func(s sdk.QuerySubject) bool {
		return s.Subject.Reference == nil || !slices.Contains(types, s.Subject.Reference.Address.Type)
	})
	if len(request.Subjects) == 0 {
		return unsupported(sdk.KindLogs, "the resource has no logs"), nil
	}
	response, err := p.logs.Query(ctx, request)
	if sdk.ProviderErrorKindOf(err) == sdk.FailDenied {
		return sdk.QueryResponse{Frames: []sdk.Frame{
			sdk.NoData(sdk.KindLogs, sdk.StatusDenied, "access to the logs was denied"),
		}}, nil
	}
	return response, err
}

// Open opens a live session: of the logs of a resource, or of events.
func (p *provider) Open(ctx context.Context, request sdk.OpenRequest, sink sdk.Sink) (sdk.Session, error) {
	switch {
	case slices.Equal(request.Signals, []string{signalLogs}):
		return p.logs.Open(ctx, request, sink)
	case slices.Equal(request.Signals, []string{signalEvents}), slices.Equal(request.Signals, []string{signalWarnings}):
		return p.openEvents(ctx, request, sink)
	}
	return nil, sdk.Unsupported(nil)
}
