// Package signals is the plugin's signals provider: the CPU usage and memory working set of Pods, Nodes and workloads
// as of now, from the metrics API, and the recipes of the Pod metrics that a Prometheus answers.
package signals

import (
	"context"
	"errors"
	"slices"
	"sync"
	"time"

	"k8s.io/client-go/metadata"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/sdk"
	sdksignals "github.com/omniviewdev/plugin-sdk/pkg/signals"
	signalsplugin "github.com/omniviewdev/plugin-sdk/pkg/signals/plugin"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	sdkmetric "github.com/omniviewdev/plugin-sdk/pkg/v1/metric"

	pluginlogs "github.com/omniview/kubernetes/pkg/plugin/logs"
	"github.com/omniview/kubernetes/pkg/plugin/resource"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
)

const (
	pluginID         = "kubernetes"
	resourceProvider = "kubernetes"

	resourcePods         = "k8s:/pods"
	resourceNodes        = "k8s:/nodes"
	resourceNamespaces   = "k8s:/namespaces"
	resourceDeployments  = "k8s:apps/deployments"
	resourceStatefulSets = "k8s:apps/statefulsets"
	resourceDaemonSets   = "k8s:apps/daemonsets"
	resourceReplicaSets  = "k8s:apps/replicasets"
	resourceJobs         = "k8s:batch/jobs"
)

// reader reads the metrics API: it is the finite registration's reader.
type reader interface {
	Query(*types.PluginContext, sdkmetric.ResourceMetricsQuery) (*sdkmetric.ResourceMetricsResponse, error)
}

// cluster lends the client of a connection. The context that it gives ends when the connection is retired.
type cluster func(context.Context, resourcev2.AccessRoute, func(context.Context, metadata.Interface) error) error

type provider struct {
	reader      reader
	cluster     cluster
	connections resourcev2.ConnectionContextProvider
	logs        *pluginlogs.Signals
	// kube lends the client that events are read with.
	kube pluginlogs.ClientBorrower
	// sets lends the clients of a connection, whose sources what looks like a data source is read from.
	sets clients.Borrower
	// groups are the API groups that the cluster of a connection serves, as far as was read.
	groups resource.ServedGroups
	now    func() time.Time
	mu     sync.Mutex
	// turns counts the reads of each connection, which mu guards.
	turns map[string]uint64
}

var (
	_ sdksignals.Provider                  = (*provider)(nil)
	_ resourcev2.ConnectionContextConsumer = (*provider)(nil)
)

// Register registers the plugin's signals, which read the metrics API through metrics and list the pods of a workload
// with the client that borrow lends. Logs are read with the client that streaming lends.
func Register(plugin *sdk.Plugin, metrics reader, borrow clients.Borrower, streaming pluginlogs.ClientBorrower, groups resource.ServedGroups) error {
	logs, err := pluginlogs.NewSignals(streaming)
	if err != nil {
		return err
	}
	return signalsplugin.RegisterPlugin(plugin, &provider{
		reader: metrics,
		logs:   logs,
		kube:   streaming,
		sets:   borrow,
		groups: groups,
		now:    time.Now,
		cluster: func(ctx context.Context, route resourcev2.AccessRoute, use func(context.Context, metadata.Interface) error) error {
			return borrow(ctx, route, func(ctx context.Context, set *clients.ClientSet) error {
				if set.MetadataClient == nil {
					return errors.New("the metadata client is not initialized")
				}
				return use(ctx, set.MetadataClient)
			})
		},
	})
}

// BindConnectionContextProvider takes the registry of the connections, which the metrics API is read through.
func (p *provider) BindConnectionContextProvider(connections resourcev2.ConnectionContextProvider) {
	p.connections = connections
}

// Describe returns the native signals, the recipes, the logs and the events. It reads nothing.
func (p *provider) Describe(_ context.Context, request sdksignals.DescribeRequest) (sdksignals.Catalog, error) {
	descriptors := append(natives(request.Connection), recipes(request.Connection)...)
	descriptors = append(descriptors, p.logsDescriptor(request.Connection), eventsDescriptor(request.Connection),
		warningsDescriptor(request.Connection))
	return sdksignals.Catalog{Descriptors: descriptors, Epoch: "1"}, nil
}

// Query answers a current read of the native signals and a read of the rows of logs or events. What another read asks
// is unsupported.
func (p *provider) Query(ctx context.Context, request sdksignals.QueryRequest) (sdksignals.QueryResponse, error) {
	if err := request.Validate(); err != nil {
		return sdksignals.QueryResponse{}, sdksignals.Invalid(err)
	}
	switch {
	case request.Window.Range != nil:
		return unsupported(sdksignals.KindSeries, "the metrics API holds no history"), nil
	case request.Window.Rows != nil && slices.Equal(request.Signals, []string{signalLogs}):
		return p.logRows(ctx, request)
	case request.Window.Rows != nil && slices.Equal(request.Signals, []string{signalEvents}):
		return p.eventRows(ctx, request)
	case request.Window.Rows != nil && slices.Equal(request.Signals, []string{signalWarnings}):
		return unsupported(sdksignals.KindEvents, "warnings are read live"), nil
	case request.Window.Rows != nil:
		return unsupported(sdksignals.KindLogs, "the metrics API holds no rows"), nil
	}
	if p.connections == nil {
		return sdksignals.QueryResponse{}, sdksignals.Unavailable(errors.New("the connections are not bound"))
	}
	ctx, cancel := context.WithTimeout(ctx, request.Deadline)
	defer cancel()
	readings, err := p.read(ctx, request)
	if err != nil {
		return sdksignals.QueryResponse{}, err
	}
	return frames(request, readings)
}

func unsupported(kind sdksignals.Kind, message string) sdksignals.QueryResponse {
	return sdksignals.QueryResponse{Frames: []sdksignals.Frame{sdksignals.NoData(kind, sdksignals.StatusUnsupported, message)}}
}
