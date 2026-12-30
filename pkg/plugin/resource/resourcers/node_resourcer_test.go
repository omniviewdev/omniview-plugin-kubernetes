package resourcers

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"reflect"
	"testing"
	"testing/synctest"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"go.uber.org/zap/zaptest/observer"
	corev1 "k8s.io/api/core/v1"
	policyv1 "k8s.io/api/policy/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	k8stypes "k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
	k8stesting "k8s.io/client-go/testing"
)

// newNodeResourcer creates a NodeResourcer for testing.
func newTestNodeResourcer() *NodeResourcer {
	return NewNodeResourcer(zap.NewNop().Sugar())
}

// newNodeClientSet creates a ClientSet with a fake typed clientset seeded with the given objects.
func newNodeClientSet(objects ...runtime.Object) *clients.ClientSet {
	fakeClient := fake.NewSimpleClientset(objects...)
	return &clients.ClientSet{
		KubeClient: fakeClient,
	}
}

// testNode creates a Node object for testing.
func testNode(name string, opts ...func(*corev1.Node)) *corev1.Node {
	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{Name: name},
		Spec:       corev1.NodeSpec{},
		Status: corev1.NodeStatus{
			Conditions: []corev1.NodeCondition{
				{
					Type:   corev1.NodeReady,
					Status: corev1.ConditionTrue,
					Reason: "KubeletReady",
				},
			},
		},
	}
	for _, o := range opts {
		o(node)
	}
	return node
}

func withUnschedulable(n *corev1.Node) {
	n.Spec.Unschedulable = true
}

func withTaints(taints ...corev1.Taint) func(*corev1.Node) {
	return func(n *corev1.Node) {
		n.Spec.Taints = taints
	}
}

// testPodOnNode creates a Pod on a given node for drain tests.
func testPodOnNode(name, namespace, nodeName string, opts ...func(*corev1.Pod)) *corev1.Pod {
	pod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:      name,
			Namespace: namespace,
			UID:       k8stypes.UID(namespace + "-" + name),
		},
		Spec: corev1.PodSpec{
			NodeName: nodeName,
		},
		Status: corev1.PodStatus{
			Phase: corev1.PodRunning,
		},
	}
	ownedBy("ReplicaSet", "app")(pod)
	for _, o := range opts {
		o(pod)
	}
	return pod
}

func withDaemonSetOwner(pod *corev1.Pod) {
	pod.OwnerReferences = []metav1.OwnerReference{
		{Kind: "DaemonSet", Name: "some-ds", APIVersion: "apps/v1"},
	}
}

func withMirrorAnnotation(pod *corev1.Pod) {
	if pod.Annotations == nil {
		pod.Annotations = make(map[string]string)
	}
	pod.Annotations[corev1.MirrorPodAnnotationKey] = "some-hash"
}

// ===================== GetActions =====================

func TestNodeResourcer_GetActions(t *testing.T) {
	r := newTestNodeResourcer()
	actions, err := r.GetActions(context.Background(), nil)
	require.NoError(t, err)
	want := map[string]struct {
		group   string
		order   int32
		effect  sdkaction.Effect
		warning string
	}{
		"cordon":           {"scheduling", 10, sdkaction.EffectWrite, ""},
		"uncordon":         {"scheduling", 20, sdkaction.EffectWrite, ""},
		"drain":            {"maintenance", 10, sdkaction.EffectDestructive, "Force ignores disruption budgets"},
		"add-taint":        {"scheduling", 30, sdkaction.EffectDestructive, "evict pods"},
		"remove-taint":     {"scheduling", 40, sdkaction.EffectDestructive, "all taints with the selected key"},
		"get-conditions":   {"inspection", 10, sdkaction.EffectRead, ""},
		"node-shell-start": {"maintenance", 20, sdkaction.EffectWrite, "root on the node"},
		"drain-state":      {"maintenance", 20, sdkaction.EffectRead, ""},
	}
	require.Len(t, actions, len(want))
	require.NoError(t, sdkaction.ValidateCatalog(actions))
	for _, a := range actions {
		m, ok := want[a.ID]
		require.True(t, ok, a.ID)
		assert.Equal(t, m.effect, a.Effect, a.ID)
		assert.Equal(t, m.group, a.Group, a.ID)
		assert.Equal(t, m.order, a.Order, a.ID)
		assert.Equal(t, sdkaction.ScopeInstance, a.Scope)
		assert.NotEmpty(t, a.Label)
		assert.NotEmpty(t, a.Description)
		assert.Equal(t, a.ID == "drain", a.Streaming)
		if a.ID == "drain" {
			assert.Equal(t, sdkaction.CancellationStop, a.Cancellation)
		}
		if a.ID == "cordon" || a.ID == "uncordon" {
			require.NotNil(t, a.Presentation, a.ID)
			assert.True(t, a.Presentation.Primary, a.ID)
		}
		if m.warning != "" {
			require.NotNil(t, a.Confirmation, a.ID)
			assert.Contains(t, a.Confirmation.Title, "{name}", a.ID)
			assert.Contains(t, a.Confirmation.Message, m.warning, a.ID)
		}
	}
}

// ===================== Cordon =====================

func TestNodeResourcer_Cordon(t *testing.T) {
	node := testNode("worker-1")
	cs := newNodeClientSet(node)
	r := newTestNodeResourcer()

	result, err := r.ExecuteAction(context.Background(), cs, workloadActionRequest("cordon", "worker-1", "", nil))

	require.NoError(t, err)
	require.Equal(t, "map", result.Kind)
	assert.True(t, result.Map["success"].Bool)
	assert.Contains(t, result.Map["message"].String, "cordoned")

	// Verify the node is now unschedulable.
	updated, err := cs.KubeClient.CoreV1().Nodes().Get(context.Background(), "worker-1", metav1.GetOptions{})
	require.NoError(t, err)
	assert.True(t, updated.Spec.Unschedulable)
}

func TestNodeResourcer_Cordon_AlreadyCordoned(t *testing.T) {
	node := testNode("worker-1", withUnschedulable)
	cs := newNodeClientSet(node)
	r := newTestNodeResourcer()

	result, err := r.ExecuteAction(context.Background(), cs, workloadActionRequest("cordon", "worker-1", "", nil))

	require.NoError(t, err)
	require.Equal(t, "map", result.Kind)
	assert.True(t, result.Map["success"].Bool)

	// Still unschedulable.
	updated, err := cs.KubeClient.CoreV1().Nodes().Get(context.Background(), "worker-1", metav1.GetOptions{})
	require.NoError(t, err)
	assert.True(t, updated.Spec.Unschedulable)
}

func TestNodeResourcer_Cordon_NotFound(t *testing.T) {
	cs := newNodeClientSet() // no nodes
	r := newTestNodeResourcer()

	result, err := r.ExecuteAction(context.Background(), cs, workloadActionRequest("cordon", "nonexistent", "", nil))

	require.Error(t, err)
	assert.Equal(t, resource.Value{}, result)
	assert.Contains(t, err.Error(), "failed to patch node")
}

// ===================== Uncordon =====================

func TestNodeResourcer_Uncordon(t *testing.T) {
	node := testNode("worker-1", withUnschedulable)
	cs := newNodeClientSet(node)
	r := newTestNodeResourcer()

	result, err := r.ExecuteAction(context.Background(), cs, workloadActionRequest("uncordon", "worker-1", "", nil))

	require.NoError(t, err)
	require.Equal(t, "map", result.Kind)
	assert.True(t, result.Map["success"].Bool)
	assert.Contains(t, result.Map["message"].String, "uncordoned")

	// Verify the node is now schedulable.
	updated, err := cs.KubeClient.CoreV1().Nodes().Get(context.Background(), "worker-1", metav1.GetOptions{})
	require.NoError(t, err)
	assert.False(t, updated.Spec.Unschedulable)
}

func TestNodeActionTelemetry(t *testing.T) {
	for _, tc := range []struct {
		action, verb, stage, operation string
		params                         map[string]interface{}
		invalid                        bool
	}{
		{action: "cordon", verb: "patch", stage: "patching", operation: "patch_node"},
		{action: "uncordon", verb: "patch", stage: "patching", operation: "patch_node"},
		{action: "add-taint", invalid: true, stage: "validation", operation: "validate"},
		{action: "add-taint", verb: "get", params: map[string]interface{}{"key": "secret-key", "effect": "NoSchedule"}, stage: "fetching", operation: "get_node"},
		{action: "add-taint", verb: "patch", params: map[string]interface{}{"key": "secret-key", "effect": "NoSchedule"}, stage: "patching", operation: "patch_node"},
		{action: "remove-taint", verb: "get", params: map[string]interface{}{"key": "secret-key"}, stage: "fetching", operation: "get_node"},
		{action: "remove-taint", verb: "patch", params: map[string]interface{}{"key": "secret-key"}, stage: "patching", operation: "patch_node"},
		{action: "get-conditions", verb: "get", stage: "fetching", operation: "get_node"},
	} {
		t.Run(tc.action+"/"+tc.stage, func(t *testing.T) {
			core, logs := observer.New(zap.InfoLevel)
			r := NewNodeResourcer(zap.New(core).Sugar())
			cs := newNodeClientSet(testNode("worker", withTaints(corev1.Taint{Key: "secret-key", Effect: corev1.TaintEffectNoSchedule})))
			if tc.verb != "" {
				cs.KubeClient.(*fake.Clientset).PrependReactor(tc.verb, "nodes", func(k8stesting.Action) (bool, runtime.Object, error) {
					return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: "nodes"}, "secret-node", errors.New("secret-error"))
				})
			}
			// The add-taint patch case must not be a duplicate.
			if tc.action == "add-taint" && tc.verb == "patch" {
				tc.params["key"] = "secret-other"
			}
			request := workloadActionRequest(tc.action, "worker", "", tc.params)
			request.Route.Connection = "cluster"
			_, err := r.ExecuteAction(context.Background(), cs, request)
			require.Error(t, err)
			require.Equal(t, 1, logs.Len())
			fields := logs.All()[0].ContextMap()
			assert.Equal(t, tc.action, fields["action"])
			assert.Equal(t, "worker", fields["resource_id"])
			assert.Equal(t, "", fields["namespace"])
			assert.Equal(t, "cluster", fields["connection"])
			assert.Equal(t, "k8s:/nodes", fields["resource_type"])
			assert.Equal(t, tc.stage, fields["stage"])
			assert.Equal(t, tc.operation, fields["operation"])
			assert.Equal(t, "failure", fields["outcome"])
			if tc.invalid {
				assert.Equal(t, "validation", fields["error_class"])
			} else {
				assert.Equal(t, "kubernetes", fields["error_class"])
				assert.Equal(t, "Forbidden", fields["k8s_reason"])
				assert.EqualValues(t, 403, fields["k8s_status_code"])
			}
			encoded, err := json.Marshal(fields)
			require.NoError(t, err)
			assert.NotContains(t, string(encoded), "secret-")
		})
	}
}

func TestNodeActionTelemetrySuccessAndCancellation(t *testing.T) {
	for _, canceled := range []bool{false, true} {
		core, logs := observer.New(zap.InfoLevel)
		r := NewNodeResourcer(zap.New(core).Sugar())
		cs := newNodeClientSet(testNode("worker"))
		if canceled {
			cs.KubeClient.(*fake.Clientset).PrependReactor("patch", "nodes", func(k8stesting.Action) (bool, runtime.Object, error) {
				return true, nil, context.Canceled
			})
		}
		_, err := r.ExecuteAction(context.Background(), cs, workloadActionRequest("cordon", "worker", "", nil))
		require.Equal(t, canceled, err != nil)
		require.Equal(t, 1, logs.Len())
		fields := logs.All()[0].ContextMap()
		if canceled {
			// A write cancelled on its way may have been stored: nothing here says that it was not.
			assert.Equal(t, "unknown", fields["outcome"])
			assert.Equal(t, "canceled", fields["error_class"])
		} else {
			assert.Equal(t, "success", fields["outcome"])
			assert.NotContains(t, fields, "error_class")
		}
	}
}

func TestNodeActionTelemetryNoMutation(t *testing.T) {
	for _, action := range []string{"add-taint", "remove-taint", "get-conditions"} {
		t.Run(action, func(t *testing.T) {
			core, logs := observer.New(zap.InfoLevel)
			r := NewNodeResourcer(zap.New(core).Sugar())
			cs := newNodeClientSet(testNode("worker", withTaints(corev1.Taint{Key: "existing", Effect: corev1.TaintEffectNoSchedule})))
			params := map[string]interface{}{"key": "existing", "effect": "NoSchedule"}
			if action == "remove-taint" {
				params["key"] = "absent"
			}
			_, err := r.ExecuteAction(context.Background(), cs, workloadActionRequest(action, "worker", "", params))
			outcome := "success"
			if action == "remove-taint" { // There is none to remove.
				outcome = "failure"
			}
			require.Equal(t, outcome == "failure", err != nil)
			require.Equal(t, 1, logs.Len())
			fields := logs.All()[0].ContextMap()
			assert.Equal(t, outcome, fields["outcome"])
			assert.Equal(t, "fetching", fields["stage"])
			assert.Equal(t, "get_node", fields["operation"])
			for _, call := range cs.KubeClient.(*fake.Clientset).Actions() {
				assert.NotEqual(t, "patch", call.GetVerb())
			}
		})
	}
}

// ===================== Drain =====================

func requireDrainReceipts(t *testing.T, events []nodeDrainEvent, complete bool, want ...sdkaction.AffectedResource) {
	t.Helper()
	var sequence sdkaction.AffectedSequence
	var receipts []sdkaction.AffectedResource
	ready, terminal := false, false
	for _, event := range events {
		switch event.Type {
		case sdkaction.EventReady:
			ready = true
		case sdkaction.EventAffected:
			require.True(t, ready, "receipt before readiness")
			require.False(t, terminal, "receipt after terminal")
			require.Nil(t, event.Data)
			require.Nil(t, event.Error)
			require.Nil(t, event.Activity)
			require.NotNil(t, event.Affected)
			require.NoError(t, sequence.Accept(event.Affected))
			receipts = append(receipts, event.Affected.Resources...)
		}
		if _, ended := event.Type.Outcome(); ended {
			terminal = true
		}
	}
	require.Equal(t, want, receipts)
	require.Equal(t, complete, sequence.Complete(), "receipt completeness")
}

func podReceipt(pod *corev1.Pod, disposition string) sdkaction.AffectedResource {
	return sdkaction.AffectedResource{
		Type: "k8s:/pods", Scope: []sdkaction.AffectedScope{{Dimension: "namespace", Value: pod.Namespace}},
		ID: pod.Name, Incarnation: string(pod.UID), Disposition: disposition,
	}
}

func readBufferedDrain(stream chan nodeDrainEvent) []nodeDrainEvent {
	close(stream)
	events := make([]nodeDrainEvent, 0, len(stream))
	for event := range stream {
		events = append(events, event)
	}
	return events
}

func readDrainThroughEvicting(t *testing.T, stream <-chan nodeDrainEvent, pods int) []nodeDrainEvent {
	t.Helper()
	var events []nodeDrainEvent
	for pods > 0 {
		event, ok := <-stream
		require.True(t, ok, "drain ended before eviction")
		events = append(events, event)
		if event.Type == sdkaction.EventProgress && event.Data.Map["stage"].String == "evicting" {
			pods--
		}
	}
	return events
}

func TestNodeResourcer_Drain_MutationReceipts(t *testing.T) {
	gone := apierrors.NewNotFound(schema.GroupResource{Resource: "pods"}, "app")
	rejected := apierrors.NewForbidden(schema.GroupResource{Resource: "pods"}, "app", errors.New("refused"))
	conflict := apierrors.NewConflict(schema.GroupResource{Resource: "pods"}, "app", errors.New("UID changed"))
	timeout := apierrors.NewTimeoutError("eviction outcome unknown", 0)
	for _, tc := range []struct {
		name                                   string
		evictErr, checkErr, deleteErr, wantErr error
		force, wantDelete                      bool
		disposition                            string
	}{
		{name: "eviction of replaced pod", force: true, evictErr: gone},
		{name: "definitive rejection", evictErr: rejected, wantErr: rejected},
		{name: "ambiguous transport error", evictErr: io.ErrUnexpectedEOF, wantErr: io.ErrUnexpectedEOF, disposition: sdkaction.DispositionUncertain},
		{name: "ambiguous API timeout", evictErr: timeout, wantErr: timeout, disposition: sdkaction.DispositionUncertain},
		{name: "force after rejection", force: true, wantDelete: true, evictErr: rejected, disposition: sdkaction.DispositionAccepted},
		{name: "force supersedes uncertainty", force: true, wantDelete: true, evictErr: timeout, disposition: sdkaction.DispositionAccepted},
		{name: "failed node check leaves eviction uncertain", force: true, evictErr: timeout, checkErr: io.ErrUnexpectedEOF, wantErr: io.ErrUnexpectedEOF, disposition: sdkaction.DispositionUncertain},
		{name: "ambiguous force delete", force: true, wantDelete: true, evictErr: rejected, deleteErr: io.ErrUnexpectedEOF, wantErr: io.ErrUnexpectedEOF, disposition: sdkaction.DispositionUncertain},
		{name: "force conflict leaves eviction uncertain", force: true, wantDelete: true, evictErr: timeout, deleteErr: conflict, wantErr: conflict, disposition: sdkaction.DispositionUncertain},
		{name: "force does not prove prior ambiguous eviction", force: true, wantDelete: true, evictErr: timeout, deleteErr: gone, disposition: sdkaction.DispositionUncertain},
		{name: "force finds pod already gone", force: true, wantDelete: true, evictErr: rejected, deleteErr: gone},
	} {
		t.Run(tc.name, func(t *testing.T) {
			pod := testPodOnNode("app", "team-a", "worker")
			cs := newNodeClientSet(testNode("worker"), pod)
			client := cs.KubeClient.(*fake.Clientset)
			pods := corev1.SchemeGroupVersion.WithResource("pods")
			evictions, deletes := 0, 0
			client.PrependReactor("create", "pods", func(action k8stesting.Action) (bool, runtime.Object, error) {
				evictions++
				if apierrors.IsNotFound(tc.evictErr) {
					replacement := pod.DeepCopy()
					replacement.UID = "replacement"
					require.NoError(t, client.Tracker().Update(pods, replacement, pod.Namespace))
				}
				return true, nil, tc.evictErr
			})
			if tc.checkErr != nil {
				client.PrependReactor("get", "nodes", func(k8stesting.Action) (bool, runtime.Object, error) {
					if evictions == 0 {
						return false, nil, nil
					}
					return true, nil, tc.checkErr
				})
			}
			client.PrependReactor("delete", "pods", func(k8stesting.Action) (bool, runtime.Object, error) {
				deletes++
				if tc.deleteErr == nil || apierrors.IsNotFound(tc.deleteErr) {
					require.NoError(t, client.Tracker().Delete(pods, pod.Namespace, pod.Name))
				}
				return true, nil, tc.deleteErr
			})

			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			stream := make(chan nodeDrainEvent, 16)
			request := workloadActionRequest("drain", "worker", "", map[string]interface{}{"force": tc.force})
			err := newTestNodeResourcer().StreamAction(ctx, cs, request, stream)
			events := readBufferedDrain(stream)
			require.Equal(t, 1, evictions)
			if tc.wantDelete {
				require.Equal(t, 1, deletes)
			} else {
				require.Zero(t, deletes)
			}
			if tc.wantErr != nil {
				require.ErrorIs(t, err, tc.wantErr)
				if tc.force {
					// Don't let an earlier API status override the fallback failure's classification.
					require.NotErrorIs(t, err, tc.evictErr)
				}
				require.NotEqual(t, sdkaction.EventComplete, events[len(events)-1].Type)
			} else {
				require.NoError(t, err)
				require.Equal(t, sdkaction.EventComplete, events[len(events)-1].Type)
			}
			if tc.disposition == "" {
				requireDrainReceipts(t, events, true)
			} else {
				requireDrainReceipts(t, events, true, podReceipt(pod, tc.disposition))
			}
		})
	}
}

func TestNodeResourcer_Drain_DoesNotRetryAmbiguousPodMutation(t *testing.T) {
	for _, tc := range []struct {
		name        string
		wantDeletes int
	}{
		{name: "eviction"},
		{name: "force delete", wantDeletes: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			const podPath = "/proxy/api/v1/namespaces/team-a/pods/app"
			node := testNode("worker", withUnschedulable)
			node.TypeMeta = metav1.TypeMeta{APIVersion: "v1", Kind: "Node"}
			pod := testPodOnNode("app", "team-a", "worker")
			pods := &corev1.PodList{TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "PodList"}, Items: []corev1.Pod{*pod}}
			timeout := apierrors.NewTimeoutError("the pod mutation may have completed", 0)
			gone := apierrors.NewNotFound(schema.GroupResource{Resource: "pods"}, pod.Name)
			rejected := apierrors.NewTooManyRequests("PDB blocks eviction", 0)
			respond := func(code int, body any, retryAfter bool) (*http.Response, error) {
				payload, err := json.Marshal(body)
				if err != nil {
					return nil, err
				}
				headers := http.Header{"Content-Type": {"application/json"}}
				if retryAfter {
					headers.Set("Retry-After", "0")
				}
				return &http.Response{StatusCode: code, Header: headers, Body: io.NopCloser(bytes.NewReader(payload))}, nil
			}
			status := func(err *apierrors.StatusError, retryAfter bool) (*http.Response, error) {
				body := err.Status()
				body.TypeMeta = metav1.TypeMeta{APIVersion: "v1", Kind: "Status"}
				return respond(int(body.Code), body, retryAfter)
			}
			evictions, deletes := 0, 0
			httpClient := &http.Client{Transport: roundTripFunc(func(request *http.Request) (*http.Response, error) {
				if request.Body != nil {
					defer func() { assert.NoError(t, request.Body.Close()) }()
				}
				switch {
				case request.URL.Path == "/proxy/api/v1/nodes/worker":
					return respond(http.StatusOK, node, false)
				case request.Method == http.MethodGet && request.URL.Path == "/proxy/api/v1/pods":
					return respond(http.StatusOK, pods, false)
				case request.Method == http.MethodPost && request.URL.Path == podPath+"/eviction":
					evictions++
					var eviction policyv1.Eviction
					require.NoError(t, json.NewDecoder(request.Body).Decode(&eviction))
					require.NotNil(t, eviction.DeleteOptions)
					require.NotNil(t, eviction.DeleteOptions.Preconditions)
					require.NotNil(t, eviction.DeleteOptions.Preconditions.UID)
					require.Equal(t, pod.UID, *eviction.DeleteOptions.Preconditions.UID)
					if tc.wantDeletes != 0 {
						return status(rejected, false)
					}
					if evictions == 1 {
						return status(timeout, true)
					}
					return status(gone, false)
				case request.Method == http.MethodDelete && request.URL.Path == podPath:
					deletes++
					var options metav1.DeleteOptions
					require.NoError(t, json.NewDecoder(request.Body).Decode(&options))
					require.NotNil(t, options.Preconditions)
					require.NotNil(t, options.Preconditions.UID)
					require.Equal(t, pod.UID, *options.Preconditions.UID)
					require.Equal(t, ptrInt64(0), options.GracePeriodSeconds)
					if deletes == 1 {
						return status(timeout, true)
					}
					return status(gone, false)
				case request.Method == http.MethodGet && request.URL.Path == podPath:
					return status(gone, false)
				default:
					return nil, errors.New("unexpected Kubernetes request: " + request.Method + " " + request.URL.Path)
				}
			})}
			kube, err := kubernetes.NewForConfigAndClient(&rest.Config{
				Host: "https://cluster.invalid/proxy",
				QPS:  -1,
				ContentConfig: rest.ContentConfig{
					AcceptContentTypes: "application/json",
					ContentType:        "application/json",
				},
			}, httpClient)
			require.NoError(t, err)
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			stream := make(chan nodeDrainEvent, 16)
			request := workloadActionRequest("drain", "worker", "", map[string]interface{}{"force": tc.wantDeletes != 0})
			err = newTestNodeResourcer().StreamAction(ctx, &clients.ClientSet{KubeClient: kube}, request, stream)
			require.Equal(t, 1, evictions)
			require.Equal(t, tc.wantDeletes, deletes)
			require.True(t, apierrors.IsTimeout(err), "the first mutation timed out: %v", err)
			requireDrainReceipts(t, readBufferedDrain(stream), true, podReceipt(pod, sdkaction.DispositionUncertain))
		})
	}
}

func TestNodeResourcer_Drain_RejectsMissingPodUIDBeforeDispatch(t *testing.T) {
	valid := testPodOnNode("first", "team-a", "worker")
	missing := testPodOnNode("second", "team-a", "worker", func(p *corev1.Pod) { p.UID = "" })
	cs := newNodeClientSet(testNode("worker"), valid, missing)
	client := cs.KubeClient.(*fake.Clientset)
	reject := func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, errors.New("unexpected pod mutation")
	}
	client.PrependReactor("create", "pods", reject)
	client.PrependReactor("delete", "pods", reject)
	stream := make(chan nodeDrainEvent, 16)
	request := workloadActionRequest("drain", "worker", "", map[string]interface{}{"force": true})
	err := newTestNodeResourcer().StreamAction(t.Context(), cs, request, stream)
	require.ErrorContains(t, err, "has no UID")
	for _, action := range client.Actions() {
		require.NotEqual(t, "eviction", action.GetSubresource())
		require.False(t, action.Matches("delete", "pods"))
	}
	requireDrainReceipts(t, readBufferedDrain(stream), true)
}

func TestNodeResourcer_Drain_CancellationRetainsReceipts(t *testing.T) {
	for _, tc := range []struct {
		disposition string
		evictErr    error
	}{
		{disposition: sdkaction.DispositionAccepted},
		{disposition: sdkaction.DispositionUncertain, evictErr: context.Canceled},
	} {
		t.Run(tc.disposition, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				pod := testPodOnNode("app", "team-a", "worker")
				cs := newNodeClientSet(testNode("worker"), pod)
				client := cs.KubeClient.(*fake.Clientset)
				client.PrependReactor("create", "pods", func(k8stesting.Action) (bool, runtime.Object, error) {
					cancel()
					return true, nil, tc.evictErr
				})
				stream, done := make(chan nodeDrainEvent), make(chan error, 1)
				go func() {
					defer close(stream)
					done <- newTestNodeResourcer().StreamAction(ctx, cs, workloadActionRequest("drain", "worker", "", map[string]interface{}{"force": true}), stream)
				}()

				events := readDrainThroughEvicting(t, stream, 1)
				// Resume reading only after the API cancelled and the producer had a chance to send.
				synctest.Wait()
				require.ErrorIs(t, ctx.Err(), context.Canceled)
				for event := range stream {
					events = append(events, event)
					require.NotEqual(t, sdkaction.EventComplete, event.Type)
				}
				require.ErrorIs(t, <-done, context.Canceled)
				for _, action := range client.Actions() {
					require.False(t, action.Matches("delete", "pods"), "cancellation must prevent force fallback")
				}
				requireDrainReceipts(t, events, true, podReceipt(pod, tc.disposition))
			})
		})
	}
}

func TestNodeResourcer_Drain_ReceiptLossDoesNotStopEvictions(t *testing.T) {
	rejected := apierrors.NewForbidden(schema.GroupResource{Resource: "pods"}, "app", errors.New("refused"))
	for _, tc := range []struct {
		name            string
		stallAfter, cap int
		lastErr         error
	}{
		{name: "partial effects are complete evidence", lastErr: rejected},
		{name: "loss preserves successful drain", stallAfter: 2},
		{name: "loss preserves mutation error", stallAfter: 2, lastErr: rejected},
		{name: "queued receipt cannot block next eviction progress", stallAfter: 1, cap: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				oneByOne(t)
				first := testPodOnNode("first", "team-a", "worker")
				second := testPodOnNode("second", "team-a", "worker")
				last := testPodOnNode("third", "team-a", "worker")
				cs := newNodeClientSet(testNode("worker"), first, second, last)
				client := cs.KubeClient.(*fake.Clientset)
				var dispatched []string
				client.PrependReactor("create", "pods", func(action k8stesting.Action) (bool, runtime.Object, error) {
					eviction := action.(k8stesting.CreateAction).GetObject().(*policyv1.Eviction)
					dispatched = append(dispatched, eviction.Name)
					if eviction.Name == last.Name && tc.lastErr != nil {
						return true, nil, tc.lastErr
					}
					return true, nil, client.Tracker().Delete(corev1.SchemeGroupVersion.WithResource("pods"), eviction.Namespace, eviction.Name)
				})
				stream, done := make(chan nodeDrainEvent, tc.cap), make(chan error, 1)
				go func() {
					defer close(stream)
					done <- newTestNodeResourcer().StreamAction(t.Context(), cs, workloadActionRequest("drain", "worker", "", nil), stream)
				}()

				var events []nodeDrainEvent
				dispatchedWithStalledRelay := 0
				if tc.stallAfter != 0 {
					events = readDrainThroughEvicting(t, stream, tc.stallAfter)
					// Virtual time: stop receiving through progress and receipt timeouts.
					time.Sleep(3 * time.Second)
					synctest.Wait()
					dispatchedWithStalledRelay = len(dispatched)
				}
				for event := range stream {
					events = append(events, event)
				}
				err := <-done
				if tc.lastErr != nil {
					require.ErrorIs(t, err, tc.lastErr)
					require.NotEqual(t, sdkaction.EventComplete, events[len(events)-1].Type)
				} else {
					require.NoError(t, err)
					require.Equal(t, sdkaction.EventComplete, events[len(events)-1].Type)
				}
				require.Equal(t, []string{first.Name, second.Name, last.Name}, dispatched)
				if tc.stallAfter != 0 {
					require.Equal(t, 3, dispatchedWithStalledRelay)
					requireDrainReceipts(t, events, false, podReceipt(first, sdkaction.DispositionAccepted))
				} else {
					requireDrainReceipts(t, events, true, podReceipt(first, sdkaction.DispositionAccepted), podReceipt(second, sdkaction.DispositionAccepted))
				}
			})
		})
	}
}

func TestNodeDrainTelemetryFailures(t *testing.T) {
	for _, tc := range []struct {
		name, verb, resource, stage, operation string
		cancel, invalid, pod                   bool
	}{
		{name: "validation", invalid: true, stage: "validation", operation: "validate"},
		{name: "canceled", cancel: true, stage: "validation", operation: "validate"},
		{name: "patch", verb: "patch", resource: "nodes", stage: "cordoning", operation: "patch_node"},
		{name: "list", verb: "list", resource: "pods", stage: "selecting", operation: "list_pods"},
		{name: "eviction", verb: "create", resource: "pods", pod: true, stage: "evicting", operation: "evict_pod"},
		{name: "force delete", verb: "delete", resource: "pods", pod: true, stage: "evicting", operation: "delete_pod"},
		{name: "observe", verb: "list", resource: "pods", pod: true, stage: "observing", operation: "list_pods"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			core, logs := observer.New(zap.InfoLevel)
			r := NewNodeResourcer(zap.New(core).Sugar())
			objects := []runtime.Object{testNode("worker")}
			if tc.pod {
				objects = append(objects, testPodOnNode("private-pod", "default", "worker"))
			}
			cs := newNodeClientSet(objects...)
			client := cs.KubeClient.(*fake.Clientset)
			if tc.verb != "" {
				looks := 0
				client.PrependReactor(tc.verb, tc.resource, func(action k8stesting.Action) (bool, runtime.Object, error) {
					if tc.name == "eviction" && action.GetSubresource() != "eviction" {
						return false, nil, nil
					}
					if looks++; tc.name == "observe" && looks <= 2 { // Those that select the Pods.
						return false, nil, nil
					}
					return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: tc.resource}, "private-pod", errors.New("secret-api-message"))
				})
			}
			if tc.name == "force delete" {
				client.PrependReactor("create", "pods", func(action k8stesting.Action) (bool, runtime.Object, error) {
					return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: "pods"}, "private-pod", errors.New("secret-api-message"))
				})
			}
			request := workloadActionRequest("drain", "worker", "", nil)
			request.Route.Connection = "cluster"
			if tc.invalid {
				request.Input = resource.Value{Kind: "map", Map: map[string]resource.Value{"secret-input": {Kind: "string", String: "secret-value"}}}
			}
			if tc.name == "force delete" {
				request.Input = resource.Value{Kind: "map", Map: map[string]resource.Value{"force": {Kind: "bool", Bool: true}}}
			}
			ctx := context.Background()
			if tc.cancel {
				var cancel context.CancelFunc
				ctx, cancel = context.WithCancel(ctx)
				cancel()
			}
			err := r.StreamAction(ctx, cs, request, make(chan sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation], 32))
			if tc.stage == "observing" {
				require.NoError(t, err)
			} else {
				require.Error(t, err)
			}
			require.Equal(t, 1, logs.Len())
			entry := logs.All()[0]
			fields := entry.ContextMap()
			assert.Equal(t, tc.stage, fields["stage"])
			assert.Equal(t, tc.operation, fields["operation"])
			if tc.stage == "observing" {
				assert.Equal(t, "unknown", fields["outcome"])
			}
			assert.Equal(t, "worker", fields["resource_id"])
			assert.Equal(t, "cluster", fields["connection"])
			if tc.verb != "" {
				assert.Equal(t, "kubernetes", fields["error_class"])
				assert.Equal(t, "Forbidden", fields["k8s_reason"])
				assert.EqualValues(t, 403, fields["k8s_status_code"])
			}
			if tc.name == "list" {
				assert.Equal(t, false, fields["cordon_known"], "the Pods are looked at before anything is changed")
			}
			if tc.pod {
				assert.Equal(t, true, fields["cordon_known"])
				assert.Equal(t, true, fields["cordon_succeeded"])
			}
			if tc.pod {
				assert.Equal(t, "private-pod", fields["pod_name"])
				assert.Equal(t, "default", fields["pod_namespace"])
			} else {
				assert.NotContains(t, fields, "pod_name")
				assert.NotContains(t, fields, "pod_namespace")
			}
			encoded, err := json.Marshal(fields)
			require.NoError(t, err)
			assert.NotContains(t, string(encoded), "secret-")
		})
	}
}

func TestNodeResourcer_Drain_ReadyBeforeProgressAndMutation(t *testing.T) {
	cs := newNodeClientSet(testNode("worker"))
	stream := make(chan sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation], 32)
	var events []sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation]
	cs.KubeClient.(*fake.Clientset).PrependReactor("patch", "nodes", func(k8stesting.Action) (bool, runtime.Object, error) {
		// The real handler must establish readiness before it mutates Kubernetes.
		require.Len(t, stream, 2)
		events = append(events, <-stream, <-stream)
		require.Equal(t, sdkaction.EventReady, events[0].Type)
		require.Equal(t, sdkaction.EventProgress, events[1].Type)
		require.Equal(t, "cordoning", events[1].Data.Map["stage"].String)
		return false, nil, nil
	})
	require.NoError(t, newTestNodeResourcer().StreamAction(context.Background(), cs, workloadActionRequest("drain", "worker", "", nil), stream))
	close(stream)
	for event := range stream {
		events = append(events, event)
	}
	require.NotEmpty(t, events)
	require.Equal(t, sdkaction.EventReady, events[0].Type)
	readyCount := 0
	for i, event := range events {
		switch event.Type {
		case sdkaction.EventReady:
			readyCount++
			require.Zero(t, i, "ready must precede every action event")
		case sdkaction.EventProgress, sdkaction.EventComplete:
			require.Equal(t, 1, readyCount, "SDK requires exactly one ready before action events")
			require.NotNil(t, event.Activity)
			require.NoError(t, resource.ValidateActivityPresentation(*event.Activity))
		case sdkaction.EventAffected:
			// Checked below with the receipt sequence.
		default:
			t.Fatalf("unexpected action event %q", event.Type)
		}
	}
	require.Equal(t, 1, readyCount)
	require.Equal(t, sdkaction.EventComplete, events[len(events)-1].Type)
	requireDrainReceipts(t, events, true)
}

func TestNodeResourcer_Drain_CanceledBeforeReadyNeverMutates(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	stream := make(chan sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation], 16)
	err := newTestNodeResourcer().StreamAction(ctx, nil, workloadActionRequest("drain", "worker", "", nil), stream)
	require.ErrorIs(t, err, context.Canceled)
	require.Empty(t, stream)
}

func TestNodeResourcer_Drain_CanceledAfterReadyNeverMutates(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		cs := newNodeClientSet(testNode("worker"))
		stream, done := make(chan nodeDrainEvent), make(chan error, 1)
		go func() {
			defer close(stream)
			done <- newTestNodeResourcer().StreamAction(ctx, cs, workloadActionRequest("drain", "worker", "", nil), stream)
		}()
		ready := <-stream
		require.Equal(t, sdkaction.EventReady, ready.Type)
		cancel()
		// Let the producer leave its progress send before reading the watermark.
		synctest.Wait()
		events := []nodeDrainEvent{ready}
		for event := range stream {
			events = append(events, event)
		}
		require.ErrorIs(t, <-done, context.Canceled)
		require.Empty(t, cs.KubeClient.(*fake.Clientset).Actions())
		requireDrainReceipts(t, events, true)
	})
}

func TestNodeResourcer_Drain_GracePeriodOptions(t *testing.T) {
	for _, tc := range []struct {
		name  string
		value *resource.Value
		want  *int64
	}{
		{name: "drawer pod defaults", value: &resource.Value{Kind: "int64", Int: "-1"}},
		{name: "absent is that of the pod"},
		{name: "immediate", value: &resource.Value{Kind: "int64", Int: "0"}, want: ptrInt64(0)},
		{name: "explicit", value: &resource.Value{Kind: "int64", Int: "45"}, want: ptrInt64(45)},
		{name: "maximum", value: &resource.Value{Kind: "int64", Int: "9223372036854775807"}, want: ptrInt64(9223372036854775807)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			pod := testPodOnNode("app", "default", "worker")
			pod.UID = "pod-uid"
			pod.Spec.TerminationGracePeriodSeconds = ptrInt64(75)
			cs := newNodeClientSet(testNode("worker"), pod)
			var eviction *policyv1.Eviction
			cs.KubeClient.(*fake.Clientset).PrependReactor("create", "pods", func(action k8stesting.Action) (bool, runtime.Object, error) {
				require.Equal(t, "eviction", action.GetSubresource())
				eviction = action.(k8stesting.CreateAction).GetObject().(*policyv1.Eviction)
				require.NoError(t, cs.KubeClient.(*fake.Clientset).Tracker().Delete(corev1.SchemeGroupVersion.WithResource("pods"), pod.Namespace, pod.Name))
				return true, eviction, nil
			})
			request := workloadActionRequest("drain", "worker", "", nil)
			request.Reference.Address.Type = "k8s:/nodes"
			uid := "node-uid"
			request.Reference.Incarnation = &uid
			// This is the actual jsonToValue drawer payload, including tagged -1.
			require.NoError(t, json.Unmarshal([]byte(`{"kind":"map","value":{"gracePeriodSeconds":{"kind":"int64","value":"-1"},"ignoreDaemonSets":{"kind":"bool","value":true},"deleteEmptyDirData":{"kind":"bool","value":true},"force":{"kind":"bool","value":false}}}`), &request.Input))
			if tc.value == nil {
				delete(request.Input.Map, "gracePeriodSeconds")
			} else {
				request.Input.Map["gracePeriodSeconds"] = *tc.value
			}

			stream := make(chan sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation], 32)
			err := newTestNodeResourcer().StreamAction(context.Background(), cs, request, stream)
			require.NoError(t, err)
			require.NotNil(t, eviction)
			require.NotNil(t, eviction.DeleteOptions)
			assert.Equal(t, tc.want, eviction.DeleteOptions.GracePeriodSeconds)
			require.NotNil(t, eviction.DeleteOptions.Preconditions)
			assert.Equal(t, pod.UID, *eviction.DeleteOptions.Preconditions.UID)
			patch := cs.KubeClient.(*fake.Clientset).Actions()[1].(k8stesting.PatchAction) // After a look at the Pods.
			assert.JSONEq(t, `{"metadata":{"uid":"node-uid"},"spec":{"unschedulable":true}}`, string(patch.GetPatch()))
		})
	}
}

func TestNodeResourcer_Drain_InvalidGraceNeverAcquiresNativeClient(t *testing.T) {
	for _, value := range []resource.Value{
		{Kind: "int64", Int: "-2"},
		{Kind: "int64", Int: "-9223372036854775808"},
		{Kind: "uint64", Uint: "9223372036854775808"},
		{Kind: "double", Double: -1.5},
	} {
		request := workloadActionRequest("drain", "worker", "", nil)
		request.Input = resource.Value{Kind: "map", Map: map[string]resource.Value{"gracePeriodSeconds": value}}
		stream := make(chan sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation], 16)
		err := newTestNodeResourcer().StreamAction(context.Background(), nil, request, stream)
		require.ErrorContains(t, err, "gracePeriodSeconds")
		require.Empty(t, stream)
	}
}

func ptrInt64(value int64) *int64 { return &value }

func TestNodeResourcer_Drain_WaitsForTermination(t *testing.T) {
	pod := testPodOnNode("app", "default", "worker")
	pod.UID = "selected"
	cs := newNodeClientSet(testNode("worker"), pod)
	cs.KubeClient.(*fake.Clientset).PrependReactor("create", "pods", func(action k8stesting.Action) (bool, runtime.Object, error) {
		return true, action.(k8stesting.CreateAction).GetObject(), nil
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	stream := make(chan sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation])
	done := make(chan error, 1)
	go func() {
		done <- newTestNodeResourcer().StreamAction(ctx, cs, workloadActionRequest("drain", "worker", "", nil), stream)
	}()
	var events []nodeDrainEvent
	receiptBeforeWaiting := false
	for {
		event := <-stream
		events = append(events, event)
		switch event.Type {
		case sdkaction.EventReady:
			continue
		case sdkaction.EventAffected:
			receiptBeforeWaiting = receiptBeforeWaiting || len(event.Affected.Resources) != 0
			continue
		}
		require.NotEqual(t, sdkaction.EventComplete, event.Type)
		if event.Data.Map["stage"].String == "waiting" {
			require.Equal(t, "0", event.Data.Map["drained"].Int)
			require.Equal(t, "0", event.Activity.Progress.Current)
			break
		}
	}
	require.NoError(t, cs.KubeClient.(*fake.Clientset).Tracker().Delete(corev1.SchemeGroupVersion.WithResource("pods"), pod.Namespace, pod.Name))
	events = append(events, streamUntilDone(t, stream, done)...)
	require.True(t, receiptBeforeWaiting, "eviction acceptance must not wait for termination")
	requireDrainReceipts(t, events, true, podReceipt(pod, sdkaction.DispositionAccepted))
	terminal := events[len(events)-1]
	require.Equal(t, sdkaction.EventComplete, terminal.Type)
	require.Equal(t, "1", terminal.Data.Map["drained"].Int)
	require.Contains(t, terminal.Data.Map["message"].String, "drained: 1 Pod removed")
}

func TestNodeResourcer_Drain_DoesNotRepeatUnchangedProgress(t *testing.T) {
	synctest.Test(t, checkDrainProgress)
}

func checkDrainProgress(t *testing.T) {
	pod := testPodOnNode("app", "default", "worker")
	pod.UID = "selected"
	cs := newNodeClientSet(testNode("worker"), pod)
	client := cs.KubeClient.(*fake.Clientset)
	client.PrependReactor("create", "pods", func(action k8stesting.Action) (bool, runtime.Object, error) {
		return true, action.(k8stesting.CreateAction).GetObject(), nil
	})
	observations := -2 // Two looks select the Pods.
	client.PrependReactor("list", "pods", func(k8stesting.Action) (bool, runtime.Object, error) {
		observations++
		if observations == 3 {
			return true, &corev1.PodList{}, nil
		}
		return true, &corev1.PodList{Items: []corev1.Pod{*pod}}, nil
	})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	stream := make(chan sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation], 32)
	require.NoError(t, newTestNodeResourcer().StreamAction(ctx, cs, workloadActionRequest("drain", "worker", "", nil), stream))
	close(stream)
	waiting := 0
	var told *resource.Value
	for event := range stream {
		if event.Type == sdkaction.EventReady || event.Type == sdkaction.EventAffected {
			continue
		}
		require.NotNil(t, event.Activity)
		require.NoError(t, resource.ValidateActivityPresentation(*event.Activity))
		if event.Data.Map["stage"].String != "waiting" {
			continue
		}
		if reflect.DeepEqual(event.Data, told) {
			require.NotNil(t, event.Activity.Run, "the same again tells a new state of the Pods")
			continue
		}
		waiting, told = waiting+1, event.Data
	}
	require.Equal(t, 3, observations)
	require.Equal(t, 2, waiting, "initial waiting and changed removal count only")
}

func streamUntilDone(t *testing.T, stream <-chan sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation], done <-chan error) []sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation] {
	t.Helper()
	var events []sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation]
	for {
		select {
		case event := <-stream:
			events = append(events, event)
		case err := <-done:
			require.NoError(t, err)
			return events
		case <-time.After(5 * time.Second):
			t.Fatal("drain did not finish")
		}
	}
}

func TestNodeResourcer_Drain_SkipsUnselectedPods(t *testing.T) {
	for _, pod := range []*corev1.Pod{
		testPodOnNode("daemon", "default", "worker", withDaemonSetOwner),
		testPodOnNode("mirror", "default", "worker", withMirrorAnnotation),
		testPodOnNode("completed", "default", "worker", func(p *corev1.Pod) { p.Status.Phase = corev1.PodSucceeded }),
		testPodOnNode("failed", "default", "worker", func(p *corev1.Pod) { p.Status.Phase = corev1.PodFailed }),
	} {
		t.Run(pod.Name, func(t *testing.T) {
			cs := newNodeClientSet(testNode("worker"), pod)
			stream := make(chan sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation], 32)
			require.NoError(t, newTestNodeResourcer().StreamAction(context.Background(), cs, workloadActionRequest("drain", "worker", "", nil), stream))
			events := readBufferedDrain(stream)
			requireDrainReceipts(t, events, true)
			for _, event := range events {
				if event.Type == sdkaction.EventReady || event.Type == sdkaction.EventAffected {
					continue
				}
				require.NotNil(t, event.Activity)
				require.NoError(t, resource.ValidateActivityPresentation(*event.Activity))
				if event.Type == sdkaction.EventComplete {
					assert.Equal(t, "0", event.Data.Map["drained"].Int)
					assert.Equal(t, "1", event.Data.Map["skipped"].Int)
				}
			}
			for _, action := range cs.KubeClient.(*fake.Clientset).Actions() {
				require.NotEqual(t, "eviction", action.GetSubresource())
			}
		})
	}
}

func TestNodeResourcer_Drain_ErrorsNeverComplete(t *testing.T) {
	for _, stage := range []string{"eviction", "observation", "replacement", "cancellation"} {
		t.Run(stage, func(t *testing.T) {
			pod := testPodOnNode("app", "default", "worker")
			pod.UID = "original"
			cs := newNodeClientSet(testNode("worker"), pod)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			client := cs.KubeClient.(*fake.Clientset)
			client.PrependReactor("create", "pods", func(action k8stesting.Action) (bool, runtime.Object, error) {
				if stage == "eviction" {
					return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: "pods"}, "app", errors.New("refused"))
				}
				if stage == "cancellation" {
					cancel()
				}
				return true, action.(k8stesting.CreateAction).GetObject(), nil
			})
			if stage == "observation" {
				looks := 0
				client.PrependReactor("list", "pods", func(k8stesting.Action) (bool, runtime.Object, error) {
					if looks++; looks <= 2 {
						return false, nil, nil
					}
					return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: "pods"}, "app", errors.New("denied"))
				})
			}
			if stage == "replacement" {
				client.PrependReactor("get", "nodes", func(k8stesting.Action) (bool, runtime.Object, error) {
					node := testNode("worker")
					node.UID = "replacement"
					return true, node, nil
				})
			}
			stream := make(chan sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation], 32)
			err := newTestNodeResourcer().StreamAction(ctx, cs, workloadActionRequest("drain", "worker", "", nil), stream)
			if stage == "observation" {
				require.NoError(t, err)
			} else {
				require.Error(t, err)
			}
			events := readBufferedDrain(stream)
			for _, event := range events {
				require.NotEqual(t, sdkaction.EventComplete, event.Type)
			}
			if stage == "observation" || stage == "cancellation" {
				requireDrainReceipts(t, events, true, podReceipt(pod, sdkaction.DispositionAccepted))
			} else {
				requireDrainReceipts(t, events, true)
			}
			terminal := events[len(events)-1]
			if stage == "observation" {
				require.Equal(t, sdkaction.EventUnknown, terminal.Type)
				require.Equal(t, "PARTIAL_RESULT", resource.ErrorCode(terminal.Error))
			} else {
				require.NotEqual(t, sdkaction.EventUnknown, terminal.Type)
			}
		})
	}
}

func TestNodeResourcer_Drain_RejectsUnsafeEmptyDirAndInvalidInput(t *testing.T) {
	pod := testPodOnNode("app", "default", "worker")
	pod.Spec.Volumes = []corev1.Volume{{Name: "data", VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{}}}}
	other := testPodOnNode("cache", "default", "worker")
	other.Spec.Volumes = pod.Spec.Volumes
	cs := newNodeClientSet(testNode("worker"), pod, other)
	// Nothing is said of the data: it is kept unless the person asks for it to go.
	err := newTestNodeResourcer().StreamAction(context.Background(), cs, workloadActionRequest("drain", "worker", "", map[string]interface{}{}), make(chan sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation], 32))
	require.ErrorContains(t, err, "default/app, default/cache keep data in an emptyDir")
	for _, action := range cs.KubeClient.(*fake.Clientset).Actions() {
		require.NotEqual(t, "eviction", action.GetSubresource())
	}
	for _, key := range []string{"force", "ignoreDaemonSets", "deleteEmptyDirData", "unknown"} {
		err := newTestNodeResourcer().StreamAction(context.Background(), nil, workloadActionRequest("drain", "worker", "", map[string]interface{}{key: "invalid"}), make(chan sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation], 32))
		require.Error(t, err)
	}
}

func TestNodeResourcer_Drain_ObservesOriginalPodAndGuardsForceDelete(t *testing.T) {
	for _, force := range []bool{false, true} {
		t.Run(map[bool]string{false: "replacement after admission", true: "force delete UID guard"}[force], func(t *testing.T) {
			pod := testPodOnNode("app", "default", "worker")
			pod.UID = "original"
			cs := newNodeClientSet(testNode("worker"), pod)
			client := cs.KubeClient.(*fake.Clientset)
			client.PrependReactor("create", "pods", func(action k8stesting.Action) (bool, runtime.Object, error) {
				eviction := action.(k8stesting.CreateAction).GetObject().(*policyv1.Eviction)
				require.Equal(t, pod.UID, *eviction.DeleteOptions.Preconditions.UID)
				if force {
					return true, nil, apierrors.NewTooManyRequests("PDB blocks eviction", 0)
				}
				replacement := pod.DeepCopy()
				replacement.UID = "replacement"
				require.NoError(t, client.Tracker().Update(corev1.SchemeGroupVersion.WithResource("pods"), replacement, pod.Namespace))
				return true, eviction, nil
			})
			deleted := false
			client.PrependReactor("delete", "pods", func(action k8stesting.Action) (bool, runtime.Object, error) {
				deleted = true
				options := action.(k8stesting.DeleteAction).GetDeleteOptions()
				require.Equal(t, pod.UID, *options.Preconditions.UID)
				require.Equal(t, int64(0), *options.GracePeriodSeconds)
				return true, nil, apierrors.NewConflict(schema.GroupResource{Resource: "pods"}, pod.Name, errors.New("UID changed"))
			})
			stream := make(chan sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation], 32)
			err := newTestNodeResourcer().StreamAction(context.Background(), cs, workloadActionRequest("drain", "worker", "", map[string]interface{}{"force": force}), stream)
			if force {
				require.ErrorContains(t, err, "force-delete")
				require.True(t, deleted)
			} else {
				require.NoError(t, err)
				require.False(t, deleted)
			}
			events := readBufferedDrain(stream)
			if force {
				requireDrainReceipts(t, events, true)
			} else {
				requireDrainReceipts(t, events, true, podReceipt(pod, sdkaction.DispositionAccepted))
			}
			completed := false
			for _, event := range events {
				if event.Type == sdkaction.EventComplete {
					completed = true
					require.Equal(t, "1", event.Data.Map["drained"].Int)
				}
			}
			require.Equal(t, !force, completed)
		})
	}
}

// ===================== Add Taint =====================

func TestNodeResourcer_AddTaint(t *testing.T) {
	node := testNode("taint-node")
	cs := newNodeClientSet(node)
	r := newTestNodeResourcer()

	result, err := r.ExecuteAction(context.Background(), cs, workloadActionRequest("add-taint", "taint-node", "", map[string]interface{}{
		"key":    "dedicated",
		"value":  "gpu",
		"effect": "NoSchedule",
	}))

	require.NoError(t, err)
	require.Equal(t, "map", result.Kind)
	assert.True(t, result.Map["success"].Bool)
	assert.Contains(t, result.Map["message"].String, "added")

	// Verify taint was applied.
	updated, err := cs.KubeClient.CoreV1().Nodes().Get(context.Background(), "taint-node", metav1.GetOptions{})
	require.NoError(t, err)
	require.Len(t, updated.Spec.Taints, 1)
	assert.Equal(t, "dedicated", updated.Spec.Taints[0].Key)
	assert.Equal(t, "gpu", updated.Spec.Taints[0].Value)
	assert.Equal(t, corev1.TaintEffectNoSchedule, updated.Spec.Taints[0].Effect)
}

func TestNodeResourcer_AddTaint_Duplicate(t *testing.T) {
	existing := corev1.Taint{Key: "dedicated", Value: "gpu", Effect: corev1.TaintEffectNoSchedule}
	node := testNode("taint-node", withTaints(existing))
	cs := newNodeClientSet(node)
	r := newTestNodeResourcer()

	result, err := r.ExecuteAction(context.Background(), cs, workloadActionRequest("add-taint", "taint-node", "", map[string]interface{}{
		"key":    "dedicated",
		"value":  "gpu",
		"effect": "NoSchedule",
	}))

	require.NoError(t, err)
	require.Equal(t, "map", result.Kind)
	assert.True(t, result.Map["success"].Bool)
	assert.Contains(t, result.Map["message"].String, "already exists")

	// Taint count unchanged.
	updated, err := cs.KubeClient.CoreV1().Nodes().Get(context.Background(), "taint-node", metav1.GetOptions{})
	require.NoError(t, err)
	assert.Len(t, updated.Spec.Taints, 1)
}

// A taint is its key and its effect: another value is another wish, and the node keeps the one it has.
func TestNodeResourcer_AddTaint_AnotherValueIsRefused(t *testing.T) {
	for name, tc := range map[string]struct{ has, wants, says string }{
		"another value":  {"gpu", "db", "Node taint-node already has the taint dedicated=gpu:NoSchedule. Nothing was changed. To change its value, remove that taint first, then add the new one."},
		"no value now":   {"", "db", "Node taint-node already has the taint dedicated:NoSchedule. Nothing was changed. To change its value, remove that taint first, then add the new one."},
		"no value asked": {"gpu", "", "Node taint-node already has the taint dedicated=gpu:NoSchedule. Nothing was changed. To change its value, remove that taint first, then add the new one."},
	} {
		t.Run(name, func(t *testing.T) {
			cs := newNodeClientSet(testNode("taint-node", withTaints(corev1.Taint{Key: "dedicated", Value: tc.has, Effect: corev1.TaintEffectNoSchedule})))

			result, err := newTestNodeResourcer().ExecuteAction(t.Context(), cs, workloadActionRequest("add-taint", "taint-node", "", map[string]any{
				"key": "dedicated", "value": tc.wants, "effect": "NoSchedule",
			}))

			var refusal *resource.ResourceOperationError
			require.ErrorAs(t, err, &refusal)
			require.Equal(t, []string{"CONFLICT", tc.says}, []string{refusal.Code, refusal.Message})
			require.True(t, resource.IsWriteRefused(err), "nothing was sent")
			require.Equal(t, resource.Value{}, result)
			require.Empty(t, recordedPatches(cs.KubeClient.(*fake.Clientset)))
		})
	}
	t.Run("another effect is another taint", func(t *testing.T) {
		cs := newNodeClientSet(testNode("taint-node", withTaints(corev1.Taint{Key: "dedicated", Value: "gpu", Effect: corev1.TaintEffectNoSchedule})))
		_, err := newTestNodeResourcer().ExecuteAction(t.Context(), cs, workloadActionRequest("add-taint", "taint-node", "", map[string]any{
			"key": "dedicated", "value": "db", "effect": "NoExecute",
		}))
		require.NoError(t, err)
		require.Len(t, recordedPatches(cs.KubeClient.(*fake.Clientset)), 1)
	})
}

func TestNodeResourcer_AddTaint_MissingKey(t *testing.T) {
	node := testNode("taint-node")
	cs := newNodeClientSet(node)
	r := newTestNodeResourcer()

	result, err := r.ExecuteAction(context.Background(), cs, workloadActionRequest("add-taint", "taint-node", "", map[string]interface{}{
		"effect": "NoSchedule",
	}))

	require.Error(t, err)
	assert.Equal(t, resource.Value{}, result)
	assert.Contains(t, err.Error(), "taint key is required")
}

func TestNodeResourcer_AddTaint_MissingEffect(t *testing.T) {
	node := testNode("taint-node")
	cs := newNodeClientSet(node)
	r := newTestNodeResourcer()

	result, err := r.ExecuteAction(context.Background(), cs, workloadActionRequest("add-taint", "taint-node", "", map[string]interface{}{
		"key": "dedicated",
	}))

	require.Error(t, err)
	assert.Equal(t, resource.Value{}, result)
	assert.Contains(t, err.Error(), "taint effect is required")
}

func TestNodeResourcer_AddTaint_NodeNotFound(t *testing.T) {
	cs := newNodeClientSet()
	r := newTestNodeResourcer()

	result, err := r.ExecuteAction(context.Background(), cs, workloadActionRequest("add-taint", "nonexistent", "", map[string]interface{}{
		"key":    "foo",
		"effect": "NoSchedule",
	}))

	require.Error(t, err)
	assert.Equal(t, resource.Value{}, result)
	assert.Contains(t, err.Error(), "failed to get node")
}

// ===================== Remove Taint =====================

func TestNodeResourcer_RemoveTaint(t *testing.T) {
	existing := corev1.Taint{Key: "dedicated", Value: "gpu", Effect: corev1.TaintEffectNoSchedule}
	keep := corev1.Taint{Key: "other", Value: "val", Effect: corev1.TaintEffectNoExecute}
	node := testNode("taint-node", withTaints(existing, keep))
	cs := newNodeClientSet(node)
	r := newTestNodeResourcer()

	result, err := r.ExecuteAction(context.Background(), cs, workloadActionRequest("remove-taint", "taint-node", "", map[string]interface{}{
		"key":    "dedicated",
		"effect": "NoSchedule",
	}))

	require.NoError(t, err)
	require.Equal(t, "map", result.Kind)
	assert.True(t, result.Map["success"].Bool)
	assert.Contains(t, result.Map["message"].String, "removed")

	// Verify only the matching taint was removed.
	updated, err := cs.KubeClient.CoreV1().Nodes().Get(context.Background(), "taint-node", metav1.GetOptions{})
	require.NoError(t, err)
	require.Len(t, updated.Spec.Taints, 1)
	assert.Equal(t, "other", updated.Spec.Taints[0].Key)
}

func TestNodeResourcer_RemoveTaint_ByKeyOnly(t *testing.T) {
	t1 := corev1.Taint{Key: "foo", Value: "bar", Effect: corev1.TaintEffectNoSchedule}
	t2 := corev1.Taint{Key: "foo", Value: "baz", Effect: corev1.TaintEffectNoExecute}
	node := testNode("taint-node", withTaints(t1, t2))
	cs := newNodeClientSet(node)
	r := newTestNodeResourcer()

	result, err := r.ExecuteAction(context.Background(), cs, workloadActionRequest("remove-taint", "taint-node", "", map[string]interface{}{
		"key": "foo",
		// no effect — removes all taints with this key
	}))

	require.NoError(t, err)
	require.Equal(t, "map", result.Kind)
	assert.True(t, result.Map["success"].Bool)

	updated, err := cs.KubeClient.CoreV1().Nodes().Get(context.Background(), "taint-node", metav1.GetOptions{})
	require.NoError(t, err)
	assert.Empty(t, updated.Spec.Taints)
}

func TestNodeResourcer_RemoveTaint_NotFound(t *testing.T) {
	for name, tc := range map[string]struct {
		params map[string]any
		says   string
	}{
		"the key":                 {map[string]any{"key": "other"}, "Node taint-node has no taint other. Nothing was changed."},
		"the key with the effect": {map[string]any{"key": "dedicated", "effect": "NoExecute"}, "Node taint-node has no taint dedicated:NoExecute. Nothing was changed."},
	} {
		t.Run(name, func(t *testing.T) {
			cs := newNodeClientSet(testNode("taint-node", withTaints(corev1.Taint{Key: "dedicated", Value: "gpu", Effect: corev1.TaintEffectNoSchedule})))

			result, err := newTestNodeResourcer().ExecuteAction(t.Context(), cs, workloadActionRequest("remove-taint", "taint-node", "", tc.params))

			var refusal *resource.ResourceOperationError
			require.ErrorAs(t, err, &refusal)
			require.Equal(t, []string{"CONFLICT", tc.says}, []string{refusal.Code, refusal.Message})
			require.True(t, resource.IsWriteRefused(err), "nothing was sent")
			require.Equal(t, resource.Value{}, result)
			require.Empty(t, recordedPatches(cs.KubeClient.(*fake.Clientset)))
		})
	}
}

func TestNodeResourcer_RemoveTaint_MissingKey(t *testing.T) {
	node := testNode("taint-node")
	cs := newNodeClientSet(node)
	r := newTestNodeResourcer()

	result, err := r.ExecuteAction(context.Background(), cs, workloadActionRequest("remove-taint", "taint-node", "", map[string]interface{}{}))

	require.Error(t, err)
	assert.Equal(t, resource.Value{}, result)
	assert.Contains(t, err.Error(), "taint key is required")
}

// serveTaintsOfOthers makes the fake hold a patch to the version it names, as the API server does, and lets another writer change the
// taints before each of the first n patches arrives.
func serveTaintsOfOthers(t *testing.T, kube *fake.Clientset, n int, change func(*corev1.Node)) {
	t.Helper()
	serveConditionalWrites(kube)
	nodes := corev1.SchemeGroupVersion.WithResource("nodes")
	kube.PrependReactor("patch", "nodes", func(action k8stesting.Action) (bool, runtime.Object, error) {
		if n == 0 {
			return false, nil, nil
		}
		n--
		stored, err := kube.Tracker().Get(nodes, "", action.(k8stesting.PatchAction).GetName())
		require.NoError(t, err)
		node := stored.(*corev1.Node).DeepCopy()
		change(node)
		node.ResourceVersion += "1"
		require.NoError(t, kube.Tracker().Update(nodes, node, ""))
		return false, nil, nil
	})
}

func TestATaintOfAnotherWriterIsNeverLost(t *testing.T) {
	mine := corev1.Taint{Key: "dedicated", Value: "gpu", Effect: corev1.TaintEffectNoSchedule}
	notReady := corev1.Taint{Key: "node.kubernetes.io/not-ready", Effect: corev1.TaintEffectNoExecute}
	others := []corev1.Taint{{Key: mine.Key, Value: "db", Effect: corev1.TaintEffectNoSchedule}, {Key: mine.Key, Value: "db", Effect: corev1.TaintEffectNoExecute}}
	addsNotReady := func(node *corev1.Node) { node.Spec.Taints = append(node.Spec.Taints, notReady) }
	params := map[string]any{"key": mine.Key, "value": mine.Value, "effect": string(mine.Effect)}
	remove := map[string]any{"key": mine.Key, "effect": string(mine.Effect)}
	for name, tc := range map[string]struct {
		action  string
		params  map[string]any
		has     []corev1.Taint
		others  int
		change  func(*corev1.Node)
		keeps   []corev1.Taint
		says    string
		code    string
		patches int
	}{
		"add, one writer between": {"add-taint", params, nil, 1, addsNotReady, []corev1.Taint{notReady, mine}, "added", "", 2},
		"remove, one writer between": {
			"remove-taint", remove, []corev1.Taint{mine}, 1, addsNotReady, []corev1.Taint{notReady}, "removed", "", 2,
		},
		"add, the other one added the same": {
			"add-taint", params, nil, 1, func(node *corev1.Node) { node.Spec.Taints = []corev1.Taint{mine} }, []corev1.Taint{mine}, "already exists", "", 1,
		},
		"add, the other one added another value": {
			"add-taint", params, nil, 1, func(node *corev1.Node) {
				node.Spec.Taints = []corev1.Taint{{Key: mine.Key, Value: "db", Effect: mine.Effect}}
			}, []corev1.Taint{{Key: mine.Key, Value: "db", Effect: mine.Effect}}, "dedicated=db:NoSchedule", "CONFLICT", 1,
		},
		"remove, the other one removed it": {
			"remove-taint", remove, []corev1.Taint{mine, notReady}, 1, func(node *corev1.Node) { node.Spec.Taints = []corev1.Taint{notReady} }, []corev1.Taint{notReady}, "Taint dedicated:NoSchedule is gone from node worker already", "", 1,
		},
		"remove, the other one set another value and effect": {
			"remove-taint", map[string]any{"key": mine.Key}, []corev1.Taint{mine}, 1, func(node *corev1.Node) { node.Spec.Taints = others }, others,
			"Another writer changed the taints of node worker meanwhile: it has dedicated=db:NoSchedule, dedicated=db:NoExecute now. Nothing was changed.", "CONFLICT", 1,
		},
		"remove, the other one added one of the key beside it": {
			"remove-taint", map[string]any{"key": mine.Key}, []corev1.Taint{mine}, 1, func(node *corev1.Node) { node.Spec.Taints = []corev1.Taint{mine, others[1]} }, []corev1.Taint{mine, others[1]},
			"it has dedicated=gpu:NoSchedule, dedicated=db:NoExecute now.", "CONFLICT", 1,
		},
		"remove, the other one set another value at the second try": {
			"remove-taint", remove, []corev1.Taint{mine}, 2, func() func(*corev1.Node) {
				tries := 0
				return func(node *corev1.Node) {
					if tries++; tries == 2 {
						node.Spec.Taints = others[:1]
					}
				}
			}(), others[:1], "it has dedicated=db:NoSchedule now.", "CONFLICT", 2,
		},
		"remove, the other one gave it another effect": {
			"remove-taint", remove, []corev1.Taint{mine}, 1, func(node *corev1.Node) {
				node.Spec.Taints = []corev1.Taint{{Key: mine.Key, Value: mine.Value, Effect: corev1.TaintEffectNoExecute}}
			}, []corev1.Taint{{Key: mine.Key, Value: mine.Value, Effect: corev1.TaintEffectNoExecute}}, "Taint dedicated:NoSchedule is gone from node worker already", "", 1,
		},
		"remove, one of two effects": {
			"remove-taint", remove, []corev1.Taint{mine, others[1]}, 0, nil, []corev1.Taint{others[1]}, "Taint dedicated:NoSchedule removed from node worker", "", 1,
		},
		"remove, the other one removed one of two": {
			"remove-taint", map[string]any{"key": mine.Key}, []corev1.Taint{mine, others[1]}, 1, func(node *corev1.Node) { node.Spec.Taints = []corev1.Taint{others[1], notReady} }, []corev1.Taint{notReady},
			"removed", "", 2,
		},
		"add, a writer before each try":    {"add-taint", params, nil, 100, func(*corev1.Node) {}, nil, "Nothing was written.", "CONFLICT", 5},
		"remove, a writer before each try": {"remove-taint", remove, []corev1.Taint{mine}, 100, func(*corev1.Node) {}, []corev1.Taint{mine}, "Nothing was written.", "CONFLICT", 5},
	} {
		t.Run(name, func(t *testing.T) {
			node := testNode("worker", withTaints(tc.has...))
			node.ResourceVersion = "1"
			cs := newNodeClientSet(node)
			kube := cs.KubeClient.(*fake.Clientset)
			serveTaintsOfOthers(t, kube, tc.others, tc.change)

			result, err := newTestNodeResourcer().ExecuteAction(t.Context(), cs, workloadActionRequest(tc.action, "worker", "", tc.params))

			said := result.Map["message"].String
			if tc.code != "" {
				var refusal *resource.ResourceOperationError
				require.ErrorAs(t, err, &refusal)
				require.Equal(t, tc.code, refusal.Code)
				require.True(t, resource.IsWriteRefused(err))
				said = refusal.Message
			} else {
				require.NoError(t, err)
			}
			require.Contains(t, said, tc.says)
			require.Len(t, recordedPatches(kube), tc.patches)
			stored, err := kube.CoreV1().Nodes().Get(t.Context(), "worker", metav1.GetOptions{})
			require.NoError(t, err)
			require.ElementsMatch(t, tc.keeps, stored.Spec.Taints)
		})
	}
}

// ===================== Get Conditions =====================

func TestNodeResourcer_GetConditions(t *testing.T) {
	node := testNode("cond-node")
	node.Status.Conditions = []corev1.NodeCondition{
		{Type: corev1.NodeReady, Status: corev1.ConditionTrue, Reason: "KubeletReady", Message: "kubelet is posting ready status"},
		{Type: corev1.NodeMemoryPressure, Status: corev1.ConditionFalse, Reason: "KubeletHasSufficientMemory"},
		{Type: corev1.NodeDiskPressure, Status: corev1.ConditionFalse, Reason: "KubeletHasNoDiskPressure"},
	}
	cs := newNodeClientSet(node)
	r := newTestNodeResourcer()
	request := workloadActionRequest("get-conditions", "cond-node", "", nil)

	actions, err := r.GetActions(t.Context(), cs)
	require.NoError(t, err)
	var descriptor *sdkaction.Descriptor
	for i := range actions {
		if actions[i].ID == request.Action {
			descriptor = &actions[i]
			break
		}
	}
	require.NotNil(t, descriptor)
	require.NotNil(t, descriptor.OutputSchema, "the host only displays schema-backed output")

	result, err := r.ExecuteAction(t.Context(), cs, request)
	require.NoError(t, err)
	require.NoError(t, resource.ValidateActionOutput(*descriptor, result))
	assert.True(t, result.Map["success"].Bool)

	data := result.Map["data"].Map
	conditions := data["conditions"].List
	require.Len(t, conditions, 3)

	first := conditions[0].Map
	assert.Equal(t, "Ready", first["type"].String)
	assert.Equal(t, "True", first["status"].String)
	assert.Equal(t, "KubeletReady", first["reason"].String)
	assert.Equal(t, "kubelet is posting ready status", first["message"].String)

	for _, tc := range []struct {
		name   string
		fields map[string]resource.Value
	}{
		{"result", result.Map},
		{"data", data},
		{"condition", first},
	} {
		tc.fields["unexpected"] = resource.Value{Kind: "string", String: "unadvertised"}
		assert.Error(t, resource.ValidateActionOutput(*descriptor, result), tc.name)
		delete(tc.fields, "unexpected")
	}

	delete(first, "lastTransitionTime")
	assert.Error(t, resource.ValidateActionOutput(*descriptor, result), "missing transition time")
	first["lastTransitionTime"] = resource.Value{Kind: "bool"}
	assert.Error(t, resource.ValidateActionOutput(*descriptor, result), "non-string transition time")
}

func TestNodeResourcer_GetConditions_NodeNotFound(t *testing.T) {
	cs := newNodeClientSet()
	r := newTestNodeResourcer()

	result, err := r.ExecuteAction(context.Background(), cs, workloadActionRequest("get-conditions", "ghost", "", nil))

	require.Error(t, err)
	assert.Equal(t, resource.Value{}, result)
	assert.Contains(t, err.Error(), "failed to get node")
}

// ===================== Unknown Action =====================

func TestNodeResourcer_UnknownAction(t *testing.T) {
	cs := newNodeClientSet()
	r := newTestNodeResourcer()

	result, err := r.ExecuteAction(context.Background(), cs, workloadActionRequest("invalid", "", "", nil))

	require.Error(t, err)
	assert.Equal(t, resource.Value{}, result)
	assert.Contains(t, err.Error(), "unknown action")
}

// ===================== StreamAction =====================

func TestNodeResourcer_StreamAction_NotSupported(t *testing.T) {
	r := newTestNodeResourcer()

	err := r.StreamAction(context.Background(), nil, workloadActionRequest("cordon", "", "", nil), nil)

	require.Error(t, err)
	var operationError *resource.ResourceOperationError
	require.ErrorAs(t, err, &operationError)
	assert.Equal(t, "UNSUPPORTED", operationError.Code)
}

// ===================== isDaemonSetPod =====================

func TestIsDaemonSetPod_True(t *testing.T) {
	pod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			OwnerReferences: []metav1.OwnerReference{
				{Kind: "DaemonSet", Name: "node-exporter"},
			},
		},
	}
	assert.True(t, isDaemonSetPod(pod))
}

func TestIsDaemonSetPod_False_NoOwners(t *testing.T) {
	pod := &corev1.Pod{}
	assert.False(t, isDaemonSetPod(pod))
}

func TestIsDaemonSetPod_False_ReplicaSetOwner(t *testing.T) {
	pod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			OwnerReferences: []metav1.OwnerReference{
				{Kind: "ReplicaSet", Name: "my-deploy-abc123"},
			},
		},
	}
	assert.False(t, isDaemonSetPod(pod))
}

func workloadGetRequest(id, namespace string) resource.GetRequest {
	scope := []resource.ScopeEntry{}
	if namespace != "" {
		scope = append(scope, resource.ScopeEntry{Dimension: "namespace", Value: namespace})
	}
	return resource.GetRequest{Route: resource.AccessRoute{Connection: "test-connection"}, Reference: resource.ResourceReference{Address: resource.ResourceAddress{Provider: "kubernetes", Authority: "test-cluster", Type: "native-workload", Scope: scope, ID: id}}, Representation: "native"}
}

func workloadActionRequest(action, id, namespace string, params map[string]interface{}) resource.ActionRequest {
	input, err := resource.ValueFromNative(params)
	if err != nil {
		panic(err)
	}
	request := workloadGetRequest(id, namespace)
	return resource.ActionRequest{Route: request.Route, Reference: request.Reference, Action: action, Input: input}
}

func TestNativeActionIntegerExactRange(t *testing.T) {
	for _, value := range []resource.Value{{Kind: "int64", Int: "9223372036854775807"}, {Kind: "uint64", Uint: "9223372036854775807"}} {
		native, err := resource.NativeFromValue(value)
		require.NoError(t, err)
		actual, err := nativeActionInteger(native, 0, 9223372036854775807)
		require.NoError(t, err)
		assert.Equal(t, int64(9223372036854775807), actual)
	}
	for _, value := range []any{uint64(9223372036854775808), float64(9223372036854775808), -int64(1), 1.5} {
		_, err := nativeActionInteger(value, 0, 9223372036854775807)
		require.Error(t, err)
	}
}

func TestNativeActionIncarnationGuards(t *testing.T) {
	request := workloadActionRequest("cordon", "worker", "", nil)
	uid := "original-uid"
	request.Reference.Incarnation = &uid
	assert.JSONEq(t, `{"metadata":{"uid":"original-uid"},"spec":{"unschedulable":true}}`,
		string(nativeActionPatch(request, `{"spec":{"unschedulable":true}}`)))
	node := testNode("worker")
	node.UID = "replacement-uid"
	require.Error(t, nativeActionObjectMatches(request, node))
	node.UID = "original-uid"
	require.NoError(t, nativeActionObjectMatches(request, node))
	request.Reference.Incarnation = nil
	require.NoError(t, nativeActionObjectMatches(request, node))
}

func TestNativeActionEventValue(t *testing.T) {
	value, err := nativeActionEventValue(map[string]any{"ready": int32(3)})
	require.NoError(t, err)
	require.NotNil(t, value)
	assert.Equal(t, "3", value.Map["ready"].Int)
	value, err = nativeActionEventValue(make(chan int))
	require.Error(t, err)
	assert.Nil(t, value)
}
