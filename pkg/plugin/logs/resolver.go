package logs

import (
	"context"
	"errors"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/omniviewdev/plugin-sdk/pkg/utils/timeutil"
	logsv2 "github.com/omniviewdev/plugin-sdk/pkg/v2/logs"
	"k8s.io/client-go/kubernetes"
)

// lender lends the client of a connection for as long as its callback runs.
type lender func(ctx context.Context, route resourcev2.AccessRoute, use func(context.Context, kubernetes.Interface) error) error

// lend adapts the borrower that the resource provider gives the plugin.
func lend(borrow ClientBorrower) lender {
	return func(ctx context.Context, route resourcev2.AccessRoute, use func(context.Context, kubernetes.Interface) error) error {
		return borrow(ctx, route, func(ctx context.Context, client *kubernetes.Clientset) error { return use(ctx, client) })
	}
}

// sourceResolvers makes the SourceResolver of each resource the plugin serves logs for.
type sourceResolvers struct {
	lend  lender
	clock timeutil.Clock
}

// resolver is the SourceResolver of the logs of resource.
func (r sourceResolvers) resolver(resource string) logsv2.SourceResolver {
	return func(ctx *types.PluginContext, req logsv2.ResolveRequest) (*logsv2.ResolveResult, error) {
		return nil, errors.New("not implemented")
	}
}
