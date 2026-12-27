package networker

import (
	"context"
	"testing"
	"time"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/tools/portforward"
)

// ---------------------------------------------------------------------------
// extractPodSelector
// ---------------------------------------------------------------------------

func TestExtractPodSelector_Service(t *testing.T) {
	data := map[string]any{
		"spec": map[string]any{
			"selector": map[string]any{
				"app": "frontend",
			},
		},
	}
	sel, err := extractPodSelector("k8s:/services", taggedFixture(data))
	if err != nil {
		t.Fatal(err)
	}
	if sel != "app=frontend" {
		t.Fatalf("got %v, want app=frontend", sel)
	}
}

func TestExtractPodSelector_ReplicationController(t *testing.T) {
	data := map[string]any{
		"spec": map[string]any{
			"selector": map[string]any{
				"tier": "backend",
			},
		},
	}
	sel, err := extractPodSelector("k8s:/replicationcontrollers", taggedFixture(data))
	if err != nil {
		t.Fatal(err)
	}
	if sel != "tier=backend" {
		t.Fatalf("got %v, want tier=backend", sel)
	}
}

func TestExtractPodSelector_Deployment(t *testing.T) {
	data := map[string]any{
		"spec": map[string]any{
			"selector": map[string]any{
				"matchLabels": map[string]any{
					"app": "api",
					"env": "prod",
				},
			},
		},
	}
	sel, err := extractPodSelector("k8s:apps/deployments", taggedFixture(data))
	if err != nil {
		t.Fatal(err)
	}
	if sel != "app=api,env=prod" {
		t.Fatalf("got %v, want app=api,env=prod", sel)
	}
}

func TestExtractPodSelector_AllMatchLabelsTypes(t *testing.T) {
	for _, key := range []string{
		"k8s:apps/replicasets",
		"k8s:apps/statefulsets",
		"k8s:apps/daemonsets",
		"k8s:batch/jobs",
	} {
		data := map[string]any{
			"spec": map[string]any{
				"selector": map[string]any{
					"matchLabels": map[string]any{"app": "x"},
				},
			},
		}
		sel, err := extractPodSelector(key, taggedFixture(data))
		if err != nil {
			t.Fatalf("%s: %v", key, err)
		}
		if sel != "app=x" {
			t.Fatalf("%s: got %v", key, sel)
		}
	}
}

func TestExtractPodSelector_WithExpressions(t *testing.T) {
	selector := map[string]any{"matchLabels": map[string]any{"app": "web"}, "matchExpressions": []any{
		map[string]any{"key": "track", "operator": "In", "values": []any{"canary"}},
		map[string]any{"key": "old", "operator": "DoesNotExist"},
	}}
	sel, err := extractPodSelector("k8s:apps/deployments", taggedFixture(map[string]any{"spec": map[string]any{"selector": selector}}))
	if err != nil || sel != "app=web,!old,track in (canary)" {
		t.Fatalf("got %q, %v", sel, err)
	}
}

func TestExtractPodSelector_RefusesOneThatFindsEveryPod(t *testing.T) {
	for key, selector := range map[string]any{
		"k8s:/services":        map[string]any{},
		"k8s:apps/deployments": map[string]any{"matchLabels": map[string]any{}},
		"k8s:batch/jobs":       map[string]any{"matchExpressions": []any{map[string]any{"key": "a", "operator": "Sometimes"}}},
	} {
		if sel, err := extractPodSelector(key, taggedFixture(map[string]any{"spec": map[string]any{"selector": selector}})); err == nil {
			t.Fatalf("%s: got %q", key, sel)
		}
	}
}

func TestExtractPodSelector_UnsupportedType(t *testing.T) {
	_, err := extractPodSelector("k8s:/configmaps", taggedFixture(map[string]any{
		"spec": map[string]any{},
	}))
	if err == nil {
		t.Fatal("expected error for unsupported type")
	}
}

func TestExtractPodSelector_NoSpec(t *testing.T) {
	_, err := extractPodSelector("k8s:/services", taggedFixture(map[string]any{}))
	if err == nil {
		t.Fatal("expected error for missing spec")
	}
}

func TestExtractPodSelector_NoSelector(t *testing.T) {
	_, err := extractPodSelector("k8s:/services", taggedFixture(map[string]any{
		"spec": map[string]any{},
	}))
	if err == nil {
		t.Fatal("expected error for missing selector")
	}
}

func TestExtractPodSelector_NoMatchLabels(t *testing.T) {
	_, err := extractPodSelector("k8s:apps/deployments", taggedFixture(map[string]any{
		"spec": map[string]any{
			"selector": map[string]any{},
		},
	}))
	if err == nil {
		t.Fatal("expected error for missing matchLabels")
	}
}

// ---------------------------------------------------------------------------
// resolveBackingPod
// ---------------------------------------------------------------------------

func makePod(name, namespace string, phase corev1.PodPhase, ready bool, created time.Time) *corev1.Pod {
	conditions := []corev1.PodCondition{}
	if ready {
		conditions = append(conditions, corev1.PodCondition{
			Type:   corev1.PodReady,
			Status: corev1.ConditionTrue,
		})
	}
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:              name,
			Namespace:         namespace,
			Labels:            map[string]string{"app": "test"},
			CreationTimestamp: metav1.NewTime(created),
		},
		Status: corev1.PodStatus{
			Phase:      phase,
			Conditions: conditions,
		},
	}
}

func TestResolveBackingPod_PrefersReadyPod(t *testing.T) {
	now := time.Now()
	cs := fake.NewSimpleClientset(
		makePod("not-ready", "default", corev1.PodRunning, false, now),
		makePod("ready-pod", "default", corev1.PodRunning, true, now.Add(-time.Minute)),
	)

	name, err := resolveBackingPod(context.Background(), cs, "default", "app=test")
	if err != nil {
		t.Fatal(err)
	}
	if name != "ready-pod" {
		t.Fatalf("got %q, want ready-pod", name)
	}
}

func TestResolveBackingPod_PrefersNewestAmongReady(t *testing.T) {
	now := time.Now()
	cs := fake.NewSimpleClientset(
		makePod("old-ready", "default", corev1.PodRunning, true, now.Add(-10*time.Minute)),
		makePod("new-ready", "default", corev1.PodRunning, true, now),
	)

	name, err := resolveBackingPod(context.Background(), cs, "default", "app=test")
	if err != nil {
		t.Fatal(err)
	}
	if name != "new-ready" {
		t.Fatalf("got %q, want new-ready", name)
	}
}

func TestResolveBackingPod_SkipsPendingAndFailed(t *testing.T) {
	now := time.Now()
	cs := fake.NewSimpleClientset(
		makePod("pending", "default", corev1.PodPending, false, now),
		makePod("failed", "default", corev1.PodFailed, false, now),
		makePod("running", "default", corev1.PodRunning, true, now),
	)

	name, err := resolveBackingPod(context.Background(), cs, "default", "app=test")
	if err != nil {
		t.Fatal(err)
	}
	if name != "running" {
		t.Fatalf("got %q, want running", name)
	}
}

func TestResolveBackingPod_SkipsSucceededPods(t *testing.T) {
	now := time.Now()
	cs := fake.NewSimpleClientset(
		makePod("completed", "default", corev1.PodSucceeded, false, now),
		makePod("alive", "default", corev1.PodRunning, true, now),
	)

	name, err := resolveBackingPod(context.Background(), cs, "default", "app=test")
	if err != nil {
		t.Fatal(err)
	}
	if name != "alive" {
		t.Fatalf("got %q, want alive", name)
	}
}

func TestResolveBackingPod_NoRunningPods(t *testing.T) {
	cs := fake.NewSimpleClientset(
		makePod("pending", "default", corev1.PodPending, false, time.Now()),
	)

	_, err := resolveBackingPod(context.Background(), cs, "default", "app=test")
	if err == nil {
		t.Fatal("expected error when no running pods exist")
	}
}

func TestResolveBackingPod_NoPods(t *testing.T) {
	cs := fake.NewSimpleClientset()

	_, err := resolveBackingPod(context.Background(), cs, "default", "app=test")
	if err == nil {
		t.Fatal("expected error when no pods exist")
	}
}

func TestResolveBackingPod_FallsBackToNotReady(t *testing.T) {
	now := time.Now()
	cs := fake.NewSimpleClientset(
		makePod("not-ready-1", "default", corev1.PodRunning, false, now.Add(-time.Minute)),
		makePod("not-ready-2", "default", corev1.PodRunning, false, now),
	)

	name, err := resolveBackingPod(context.Background(), cs, "default", "app=test")
	if err != nil {
		t.Fatal(err)
	}
	// Should pick newest not-ready pod.
	if name != "not-ready-2" {
		t.Fatalf("got %q, want not-ready-2", name)
	}
}

// ---------------------------------------------------------------------------
// resolveServiceTargetPort
// ---------------------------------------------------------------------------

func TestResolveServiceTargetPort_MapsToTargetPort(t *testing.T) {
	ports := []any{
		map[string]any{
			"port":       int(80),
			"targetPort": int(8080),
		},
	}
	got := resolveServiceTargetPort(fixtureValue(ports).List, 80).number
	if got != 8080 {
		t.Fatalf("got %d, want 8080", got)
	}
}

func TestResolveServiceTargetPort_NoMatchReturnsOriginal(t *testing.T) {
	ports := []any{
		map[string]any{
			"port":       int(443),
			"targetPort": int(8443),
		},
	}
	got := resolveServiceTargetPort(fixtureValue(ports).List, 80).number
	if got != 80 {
		t.Fatalf("got %d, want 80", got)
	}
}

func TestResolveServiceTargetPort_MissingTargetPortReturnsSamePort(t *testing.T) {
	ports := []any{
		map[string]any{
			"port": int(80),
		},
	}
	got := resolveServiceTargetPort(fixtureValue(ports).List, 80).number
	if got != 80 {
		t.Fatalf("got %d, want 80", got)
	}
}

func TestResolveServiceTargetPort_NamedTargetPortIsReturnedByName(t *testing.T) {
	ports := []any{
		map[string]any{
			"port":       int(80),
			"targetPort": "http",
		},
	}
	got := resolveServiceTargetPort(fixtureValue(ports).List, 80)
	if got != (containerPort{name: "http"}) {
		t.Fatalf("got %+v, want the name http and no number", got)
	}
}

func portsOf(containers ...corev1.Container) corev1.PodSpec {
	return corev1.PodSpec{Containers: containers}
}

func TestPortOnPod_NumberIsItsOwn(t *testing.T) {
	got, err := portOnPod(&corev1.Pod{}, containerPort{number: 8080})
	require.NoError(t, err)
	require.Equal(t, int32(8080), got)
}

func TestPortOnPod_NameIsLookedUpInAnyContainer(t *testing.T) {
	pod := &corev1.Pod{Spec: portsOf(
		corev1.Container{Name: "sidecar", Ports: []corev1.ContainerPort{{Name: "metrics", ContainerPort: 9100}}},
		corev1.Container{Name: "app", Ports: []corev1.ContainerPort{{Name: "http", ContainerPort: 8080}}},
	)}
	got, err := portOnPod(pod, containerPort{name: "http"})
	require.NoError(t, err)
	require.Equal(t, int32(8080), got)
}

func TestPortOnPod_NameOnlyMatchesTCP(t *testing.T) {
	pod := &corev1.Pod{Spec: portsOf(corev1.Container{Ports: []corev1.ContainerPort{
		{Name: "dns", ContainerPort: 5353, Protocol: corev1.ProtocolUDP},
		{Name: "dns", ContainerPort: 5354, Protocol: corev1.ProtocolTCP},
	}})}
	got, err := portOnPod(pod, containerPort{name: "dns"})
	require.NoError(t, err)
	require.Equal(t, int32(5354), got)

	udpOnly := &corev1.Pod{Spec: portsOf(corev1.Container{Ports: []corev1.ContainerPort{
		{Name: "dns", ContainerPort: 5353, Protocol: corev1.ProtocolUDP},
	}})}
	_, err = portOnPod(udpOnly, containerPort{name: "dns"})
	require.Error(t, err)
}

func TestPortOnPod_MissingNameIsAnErrorNotTheServicePort(t *testing.T) {
	pod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: "web-1"},
		Spec:       portsOf(corev1.Container{Ports: []corev1.ContainerPort{{Name: "http", ContainerPort: 8080}}}),
	}
	_, err := portOnPod(pod, containerPort{name: "admin", number: 80})
	require.Error(t, err)
	require.Equal(t, "NOT_FOUND", resourcev2.ErrorCode(err))
}

func namedPortPod(name, port string, number int32) *corev1.Pod {
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "ns"},
		Spec:       portsOf(corev1.Container{Ports: []corev1.ContainerPort{{Name: port, ContainerPort: number}}}),
	}
}

func TestResolvePodPort_ReadsTheNamedPortFromThePod(t *testing.T) {
	cs := fake.NewSimpleClientset(namedPortPod("web-1", "http", 8080))
	got, err := resolvePodPort(t.Context(), cs, "ns", "web-1", containerPort{name: "http"})
	require.NoError(t, err)
	require.Equal(t, int32(8080), got)
}

func TestResolvePodPort_NumberNeedsNoPod(t *testing.T) {
	got, err := resolvePodPort(t.Context(), fake.NewSimpleClientset(), "ns", "gone", containerPort{number: 8080})
	require.NoError(t, err)
	require.Equal(t, int32(8080), got)
}

// The reconnect loop looks the backing pod up again, and a pod that replaced the first may declare the name on another number.
func TestReconnectPort_FollowsThePodTheLoopResolves(t *testing.T) {
	cs := fake.NewSimpleClientset(namedPortPod("web-1", "http", 8080), namedPortPod("web-2", "http", 9090))
	target := containerPort{name: "http"}
	first, err := reconnectPort(t.Context(), cs, "ns", "web-1", target)
	require.NoError(t, err)
	second, err := reconnectPort(t.Context(), cs, "ns", "web-2", target)
	require.NoError(t, err)
	require.Equal(t, []int32{8080, 9090}, []int32{first, second})
}

func TestReconnectPort_APodThatIsGoneIsALostConnection(t *testing.T) {
	_, err := reconnectPort(t.Context(), fake.NewSimpleClientset(), "ns", "web-1", containerPort{name: "http"})
	require.ErrorIs(t, err, portforward.ErrLostConnectionToPod)
}

func TestReconnectPort_APodOfAnotherVersionWithoutTheNameIsTriedAgain(t *testing.T) {
	cs := fake.NewSimpleClientset(namedPortPod("web-1", "metrics", 9100))
	_, err := reconnectPort(t.Context(), cs, "ns", "web-1", containerPort{name: "http"})
	require.ErrorIs(t, err, portforward.ErrLostConnectionToPod, "the next pod of a rollout has it")
}

func TestResolveServiceTargetPort_MultiplePortEntries(t *testing.T) {
	ports := []any{
		map[string]any{
			"port":       int(80),
			"targetPort": int(8080),
		},
		map[string]any{
			"port":       int(443),
			"targetPort": int(8443),
		},
	}
	if got := resolveServiceTargetPort(fixtureValue(ports).List, 443).number; got != 8443 {
		t.Fatalf("got %d, want 8443", got)
	}
	if got := resolveServiceTargetPort(fixtureValue(ports).List, 80).number; got != 8080 {
		t.Fatalf("got %d, want 8080", got)
	}
}

func TestResolveServiceTargetPort_EmptyPorts(t *testing.T) {
	got := resolveServiceTargetPort(fixtureValue(nil).List, 80).number
	if got != 80 {
		t.Fatalf("got %d, want 80", got)
	}
}

func TestResolveServiceTargetPort_IntTargetPort(t *testing.T) {
	ports := []any{
		map[string]any{
			"port":       int(80),
			"targetPort": int(9090),
		},
	}
	got := resolveServiceTargetPort(fixtureValue(ports).List, 80).number
	if got != 9090 {
		t.Fatalf("got %d, want 9090", got)
	}
}

// ---------------------------------------------------------------------------
// toStringMap
// ---------------------------------------------------------------------------

func TestToStringMap_FiltersNonStrings(t *testing.T) {
	m := map[string]any{
		"app":     "web",
		"version": "v1",
		"count":   42,
		"flag":    true,
	}
	got := toStringMap(fixtureValue(m).Map)
	if len(got) != 2 {
		t.Fatalf("got %d entries, want 2", len(got))
	}
	if got["app"] != "web" || got["version"] != "v1" {
		t.Fatalf("got %v", got)
	}
}
