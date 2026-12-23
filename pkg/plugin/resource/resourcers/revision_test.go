package resourcers

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync/atomic"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	apimeta "k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
	k8stesting "k8s.io/client-go/testing"
)

// previewedParams are the parameters of the actions with a preview that take any.
var previewedParams = map[string]map[string]any{"scale": {"replicas": float64(5)}}

// serveConditionalWrites makes the fake refuse a patch whose resource version is not that of the stored object, as the API server does:
// the condition is part of the write, so nothing of a refused patch is stored.
func serveConditionalWrites(kube *fake.Clientset) {
	kube.PrependReactor("patch", "*", func(action k8stesting.Action) (bool, runtime.Object, error) {
		patch := action.(k8stesting.PatchActionImpl)
		stored, err := kube.Tracker().Get(patch.GetResource(), patch.GetNamespace(), patch.GetName())
		if err != nil {
			return true, nil, err
		}
		current, err := apimeta.Accessor(stored)
		if err != nil {
			return true, nil, err
		}
		var pin struct {
			Metadata struct {
				ResourceVersion string `json:"resourceVersion"`
			} `json:"metadata"`
		}
		if err = json.Unmarshal(patch.GetPatch(), &pin); err != nil {
			return true, nil, err
		}
		if pin.Metadata.ResourceVersion != "" && pin.Metadata.ResourceVersion != current.GetResourceVersion() {
			return true, nil, apierrors.NewConflict(patch.GetResource().GroupResource(), patch.GetName(),
				errors.New("the object has been modified; please apply your changes to the latest version and try again"))
		}
		return false, nil, nil
	})
}

// eachPreviewedAction runs a test for every action that declares a preview, on an object of its kind.
func eachPreviewedAction(t *testing.T, run func(t *testing.T, target previewTarget, request resource.ActionRequest)) {
	t.Helper()
	for _, target := range previewTargets() {
		for _, action := range target.declared {
			t.Run(target.name+"/"+action, func(t *testing.T) {
				run(t, target, workloadActionRequest(action, target.id, target.namespace, previewedParams[action]))
			})
		}
	}
}

// Every action that declares a dry run is one patch, and answers with the version of the object it read. None is excepted.
func TestEveryPreviewStatesTheVersionItRead(t *testing.T) {
	eachPreviewedAction(t, func(t *testing.T, target previewTarget, request resource.ActionRequest) {
		kube := fake.NewSimpleClientset(target.object())
		serveDryRun(kube)

		preview, err := target.resourcer(zap.NewNop().Sugar()).PreviewAction(t.Context(), &clients.ClientSet{KubeClient: kube}, request)

		require.NoError(t, err)
		require.Equal(t, previewObjectVersion, preview.Revision)
	})
}

func TestAPinnedWriteOfAnObjectThatMovedIsAConflictThatWritesNothing(t *testing.T) {
	eachPreviewedAction(t, func(t *testing.T, target previewTarget, request resource.ActionRequest) {
		object := target.object()
		object.(metav1.Object).SetResourceVersion("101")
		kube := fake.NewSimpleClientset(object)
		serveConditionalWrites(kube)
		before, err := kube.Tracker().Get(target.gvr, target.namespace, target.id)
		require.NoError(t, err)
		request.ExpectedRevision = new(previewObjectVersion)

		_, err = target.resourcer(zap.NewNop().Sugar()).ExecuteAction(t.Context(), &clients.ClientSet{KubeClient: kube}, request)

		var refused *resource.ResourceOperationError
		require.ErrorAs(t, err, &refused)
		assert.Equal(t, "CONFLICT", refused.Code)
		// True of an object that moved and of a webhook's own conflict alike.
		assert.Equal(t, "The cluster refused the change as a conflict. Nothing was written.", refused.Message)
		assert.True(t, apierrors.IsConflict(err), "the cause stays for logs and spans")
		assert.NotContains(t, refused.Message, previewObjectVersion)
		assert.NotContains(t, refused.Message, "101")
		after, err := kube.Tracker().Get(target.gvr, target.namespace, target.id)
		require.NoError(t, err)
		require.Equal(t, before, after)
	})
}

func TestAPreviewPinnedToAnotherVersionThanItReadsIsAConflict(t *testing.T) {
	eachPreviewedAction(t, func(t *testing.T, target previewTarget, request resource.ActionRequest) {
		kube := fake.NewSimpleClientset(target.object())
		serveDryRun(kube)
		request.ExpectedRevision = new("99")

		_, err := target.resourcer(zap.NewNop().Sugar()).PreviewAction(t.Context(), &clients.ClientSet{KubeClient: kube}, request)

		require.Equal(t, "CONFLICT", resource.ErrorCode(err), "%v", err)
		require.Empty(t, recordedPatches(kube))
	})
}

// The cluster stores a write and its answer is lost on the way back: nobody can say that it failed.
func TestAWriteWhoseAnswerIsLostHasAnUnknownOutcome(t *testing.T) {
	for _, status := range []int{http.StatusServiceUnavailable, http.StatusGatewayTimeout} {
		t.Run(strconv.Itoa(status), func(t *testing.T) {
			eachPreviewedAction(t, func(t *testing.T, target previewTarget, request resource.ActionRequest) {
				var stored atomic.Int32
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if r.Method == http.MethodPatch {
						stored.Add(1)
					}
					w.WriteHeader(status)
				}))
				t.Cleanup(server.Close)
				kube, err := kubernetes.NewForConfig(&rest.Config{Host: server.URL})
				require.NoError(t, err)
				request.ExpectedRevision = new(previewObjectVersion)

				_, err = target.resourcer(zap.NewNop().Sugar()).ExecuteAction(t.Context(), &clients.ClientSet{KubeClient: kube}, request)

				require.Equal(t, int32(1), stored.Load(), "the write is sent once")
				require.Equal(t, "PARTIAL_RESULT", resource.ErrorCode(err), "%v", err)
				var unknown interface{ ActionOutcomeUnknown() bool }
				require.ErrorAs(t, err, &unknown)
				require.True(t, unknown.ActionOutcomeUnknown())
			})
		})
	}
}

// The condition travels with the write itself; a run that brings no revision sends what it always sent.
func TestAWriteCarriesTheVersionItIsPinnedToAndNoOtherDoes(t *testing.T) {
	eachPreviewedAction(t, func(t *testing.T, target previewTarget, request resource.ActionRequest) {
		sent := func(revision *string) string {
			kube := fake.NewSimpleClientset(target.object())
			serveConditionalWrites(kube)
			request.ExpectedRevision = revision
			_, err := target.resourcer(zap.NewNop().Sugar()).ExecuteAction(t.Context(), &clients.ClientSet{KubeClient: kube}, request)
			require.NoError(t, err)
			patches := recordedPatches(kube)
			require.Len(t, patches, 1)
			var pin struct {
				Metadata struct {
					ResourceVersion string `json:"resourceVersion"`
				} `json:"metadata"`
			}
			require.NoError(t, json.Unmarshal(patches[0].GetPatch(), &pin))
			return pin.Metadata.ResourceVersion
		}

		require.Equal(t, previewObjectVersion, sent(new(previewObjectVersion)))
		require.Empty(t, sent(nil))
	})
}
