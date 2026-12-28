package resourcers

import (
	"context"
	"errors"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	corev1 "k8s.io/api/core/v1"
	policyv1 "k8s.io/api/policy/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"
)

func nodePod(name, owner string, change ...func(*corev1.Pod)) *corev1.Pod {
	pod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "shop", Labels: map[string]string{"app": name[:len(name)-2]}},
		Spec:       corev1.PodSpec{NodeName: "node-c"},
		Status:     corev1.PodStatus{Phase: corev1.PodRunning},
	}
	if owner != "" {
		pod.OwnerReferences = []metav1.OwnerReference{{Kind: owner, Name: "owner", Controller: new(true)}}
	}
	for _, apply := range change {
		apply(pod)
	}
	return pod
}

func budget(name, app string, allowed int32) *policyv1.PodDisruptionBudget {
	return &policyv1.PodDisruptionBudget{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "shop"},
		Spec:       policyv1.PodDisruptionBudgetSpec{Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"app": app}}},
		Status:     policyv1.PodDisruptionBudgetStatus{DisruptionsAllowed: allowed},
	}
}

type said struct {
	value, detail, tone string
	unknown             bool
}

// drainFacts runs the read that fills the form of drain and holds its answer to what the two actions declare.
func drainFacts(t *testing.T, client *fake.Clientset) map[string]said {
	t.Helper()
	r := NewNodeResourcer(zap.NewNop().Sugar())
	actions, err := r.GetActions(context.Background(), nil)
	require.NoError(t, err)
	declared := map[string]sdkaction.Descriptor{}
	for _, action := range actions {
		declared[action.ID] = action
	}
	drain, state := declared["drain"], declared[declared["drain"].FormState]
	require.Equal(t, "drain-state", state.ID)
	require.True(t, state.Hidden)
	require.Equal(t, sdkaction.EffectRead, state.Effect)
	rows := state.OutputSchema.Properties["facts"]
	require.Equal(t, []string{"evicted", "stays", "budgets", "localData", "unowned"}, rows.Required, "the rows of the form, in order, before the answer")
	for _, key := range rows.Required {
		require.NotEmpty(t, rows.Properties[key].Title, key)
	}

	result, err := r.ExecuteAction(context.Background(), &clients.ClientSet{KubeClient: client}, workloadActionRequest("drain-state", "node-c", "", nil))
	require.NoError(t, err)
	require.NoError(t, resource.ValidateSchemaValue(*state.OutputSchema, result))
	_, err = resource.ParseFormState(result, *drain.ParamsSchema)
	require.NoError(t, err)
	facts := map[string]said{}
	// As a host reads them: the declared lines, each answered.
	for _, reading := range resource.ParseFormFacts(result, *state.OutputSchema) {
		facts[reading.Line.Key] = said{reading.Fact.Value, reading.Fact.Detail, string(reading.Fact.Tone), reading.Fact.Unknown}
	}
	return facts
}

func TestDrainStateSaysWhatADrainHitsBeforeItIsPressed(t *testing.T) {
	client := fake.NewClientset(
		nodePod("web-1", "ReplicaSet"),
		nodePod("cart-1", "ReplicaSet"),
		nodePod("cart-2", "ReplicaSet"),
		nodePod("cache-0", "StatefulSet", func(p *corev1.Pod) {
			p.Spec.Volumes = []corev1.Volume{{Name: "data", VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{}}}}
		}),
		nodePod("debug-x", ""),
		nodePod("proxy-7", "DaemonSet"),
		nodePod("etcd-1", "Node", func(p *corev1.Pod) { p.Annotations = map[string]string{corev1.MirrorPodAnnotationKey: "m"} }),
		nodePod("done-1", "Job", func(p *corev1.Pod) { p.Status.Phase = corev1.PodSucceeded }),
		budget("cart-pdb", "cart", 0),
		budget("web-pdb", "web", 1),
	)

	assert.Equal(t, map[string]said{
		// Local data and a Pod without an owner stop a drain at the form's starting values: no number of evictions is promised over them.
		"evicted": {value: "5 Pods", detail: "if nothing stops it"},
		// A DaemonSet's Pod stays only while they are ignored, which the read is not told.
		"stays":   {value: "3 Pods if ignored", detail: "1 DaemonSet · 2 other"},
		"budgets": {value: "2 Pods wait unless forced", detail: "cart-pdb", tone: "error"},
		// The count is in the words that are never cut; a long name gives way, not the count.
		"localData": {value: "1 Pod stops it if kept", detail: "cache-0", tone: "error"},
		"unowned":   {value: "1 Pod stops it if kept", detail: "debug-x", tone: "error"},
	}, drainFacts(t, client))
}

func TestDrainStateNamesOnePodAndCountsTheRestAndSaysNoneWhereThereIsNone(t *testing.T) {
	client := fake.NewClientset(nodePod("lone-1", ""), nodePod("lone-2", ""), nodePod("lone-3", ""))

	assert.Equal(t, map[string]said{
		"evicted":   {value: "3 Pods", detail: "if nothing stops it"},
		"stays":     {value: "None"},
		"budgets":   {value: "None"},
		"localData": {value: "None"},
		"unowned":   {value: "3 Pods stop it if kept", detail: "lone-1 +2", tone: "error"},
	}, drainFacts(t, client))
}

func TestDrainStateSaysNotKnownForBudgetsItMayNotRead(t *testing.T) {
	client := fake.NewClientset(nodePod("web-1", "ReplicaSet"))
	client.PrependReactor("list", "poddisruptionbudgets", func(ktesting.Action) (bool, runtime.Object, error) {
		return true, nil, errors.New("forbidden")
	})

	// A line that could not be read is unknown, and never a value of none.
	assert.Equal(t, said{unknown: true}, drainFacts(t, client)["budgets"])
}

func TestDrainStateCountsThePodsBeyondWhatABudgetAllows(t *testing.T) {
	// One of the three Pods of a budget that allows one disruption goes; the other two wait. A Pod that two budgets cover is evicted by nobody, whatever they allow.
	client := fake.NewClientset(
		nodePod("cart-1", "ReplicaSet"), nodePod("cart-2", "ReplicaSet"), nodePod("cart-3", "ReplicaSet"),
		nodePod("web-1", "ReplicaSet"), nodePod("web-2", "ReplicaSet"),
		budget("cart-pdb", "cart", 1), budget("web-pdb", "web", 2),
	)
	facts := drainFacts(t, client)
	assert.Equal(t, said{value: "5 Pods"}, facts["evicted"])
	assert.Equal(t, said{value: "2 Pods wait unless forced", detail: "cart-pdb", tone: "error"}, facts["budgets"])

	client = fake.NewClientset(nodePod("web-1", "ReplicaSet"), budget("web-pdb", "web", 1), budget("other-pdb", "web", 1))
	assert.Equal(t, said{value: "1 Pod waits unless forced", detail: "other-pdb +1", tone: "error"}, drainFacts(t, client)["budgets"])
}

func TestDrainStateSaysWhatStaysWithoutADaemonSetPlainly(t *testing.T) {
	static := nodePod("etcd-1", "Node", func(p *corev1.Pod) { p.Annotations = map[string]string{corev1.MirrorPodAnnotationKey: "m"} })
	assert.Equal(t, said{value: "1 Pod", detail: "1 static"}, drainFacts(t, fake.NewClientset(static))["stays"])
}
