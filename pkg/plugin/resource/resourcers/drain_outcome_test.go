package resourcers

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	_ "unsafe" // For the SDK's cause of a stop, which only its server sets.

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/utils/tie"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

func drainUnknown(err error) bool {
	var unknown interface{ ActionOutcomeUnknown() bool }
	return errors.As(err, &unknown) && unknown.ActionOutcomeUnknown()
}

// A drain that stops after it cordoned the node is never told as a refusal: the node is cordoned, and the words say so.
func TestADrainThatStopsAfterTheCordonSaysThatTheNodeIsCordoned(t *testing.T) {
	forbidden := apierrors.NewForbidden(schema.GroupResource{Resource: "pods"}, "", errors.New("no"))
	for name, after := range map[string]func() (runtime.Object, error){
		"the list is forbidden": func() (runtime.Object, error) { return nil, forbidden },
		"a Pod without an owner came": func() (runtime.Object, error) {
			return &corev1.PodList{Items: []corev1.Pod{*testPodOnNode("alone", "team-a", "worker", func(p *corev1.Pod) { p.OwnerReferences = nil })}}, nil
		},
	} {
		t.Run(name, func(t *testing.T) {
			cs := newNodeClientSet(testNode("worker"))
			client := cs.KubeClient.(*fake.Clientset)
			lists := 0
			client.PrependReactor("list", "pods", func(k8stesting.Action) (bool, runtime.Object, error) {
				if lists++; lists == 1 {
					return true, &corev1.PodList{}, nil
				}
				object, err := after()
				return true, object, err
			})
			stream := make(chan nodeDrainEvent, 16)
			err := newTestNodeResourcer().StreamAction(t.Context(), cs, workloadActionRequest("drain", "worker", "", map[string]interface{}{}), stream)
			require.Error(t, err)
			assert.True(t, drainUnknown(err), "what the SDK ends the run with is not a refusal: %v", err)
			events := readBufferedDrain(stream)
			last := events[len(events)-1]
			require.NotNil(t, last.Activity)
			assert.Contains(t, last.Activity.Message, "cordoned")
			for _, event := range events {
				if event.Error != nil {
					assert.Equal(t, "PARTIAL_RESULT", event.Error.Code)
					assert.Contains(t, event.Error.Message, "cordoned")
					assert.Equal(t, sdkaction.EventError, event.Type)
				}
			}
		})
	}
}

// A cordon whose answer is lost may have been made.
func TestADrainWhoseCordonAnswerIsLostIsUnknown(t *testing.T) {
	for name, test := range map[string]struct {
		answer  error
		unknown bool
	}{
		"lost":      {apierrors.NewInternalError(errors.New("etcd")), true},
		"forbidden": {apierrors.NewForbidden(schema.GroupResource{Resource: "nodes"}, "worker", errors.New("no")), false},
		// The cluster guard refused the cordon before it was sent: nothing changed, and the person is told to reconnect.
		"refused before it was sent": {tie.RefuseRequest(httptest.NewRequest(http.MethodPatch, "https://cluster", nil),
			resource.NewError("CONFLICT", "This connection now points at another cluster. Reconnect.")), false},
	} {
		t.Run(name, func(t *testing.T) {
			cs := newNodeClientSet(testNode("worker"))
			cs.KubeClient.(*fake.Clientset).PrependReactor("patch", "nodes", func(k8stesting.Action) (bool, runtime.Object, error) {
				return true, nil, test.answer
			})
			stream := make(chan nodeDrainEvent, 16)
			err := newTestNodeResourcer().StreamAction(t.Context(), cs, workloadActionRequest("drain", "worker", "", map[string]interface{}{}), stream)
			require.Error(t, err)
			assert.Equal(t, test.unknown, drainUnknown(err), "%v", err)
			assert.Equal(t, !test.unknown, resource.IsWriteRefused(err), "the refusal of the cordon is the refusal of the first write: %v", err)
			if name == "lost" {
				// The run ends as unknown, with what the plugin knows of the node.
				events := readBufferedDrain(stream)
				last := events[len(events)-1]
				assert.Equal(t, sdkaction.EventUnknown, last.Type)
				require.NotNil(t, last.Error)
				assert.Contains(t, last.Error.Message, "may be cordoned")
			}
			if name == "refused before it was sent" {
				events := readBufferedDrain(stream)
				last := events[len(events)-1]
				require.NotNil(t, last.Error)
				assert.Equal(t, "This connection now points at another cluster. Reconnect.", last.Error.Message)
			}
		})
	}
}

// A debug container whose answer was lost, and that a read does not show, may have been added.
func TestADebugContainerWhoseAnswerIsLostIsUnknown(t *testing.T) {
	client := fake.NewSimpleClientset(debugPodFixture())
	client.PrependReactor("update", "pods", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewInternalError(errors.New("etcd"))
	})
	_, err := startDebug(t, client, "original-uid", startParams())
	require.Error(t, err)
	assert.True(t, drainUnknown(err), "%v", err)
}

//go:linkname errStopRequested github.com/omniviewdev/plugin-sdk/internal/actionoutcome.ErrStopRequested
var errStopRequested error

// A person who stops the drain after the cordon is told that it stopped, and that the node stays cordoned.
func TestADrainStoppedAfterTheCordonSaysSo(t *testing.T) {
	cs := newNodeClientSet(testNode("worker"))
	client := cs.KubeClient.(*fake.Clientset)
	ctx, stop := context.WithCancelCause(t.Context())
	defer stop(nil)
	lists := 0
	client.PrependReactor("list", "pods", func(k8stesting.Action) (bool, runtime.Object, error) {
		if lists++; lists == 1 {
			return true, &corev1.PodList{}, nil
		}
		stop(errStopRequested)
		return true, nil, context.Canceled
	})
	stream := make(chan nodeDrainEvent, 16)
	err := newTestNodeResourcer().StreamAction(ctx, cs, workloadActionRequest("drain", "worker", "", map[string]interface{}{}), stream)
	require.Error(t, err)
	events := readBufferedDrain(stream)
	last := events[len(events)-1]
	assert.Equal(t, sdkaction.EventCancelled, last.Type)
	require.NotNil(t, last.Activity)
	assert.Equal(t, "Stopped. Node worker stays cordoned.", last.Activity.Message)
}

// Only a write that was refused, or never sent, carries the proof.
func TestOnlyARefusedKubeWriteCarriesTheProof(t *testing.T) {
	refused := apierrors.NewTooManyRequests("slow down", 1)
	assert.True(t, resource.IsWriteRefused(classifyKubeWriteError(nil, refused, "unconfirmed")))
	assert.False(t, resource.IsWriteRefused(classifyKubeWriteError(nil, apierrors.NewInternalError(errors.New("etcd")), "unconfirmed")))
}

// A cluster that refuses a debug container has added none.
func TestARefusedDebugContainerCarriesTheProof(t *testing.T) {
	client := fake.NewSimpleClientset(debugPodFixture())
	client.PrependReactor("update", "pods", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewTooManyRequests("slow down", 1)
	})
	_, err := startDebug(t, client, "original-uid", startParams())
	require.Error(t, err)
	assert.True(t, resource.IsWriteRefused(err), "%v", err)
}

// A read that fails before the first write of a run proves that nothing was written.
func TestAFailedReadBeforeTheFirstWriteCarriesTheProof(t *testing.T) {
	limited := func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewTooManyRequests("slow down", 1)
	}
	t.Run("drain", func(t *testing.T) {
		cs := newNodeClientSet(testNode("worker"))
		cs.KubeClient.(*fake.Clientset).PrependReactor("list", "pods", limited)
		stream := make(chan nodeDrainEvent, 16)
		err := newTestNodeResourcer().StreamAction(t.Context(), cs, workloadActionRequest("drain", "worker", "", map[string]interface{}{}), stream)
		require.Error(t, err)
		assert.True(t, resource.IsWriteRefused(err), "%v", err)
	})
	t.Run("cronjob trigger", func(t *testing.T) {
		client := fake.NewClientset()
		client.PrependReactor("get", "cronjobs", limited)
		_, err := NewCronJobResourcer(zap.NewNop().Sugar()).ExecuteAction(t.Context(), &clients.ClientSet{KubeClient: client}, workloadActionRequest("trigger", "nightly", "default", nil))
		require.Error(t, err)
		assert.True(t, resource.IsWriteRefused(err), "%v", err)
	})
}
