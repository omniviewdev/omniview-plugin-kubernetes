package resource

import (
	"context"
	"testing"

	"github.com/stretchr/testify/require"
	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/fake"
	metadatafake "k8s.io/client-go/metadata/fake"
	clienttesting "k8s.io/client-go/testing"
	"k8s.io/utils/ptr"
)

const summaryNamespace = "shop"

func metaItems(names ...string) []metav1.PartialObjectMetadata {
	items := make([]metav1.PartialObjectMetadata, 0, len(names))
	for _, name := range names {
		items = append(items, metav1.PartialObjectMetadata{ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: summaryNamespace}})
	}
	return items
}

// metadataReplies answers the count reads by resource: what the cluster says of each kind. A kind not named is served with no object.
type metadataReplies map[string]func(options metav1.ListOptions) (*metav1.PartialObjectMetadataList, error)

func newSummaryMetadata(replies metadataReplies) *metadatafake.FakeMetadataClient {
	client := metadatafake.NewSimpleMetadataClient(metadatafake.NewTestScheme())
	client.PrependReactor("list", "*", func(action clienttesting.Action) (bool, runtime.Object, error) {
		reply, ok := replies[action.GetResource().Resource]
		if !ok {
			return true, &metav1.List{}, nil
		}
		options := action.(clienttesting.ListActionImpl).ListOptions
		list, err := reply(options)
		if err != nil {
			return true, nil, err
		}
		// The fake client reads a List of the objects it holds, and says the list the way the server would.
		wire := &metav1.List{ListMeta: list.ListMeta}
		for index := range list.Items {
			wire.Items = append(wire.Items, runtime.RawExtension{Object: &list.Items[index]})
		}
		return true, wire, nil
	})
	return client
}

func summaryNamespaceObject() *corev1.Namespace {
	return &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: summaryNamespace, UID: "ns-uid"}}
}

func partsOf(t *testing.T, summary map[string]any, key string) map[string]any {
	t.Helper()
	part, ok := summary[key].(map[string]any)
	require.True(t, ok, key)
	return part
}

func TestNamespaceSummaryCountsFromMetadataAndIsHonestAboutWhatItDidNotRead(t *testing.T) {
	pages, podPages := 0, 0
	replies := metadataReplies{
		// The server's estimate of what remains is an estimate: it is never added. The count is the objects of the pages, and it is whole when the pages end.
		"pods": func(metav1.ListOptions) (*metav1.PartialObjectMetadataList, error) {
			podPages++
			if podPages == 1 {
				return &metav1.PartialObjectMetadataList{Items: metaItems("a", "b"), ListMeta: metav1.ListMeta{Continue: "more", RemainingItemCount: ptr.To(int64(40))}}, nil
			}
			return &metav1.PartialObjectMetadataList{Items: metaItems("c")}, nil
		},
		// An estimate with no continuation is still the end of the pages: the count is what they held.
		"statefulsets": func(metav1.ListOptions) (*metav1.PartialObjectMetadataList, error) {
			return &metav1.PartialObjectMetadataList{Items: metaItems("a", "b"), ListMeta: metav1.ListMeta{RemainingItemCount: ptr.To(int64(40))}}, nil
		},
		// Pages that hold no object and never end are a count of none that is not whole: a floor, which is not a zero.
		"cronjobs": func(metav1.ListOptions) (*metav1.PartialObjectMetadataList, error) {
			return &metav1.PartialObjectMetadataList{ListMeta: metav1.ListMeta{Continue: "forever"}}, nil
		},
		// The server cannot say: the pages are followed.
		"configmaps": func(metav1.ListOptions) (*metav1.PartialObjectMetadataList, error) {
			// The fake client does not carry the continue token of a request: the second call is the second page.
			pages++
			if pages == 1 {
				return &metav1.PartialObjectMetadataList{Items: metaItems("a", "b", "c"), ListMeta: metav1.ListMeta{Continue: "more"}}, nil
			}
			return &metav1.PartialObjectMetadataList{Items: metaItems("d")}, nil
		},
		// A count that never ends is a count of at least what was read.
		"services": func(metav1.ListOptions) (*metav1.PartialObjectMetadataList, error) {
			return &metav1.PartialObjectMetadataList{Items: metaItems("a"), ListMeta: metav1.ListMeta{Continue: "forever"}}, nil
		},
		"secrets": func(metav1.ListOptions) (*metav1.PartialObjectMetadataList, error) {
			return nil, apierrors.NewForbidden(schema.GroupResource{Resource: "secrets"}, "", nil)
		},
		"ingresses": func(metav1.ListOptions) (*metav1.PartialObjectMetadataList, error) {
			return nil, apierrors.NewNotFound(schema.GroupResource{Group: "networking.k8s.io", Resource: "ingresses"}, "")
		},
		"networkpolicies": func(metav1.ListOptions) (*metav1.PartialObjectMetadataList, error) {
			return nil, apierrors.NewInternalError(context.DeadlineExceeded)
		},
	}
	summary, err := namespaceSummary(t.Context(), fake.NewSimpleClientset(summaryNamespaceObject()), newSummaryMetadata(replies), summaryNamespace, nil)
	require.NoError(t, err)

	got := map[string]map[string]any{}
	for _, entry := range summary["counts"].([]any) {
		count := entry.(map[string]any)
		got[count["kind"].(string)] = count
	}
	require.EqualValues(t, 3, got["Pod"]["count"], "the pages are counted, and the estimate of what remains is not")
	require.Equal(t, false, got["Pod"]["atLeast"])
	require.Equal(t, 2, podPages)
	require.EqualValues(t, 2, got["StatefulSet"]["count"])
	require.Equal(t, false, got["StatefulSet"]["atLeast"])
	require.EqualValues(t, 0, got["CronJob"]["count"])
	require.Equal(t, true, got["CronJob"]["atLeast"], "a count of none that the pages did not end is at least none")
	require.NotContains(t, summary, "quotas", "what the quotas say is another read")
	require.NotContains(t, summary, "limitRanges")
	require.EqualValues(t, 4, got["ConfigMap"]["count"], "the second page is counted")
	require.Equal(t, 2, pages)
	require.EqualValues(t, namespaceCountPages, got["Service"]["count"])
	require.Equal(t, true, got["Service"]["atLeast"])
	// A kind the user may not list is said so and carries no count: never a zero.
	require.Equal(t, "forbidden", got["Secret"]["state"])
	require.NotContains(t, got["Secret"], "count")
	require.Equal(t, "unavailable", got["NetworkPolicy"]["state"])
	require.NotContains(t, got["NetworkPolicy"], "count")
	// A kind the cluster does not serve is not one of its kinds.
	require.NotContains(t, got, "Ingress")
	// A kind with no object is a whole count of none, and the order is the page's.
	require.EqualValues(t, 0, got["Deployment"]["count"])
	require.Equal(t, "Pod", summary["counts"].([]any)[0].(map[string]any)["kind"])
}

func TestNamespaceSummaryNamesTheWorkloadsThatAreNotRunningAsTheyShould(t *testing.T) {
	owned := func(kind string) []metav1.OwnerReference {
		return []metav1.OwnerReference{{Kind: kind, Name: "owner", Controller: ptr.To(true)}}
	}
	objects := []runtime.Object{
		summaryNamespaceObject(),
		// Healthy, scaled to zero, partial, none available and stuck.
		&appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: "ok", Namespace: summaryNamespace}, Spec: appsv1.DeploymentSpec{Replicas: ptr.To(int32(2))}, Status: appsv1.DeploymentStatus{AvailableReplicas: 2}},
		&appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: "zero", Namespace: summaryNamespace}, Spec: appsv1.DeploymentSpec{Replicas: ptr.To(int32(0))}},
		&appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: "partial", Namespace: summaryNamespace}, Spec: appsv1.DeploymentSpec{Replicas: ptr.To(int32(3))}, Status: appsv1.DeploymentStatus{AvailableReplicas: 1}},
		&appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: "down", Namespace: summaryNamespace}, Status: appsv1.DeploymentStatus{}},
		&appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: "stuck", Namespace: summaryNamespace}, Spec: appsv1.DeploymentSpec{Replicas: ptr.To(int32(1))}, Status: appsv1.DeploymentStatus{
			AvailableReplicas: 1,
			Conditions:        []appsv1.DeploymentCondition{{Type: appsv1.DeploymentProgressing, Status: corev1.ConditionFalse, Reason: "ProgressDeadlineExceeded", Message: "ReplicaSet has timed out progressing."}},
		}},
		&appsv1.StatefulSet{ObjectMeta: metav1.ObjectMeta{Name: "db", Namespace: summaryNamespace}, Spec: appsv1.StatefulSetSpec{Replicas: ptr.To(int32(3))}, Status: appsv1.StatefulSetStatus{ReadyReplicas: 2}},
		&appsv1.DaemonSet{ObjectMeta: metav1.ObjectMeta{Name: "agent", Namespace: summaryNamespace}, Status: appsv1.DaemonSetStatus{DesiredNumberScheduled: 3, NumberReady: 0}},
		&batchv1.Job{ObjectMeta: metav1.ObjectMeta{Name: "import", Namespace: summaryNamespace}, Status: batchv1.JobStatus{Conditions: []batchv1.JobCondition{{Type: batchv1.JobFailed, Status: corev1.ConditionTrue, Reason: "BackoffLimitExceeded", Message: "Job has reached the specified backoff limit"}}}},
		&batchv1.Job{ObjectMeta: metav1.ObjectMeta{Name: "done", Namespace: summaryNamespace}, Status: batchv1.JobStatus{Conditions: []batchv1.JobCondition{{Type: batchv1.JobComplete, Status: corev1.ConditionTrue}}}},
		// Pods owned by a workload are that workload's; a bare Pod that crashes is its own.
		&corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "owned-crash", Namespace: summaryNamespace, OwnerReferences: owned("ReplicaSet")}, Status: corev1.PodStatus{ContainerStatuses: []corev1.ContainerStatus{{Name: "c", State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff"}}}}}},
		&corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "bare-crash", Namespace: summaryNamespace}, Status: corev1.PodStatus{ContainerStatuses: []corev1.ContainerStatus{{Name: "c", State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff", Message: "back-off 5m"}}}}}},
		&corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "bare-pending", Namespace: summaryNamespace}, Status: corev1.PodStatus{Phase: corev1.PodPending, Conditions: []corev1.PodCondition{{Type: corev1.PodScheduled, Status: corev1.ConditionFalse, Reason: corev1.PodReasonUnschedulable, Message: "0/1 nodes are available"}}}},
		&corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "bare-fine", Namespace: summaryNamespace}, Status: corev1.PodStatus{Phase: corev1.PodRunning}},
	}
	summary, err := namespaceSummary(t.Context(), fake.NewSimpleClientset(objects...), newSummaryMetadata(nil), summaryNamespace, nil)
	require.NoError(t, err)
	workloads := partsOf(t, summary, "workloads")
	require.Equal(t, "ok", workloads["state"])
	// Five Deployments, a StatefulSet, a DaemonSet, two Jobs and the three bare Pods.
	require.EqualValues(t, 12, workloads["evaluated"])
	require.Equal(t, false, workloads["truncated"])

	var rows []string
	for _, entry := range workloads["failing"].([]any) {
		row := entry.(map[string]any)
		rows = append(rows, row["severity"].(string)+" "+row["kind"].(string)+" "+row["name"].(string)+": "+row["reason"].(string))
	}
	// What cannot run comes before what runs short, each in the page's kind order and by name.
	require.Equal(t, []string{
		"failing Deployment down: Unavailable",
		"failing Deployment stuck: ProgressDeadlineExceeded",
		"failing DaemonSet agent: Unavailable",
		"failing Job import: BackoffLimitExceeded",
		"failing Pod bare-crash: CrashLoopBackOff",
		"degraded Deployment partial: PartiallyAvailable",
		"degraded StatefulSet db: PartiallyReady",
		"degraded Pod bare-pending: Unschedulable",
	}, rows)
	require.Equal(t, "1 of 3 replicas available", workloads["failing"].([]any)[5].(map[string]any)["message"])
}

func TestNamespaceSummaryOneRefusedPartLosesNoOther(t *testing.T) {
	kube := fake.NewSimpleClientset(summaryNamespaceObject(),
		&corev1.ResourceQuota{ObjectMeta: metav1.ObjectMeta{Name: "compute", Namespace: summaryNamespace}},
	)
	forbid := func(resourceName string) {
		kube.PrependReactor("list", resourceName, func(clienttesting.Action) (bool, runtime.Object, error) {
			return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: resourceName}, "", nil)
		})
	}
	forbid("deployments")
	forbid("limitranges")
	summary, err := namespaceSummary(t.Context(), kube, newSummaryMetadata(nil), summaryNamespace, nil)
	require.NoError(t, err)
	// A workload kind the user may not list means the others were read and this one was not: the part says so, and the page does not call the namespace healthy.
	require.Equal(t, "forbidden", partsOf(t, summary, "workloads")["state"])
	require.NotEmpty(t, summary["counts"], "what the counts say is not lost with it")

	limits, err := namespaceLimits(t.Context(), kube, summaryNamespace, nil)
	require.NoError(t, err)
	require.Equal(t, "forbidden", partsOf(t, limits, "limitRanges")["state"])
	require.Empty(t, partsOf(t, limits, "limitRanges")["items"])
	quotas := partsOf(t, limits, "quotas")
	require.Equal(t, "ok", quotas["state"])
	require.Len(t, quotas["items"], 1)
	require.NotContains(t, limits, "counts")
	require.NotContains(t, limits, "workloads")
}

func TestNamespaceSummaryQuotasCarryWhatIsUsedOfWhatIsAllowed(t *testing.T) {
	quota := &corev1.ResourceQuota{
		ObjectMeta: metav1.ObjectMeta{Name: "compute", Namespace: summaryNamespace},
		Spec: corev1.ResourceQuotaSpec{
			Scopes:        []corev1.ResourceQuotaScope{corev1.ResourceQuotaScopeNotTerminating},
			ScopeSelector: &corev1.ScopeSelector{MatchExpressions: []corev1.ScopedResourceSelectorRequirement{{ScopeName: corev1.ResourceQuotaScopePriorityClass, Operator: corev1.ScopeSelectorOpIn, Values: []string{"high", "low"}}}},
		},
		Status: corev1.ResourceQuotaStatus{
			Hard: corev1.ResourceList{"requests.cpu": resource.MustParse("2"), "pods": resource.MustParse("10"), "requests.memory": resource.MustParse("4Gi"), "count/jobs": resource.MustParse("0")},
			Used: corev1.ResourceList{"requests.cpu": resource.MustParse("1500m"), "pods": resource.MustParse("10"), "requests.memory": resource.MustParse("1Gi")},
		},
	}
	limits := &corev1.LimitRange{
		ObjectMeta: metav1.ObjectMeta{Name: "defaults", Namespace: summaryNamespace},
		Spec: corev1.LimitRangeSpec{Limits: []corev1.LimitRangeItem{{
			Type:           corev1.LimitTypeContainer,
			Max:            corev1.ResourceList{"cpu": resource.MustParse("2")},
			Default:        corev1.ResourceList{"cpu": resource.MustParse("500m"), "memory": resource.MustParse("256Mi")},
			DefaultRequest: corev1.ResourceList{"cpu": resource.MustParse("100m")},
		}, {Type: corev1.LimitTypePersistentVolumeClaim, Min: corev1.ResourceList{"storage": resource.MustParse("1Gi")}}}},
	}
	summary, err := namespaceLimits(t.Context(), fake.NewSimpleClientset(summaryNamespaceObject(), quota, limits), summaryNamespace, nil)
	require.NoError(t, err)

	item := partsOf(t, summary, "quotas")["items"].([]any)[0].(map[string]any)
	require.Equal(t, "compute", item["name"])
	require.Equal(t, []any{"NotTerminating", "PriorityClass In high, low"}, item["scopes"])
	byName := map[string]map[string]any{}
	order := []string{}
	for _, entry := range item["resources"].([]any) {
		resourceEntry := entry.(map[string]any)
		byName[resourceEntry["name"].(string)] = resourceEntry
		order = append(order, resourceEntry["name"].(string))
	}
	require.Equal(t, []string{"count/jobs", "pods", "requests.cpu", "requests.memory"}, order, "sorted by name")
	require.Equal(t, "1500m", byName["requests.cpu"]["used"])
	require.Equal(t, "2", byName["requests.cpu"]["hard"])
	require.InDelta(t, 0.75, byName["requests.cpu"]["ratio"], 1e-9)
	require.InDelta(t, 1.0, byName["pods"]["ratio"], 1e-9)
	require.InDelta(t, 0.25, byName["requests.memory"]["ratio"], 1e-9)
	// A quota that allows none has no ratio to say; what is used of it is still said.
	require.NotContains(t, byName["count/jobs"], "ratio")
	require.Equal(t, "0", byName["count/jobs"]["used"])

	ranges := partsOf(t, summary, "limitRanges")["items"].([]any)[0].(map[string]any)
	require.Equal(t, "defaults", ranges["name"])
	first := ranges["limits"].([]any)[0].(map[string]any)
	require.Equal(t, "Container", first["type"])
	require.Equal(t, map[string]any{"cpu": "2"}, first["max"])
	require.Equal(t, map[string]any{"cpu": "500m", "memory": "256Mi"}, first["default"])
	require.NotContains(t, first, "min")
	require.Equal(t, map[string]any{"storage": "1Gi"}, ranges["limits"].([]any)[1].(map[string]any)["min"])
}

func TestNamespaceReadsAreForTheNamespaceThePersonWasShown(t *testing.T) {
	kube := fake.NewSimpleClientset(summaryNamespaceObject())
	reads := map[string]func(ctx context.Context, name string, incarnation *string) error{
		"the summary": func(ctx context.Context, name string, incarnation *string) error {
			_, err := namespaceSummary(ctx, kube, newSummaryMetadata(nil), name, incarnation)
			return err
		},
		"the quotas and limit ranges": func(ctx context.Context, name string, incarnation *string) error {
			_, err := namespaceLimits(ctx, kube, name, incarnation)
			return err
		},
	}
	for name, read := range reads {
		require.ErrorContains(t, read(t.Context(), summaryNamespace, ptr.To("another")), "Namespace changed", name)

		// A Namespace that is gone is not read at all.
		require.True(t, apierrors.IsNotFound(read(t.Context(), "gone", nil)), name)

		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		require.ErrorIs(t, read(ctx, summaryNamespace, nil), context.Canceled, name)
	}
}
