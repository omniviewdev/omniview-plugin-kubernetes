package exec

import (
	"github.com/omniviewdev/plugin-sdk/pkg/types"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
)

// refusedMoved says that err is the connection's refusal, which keeps its words.
func refusedMoved(err error) bool { return clients.Refused(err) }

// askedAgain builds clients from the kubeconfig and hands them out only while the connection may still start something with them: the file is read again to
// build them, after the connection was asked.
func askedAgain(borrow clients.Borrower) ClientProvider {
	return func(ctx *types.PluginContext) (*kubeauth.KubeClientBundle, error) {
		bundle, err := defaultClientProvider(ctx)
		if err != nil || ctx.Connection == nil {
			return bundle, err
		}
		if err := borrow.RefuseMoved(ctx.Context, ctx.Connection.ID); err != nil {
			return nil, err
		}
		return bundle, nil
	}
}
