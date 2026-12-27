package resourcers

import (
	"context"
	"fmt"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"go.uber.org/zap"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// PodResourcer wraps KubernetesResourcerBase for Pods with events.
type PodResourcer struct {
	*KubernetesResourcerBase[MetaAccessor]
	log *zap.SugaredLogger
}

// NewPodResourcer creates a PodResourcer for k8s:/pods.
func NewPodResourcer(logger *zap.SugaredLogger, opts ...Option) *PodResourcer {
	base := NewKubernetesResourcerBase[MetaAccessor](
		logger,
		corev1.SchemeGroupVersion.WithResource("pods"),
		opts...,
	)
	return &PodResourcer{
		KubernetesResourcerBase: base,
		log:                     logger.Named("PodResourcer"),
	}
}

// GetEvents returns Kubernetes events for a Pod, filtered by UID to avoid
// matching events from previous pod instances with the same name.
func (p *PodResourcer) GetEvents(ctx context.Context, client *clients.ClientSet, request resource.GetRequest, limit uint32) ([]resource.ResourceEvent, error) {
	namespace, err := nativeRequestNamespace(request.Reference.Address.Scope)
	if err != nil {
		return nil, err
	}
	id := request.Reference.Address.ID
	if client == nil || client.KubeClient == nil {
		return nil, fmt.Errorf("client is required for event retrieval")
	}

	pod, err := client.KubeClient.CoreV1().Pods(namespace).Get(ctx, id, metav1.GetOptions{})
	if err != nil {
		return nil, fmt.Errorf("failed to get pod %s for UID lookup: %w", id, err)
	}

	fieldSelector := fmt.Sprintf("involvedObject.name=%s,involvedObject.kind=Pod,involvedObject.uid=%s", id, pod.UID)
	return getK8sEvents(ctx, client, namespace, fieldSelector, limit)
}

// getK8sEvents is a shared helper for fetching Kubernetes events.
func getK8sEvents(ctx context.Context, client *clients.ClientSet, namespace, fieldSelector string, limit uint32) ([]resource.ResourceEvent, error) {
	if client == nil || client.KubeClient == nil {
		return nil, fmt.Errorf("client is required for event retrieval")
	}
	opts := metav1.ListOptions{
		FieldSelector: fieldSelector,
	}
	if limit > 0 {
		opts.Limit = int64(limit)
	}

	events, err := client.KubeClient.CoreV1().Events(namespace).List(ctx, opts)
	if err != nil {
		return nil, fmt.Errorf("failed to list events: %w", err)
	}

	result := make([]resource.ResourceEvent, 0, len(events.Items))
	for _, e := range events.Items {
		severity := resource.SeverityNormal
		if e.Type == "Warning" {
			severity = resource.SeverityWarning
		}

		re := resource.ResourceEvent{
			Type:    severity,
			Reason:  e.Reason,
			Message: e.Message,
			Source:  e.Source.Component,
			Count:   e.Count,
		}
		if !e.FirstTimestamp.IsZero() {
			re.FirstSeen = e.FirstTimestamp.Time
		} else if !e.EventTime.IsZero() {
			re.FirstSeen = e.EventTime.Time
		}
		if !e.LastTimestamp.IsZero() {
			re.LastSeen = e.LastTimestamp.Time
		} else {
			re.LastSeen = re.FirstSeen
		}
		result = append(result, re)
	}

	return result, nil
}
