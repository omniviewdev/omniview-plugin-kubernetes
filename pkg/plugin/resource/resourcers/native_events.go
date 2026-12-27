package resourcers

import (
	"context"
	"fmt"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

func (n *NodeResourcer) GetEvents(ctx context.Context, client *clients.ClientSet, request resource.GetRequest, limit uint32) ([]resource.ResourceEvent, error) {
	return NativeKindEvents(ctx, client, request, "Node", limit)
}

func (d *DeploymentResourcer) GetEvents(ctx context.Context, client *clients.ClientSet, request resource.GetRequest, limit uint32) ([]resource.ResourceEvent, error) {
	return NativeKindEvents(ctx, client, request, "Deployment", limit)
}

func (s *StatefulSetResourcer) GetEvents(ctx context.Context, client *clients.ClientSet, request resource.GetRequest, limit uint32) ([]resource.ResourceEvent, error) {
	return NativeKindEvents(ctx, client, request, "StatefulSet", limit)
}

func (d *DaemonSetResourcer) GetEvents(ctx context.Context, client *clients.ClientSet, request resource.GetRequest, limit uint32) ([]resource.ResourceEvent, error) {
	return NativeKindEvents(ctx, client, request, "DaemonSet", limit)
}

// NativeKindEvents returns recent core events whose involved object is the
// requested resource of the given Kubernetes kind.
func NativeKindEvents(ctx context.Context, client *clients.ClientSet, request resource.GetRequest, kind string, limit uint32) ([]resource.ResourceEvent, error) {
	namespace, err := nativeRequestNamespace(request.Reference.Address.Scope)
	if err != nil {
		return nil, err
	}
	return getK8sEvents(ctx, client, namespace, nativeEventSelector(request, kind), limit)
}

func nativeEventSelector(request resource.GetRequest, kind string) string {
	selector := fmt.Sprintf("involvedObject.name=%s,involvedObject.kind=%s", request.Reference.Address.ID, kind)
	if request.Reference.Incarnation != nil {
		selector += ",involvedObject.uid=" + *request.Reference.Incarnation
	}
	return selector
}
