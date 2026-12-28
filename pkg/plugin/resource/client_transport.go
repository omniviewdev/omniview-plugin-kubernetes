package resource

import (
	"context"
	"errors"

	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
)

// LoadBoundedResourceClients constructs resource-only clients without changing
// the unbounded clients used by logs, exec, and metrics.
//
// The clients are built for the kubeconfig context that the data of the connection
// names (connid.DataKeyContext). The ID of a connection is derived and is not the
// name of a context; it only labels the diagnostics of the build.
func LoadBoundedResourceClients(ctx context.Context, conn *types.Connection) (*kubeauth.KubeClientBundle, error) {
	path, kubeContext, err := kubeconfigOf(conn)
	if err != nil {
		return nil, err
	}
	return kubeauth.LoadResourceKubeClients(kubeauth.WithConnectionID(ctx, conn.ID), path, kubeContext)
}

// boundEndpointOf is the endpoint of the connection's cluster for a start that is bound to a credential: the server that its clients send
// their requests to, which the host is told, and the configuration that they are built from under kubeauth.WithBoundAuth are one reading
// of the kubeconfig, which it makes when it is first asked and never again. It is made for a start and not kept: the next start reads
// the kubeconfig as it is then.
func boundEndpointOf(conn *types.Connection) (*kubeauth.BoundEndpoint, error) {
	path, kubeContext, err := kubeconfigOf(conn)
	if err != nil {
		return nil, err
	}
	return kubeauth.NewBoundEndpoint(path, kubeContext), nil
}

// kubeconfigOf is the kubeconfig file and the context of it that the data of the connection names, which its clients are built for.
func kubeconfigOf(conn *types.Connection) (string, string, error) {
	if conn == nil {
		return "", "", errors.New("connection is required")
	}
	value, ok := conn.GetDataKey("kubeconfig")
	if !ok {
		return "", "", errors.New("kubeconfig is required")
	}
	path, ok := value.(string)
	if !ok || path == "" {
		return "", "", errors.New("kubeconfig must be a non-empty string")
	}
	kubeContext, err := kubeauth.ConnectionContext(conn.Data)
	if err != nil {
		return "", "", err
	}
	return path, kubeContext, nil
}
