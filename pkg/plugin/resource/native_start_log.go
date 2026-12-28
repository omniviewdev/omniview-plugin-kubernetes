package resource

import (
	"context"
	"time"

	"k8s.io/client-go/rest"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
)

// startNativeConnectionObserved runs startNativeConnection and records why it
// failed. The SDK reports a failed start with its error code alone, so without
// this line the cause of a connection that could not start cannot be recovered.
func (p *kubernetesProvider) startNativeConnectionObserved(ctx context.Context, connection types.Connection, client *clients.ClientSet) error {
	started := time.Now()
	var err error
	if p.loginPendingAt(ctx, &connection, client) {
		err = &resourcev2.ResourceOperationError{Code: "CONFLICT", Message: loginPending + "Sign in, then connect again."}
	} else {
		err = p.startNativeConnection(ctx, connection, client)
	}
	if err != nil {
		logNativeStartFailure(ctx, connection.ID, time.Since(started), err)
	}
	return startFault(err)
}

// loginPendingAt says that the login command of a connection that is starting has not ended in the time the start has. A start that waited it out would say that
// connecting took too long.
func (p *kubernetesProvider) loginPendingAt(ctx context.Context, connection *types.Connection, client *clients.ClientSet) bool {
	if !kubeauth.RunsLoginCommand(client.RESTConfig) || client.DiscoveryClient == nil {
		return false
	}
	_, sent := p.connections.ask(ctx, connection, client.RESTConfig, func(ctx context.Context) rest.Result {
		return client.DiscoveryClient.RESTClient().Get().AbsPath("/version").Do(ctx)
	})
	return !sent && !looksForCluster(connection)
}

// logNativeStartFailure logs the closed class and the Go type of a failed start,
// never the error text, which can carry endpoints and server messages. A start
// that was canceled, or retired by a newer start, is expected; a deadline is not.
func logNativeStartFailure(ctx context.Context, connectionID string, elapsed time.Duration, err error) {
	class := diag.ClassifyError(err, false)
	fields := append([]any{"duration_ms", elapsed.Milliseconds()}, class.LogFields()...)
	if class.Class == "canceled" || resourcev2.ErrorCode(err) == "RESET_REQUIRED" {
		connectionLogger().Debugw(ctx, "native connection start interrupted", append(fields, "connection", connectionID)...)
		return
	}
	// The connection id stays on the local Debug line; the Warn line is shipped.
	connectionLogger().Debugw(ctx, "native connection start failed", "connection", connectionID)
	connectionLogger().Warnw(ctx, "native connection start failed", fields...)
}
