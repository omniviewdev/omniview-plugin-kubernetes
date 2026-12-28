package networker

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

func TestWhetherAWorkloadIsOver(t *testing.T) {
	object := func(uid string, conditions ...any) *unstructured.Unstructured {
		return &unstructured.Unstructured{Object: map[string]any{"metadata": map[string]any{"name": "web", "uid": uid},
			"spec": map[string]any{"selector": map[string]any{"app": "web", "matchLabels": map[string]any{"app": "web"}}}, "status": map[string]any{"conditions": conditions}}}
	}
	complete := map[string]any{"type": "Complete", "status": "True"}
	for name, c := range map[string]struct {
		key    string
		answer *unstructured.Unstructured
		err    error
		want   error
	}{
		"there":                  {"k8s:apps/deployments", object("one"), nil, nil},
		"deleted":                {"k8s:apps/deployments", nil, apierrors.NewNotFound(schema.GroupResource{Group: "apps", Resource: "deployments"}, "web"), errWorkloadDeleted},
		"a service deleted":      {"k8s:/services", nil, apierrors.NewNotFound(schema.GroupResource{Resource: "services"}, "web"), errWorkloadDeleted},
		"made anew":              {"k8s:apps/deployments", object("two"), nil, nil},
		"an answer of no object": {"k8s:apps/deployments", &unstructured.Unstructured{Object: map[string]any{"kind": "Status", "status": "Success"}}, nil, nil},
		"none for a job":         {"k8s:batch/jobs", &unstructured.Unstructured{Object: map[string]any{"kind": "Status", "status": "Success"}}, nil, nil},
		"another is not found":   {"k8s:apps/deployments", nil, apierrors.NewNotFound(schema.GroupResource{Group: "management.example.com", Resource: "clusters"}, "web"), nil},
		"one of another group":   {"k8s:apps/deployments", nil, apierrors.NewNotFound(schema.GroupResource{Group: "example.com", Resource: "deployments"}, "web"), nil},
		"it may not be read":     {"k8s:apps/deployments", nil, apierrors.NewForbidden(schema.GroupResource{Group: "apps", Resource: "deployments"}, "web", errors.New("no")), nil},
		"the cluster is away":    {"k8s:apps/deployments", nil, errors.New("connection refused"), nil},
		"a job that is complete": {"k8s:batch/jobs", object("one", complete), nil, errJobFinished},
		"a job that failed":      {"k8s:batch/jobs", object("one", map[string]any{"type": "Failed", "status": "True"}), nil, errJobFinished},
		"a job that runs":        {"k8s:batch/jobs", object("one", map[string]any{"type": "Failed", "status": "False"}), nil, nil},
		"no job":                 {"k8s:apps/deployments", object("one", complete), nil, nil},
	} {
		t.Run(name, func(t *testing.T) {
			client := dynamicfake.NewSimpleDynamicClient(runtime.NewScheme())
			client.PrependReactor("get", "*", func(k8stesting.Action) (bool, runtime.Object, error) {
				if c.answer == nil {
					return true, nil, c.err
				}
				return true, c.answer, nil
			})
			started := "app=web"
			w := workloadOf(client, c.key, "ns", "web", started, 80, nil)
			over, _ := w.read(t.Context())
			require.Equal(t, c.want, over)
			require.Equal(t, started, w.selector, "an answer without a selector leaves the one it had")
		})
	}
}

func TestAWorkloadIsFoundByTheSelectorItHasNow(t *testing.T) {
	for name, c := range map[string]struct {
		key      string
		selector any
		want     string
	}{
		"a job made anew":        {"k8s:batch/jobs", map[string]any{"matchLabels": map[string]any{"controller-uid": "two"}}, "controller-uid=two"},
		"a service":              {"k8s:/services", map[string]any{"app": "new"}, "app=new"},
		"none, which finds all":  {"k8s:/services", map[string]any{}, "app=web"},
		"no labels, neither one": {"k8s:apps/deployments", map[string]any{"matchLabels": map[string]any{}}, "app=web"},
	} {
		t.Run(name, func(t *testing.T) {
			client := dynamicfake.NewSimpleDynamicClient(runtime.NewScheme())
			client.PrependReactor("get", "*", func(k8stesting.Action) (bool, runtime.Object, error) {
				return true, &unstructured.Unstructured{Object: map[string]any{"metadata": map[string]any{"name": "web"}, "spec": map[string]any{"selector": c.selector}}}, nil
			})
			w := workloadOf(client, c.key, "ns", "web", "app=web", 80, nil)
			_, err := w.read(t.Context())
			require.NoError(t, err)
			require.Equal(t, c.want, w.selector)
		})
	}
}

func TestAForwardOfADeletedServiceEnds(t *testing.T) {
	c := newCluster(t, "one")
	result, address := c.forward(t, t.Context(), &WorkloadResourceForwarder{}, "k8s:/services", "web", map[string]any{"spec": map[string]any{"selector": map[string]any{"app": "web"}}})
	<-result.Ready
	require.Equal(t, "one", next(t, c.watched))
	c.delete("one")
	require.EqualError(t, drain(t, result.ErrCh), "Workload deleted")
	require.False(t, listens(address))
}

func TestReconnectEndsWithItsWorkload(t *testing.T) {
	clock := &fakeClock{now: time.Unix(1000, 0)}
	loop, _ := newTestLoop(clock, []tunnelStep{{err: lost()}})
	loop.resolve = func(context.Context) (string, error) { return "", errJobFinished }
	require.Equal(t, errJobFinished, loop.run(t.Context(), "pod-a"))
	require.Len(t, clock.Waits(), 1)
}

func TestAForwardFindsThePodsOfAServiceThatWasMadeAnewWithOtherLabels(t *testing.T) {
	c := newCluster(t, "one")
	result, address := c.forward(t, t.Context(), &WorkloadResourceForwarder{}, "k8s:/services", "web", map[string]any{"spec": map[string]any{"selector": map[string]any{"app": "web"}}})
	<-result.Ready
	require.Equal(t, "one", next(t, c.tunnels))
	require.Equal(t, "one", next(t, c.watched))
	other := livePod("two", "two", corev1.PodRunning)
	other.Labels = map[string]string{"app": "new"}
	c.mu.Lock()
	c.pods["two"], c.selector = other, map[string]string{"app": "new"}
	c.mu.Unlock()
	c.delete("one")
	require.Equal(t, "two", next(t, c.tunnels))
	require.Eventually(t, func() bool { return listens(address) }, 5*time.Second, 20*time.Millisecond)
}

func TestAForwardGoesOnToWhatAServiceSelectsNow(t *testing.T) {
	c := newCluster(t, "blue")
	result, _ := c.forward(t, t.Context(), &WorkloadResourceForwarder{}, "k8s:/services", "web", map[string]any{"spec": map[string]any{"selector": map[string]any{"app": "web"}}})
	<-result.Ready
	require.Equal(t, "blue", next(t, c.tunnels))
	require.Equal(t, "blue", next(t, c.watched))
	green := livePod("green", "green", corev1.PodRunning)
	green.Labels = map[string]string{"app": "web-green"}
	c.mu.Lock()
	c.pods["other-blue"], c.pods["green"] = livePod("other-blue", "other-blue", corev1.PodRunning), green
	c.selector = green.Labels
	c.mu.Unlock()
	c.delete("blue")
	require.Equal(t, "green", next(t, c.tunnels), "the old version still runs, and is not what the service is")
}

func TestThePodsAreNotListedAfterALoginThatFailed(t *testing.T) {
	objects := dynamicfake.NewSimpleDynamicClient(runtime.NewScheme())
	var answer error
	objects.PrependReactor("get", "*", func(k8stesting.Action) (bool, runtime.Object, error) { return true, nil, answer })
	pods := fake.NewClientset(livePod("web", "web", corev1.PodRunning))
	w := workloadOf(objects, "k8s:/services", "ns", "web", "app=web", 80, nil)

	answer = apierrors.NewUnauthorized("expired")
	_, err := w.pod(t.Context(), pods, "ns")
	require.True(t, apierrors.IsUnauthorized(err))
	require.Empty(t, pods.Actions(), "each request may run the login command")

	for _, answer = range []error{errors.New("connection refused"), apierrors.NewForbidden(schema.GroupResource{Resource: "services"}, "web", nil), apierrors.NewNotFound(schema.GroupResource{Resource: "services"}, "web")} {
		name, err := w.pod(t.Context(), pods, "ns")
		require.NoError(t, err, "%v", answer)
		require.Equal(t, "web", name, "a pod that runs is found by the labels it had")
	}
}

func TestAServiceThatSelectsNothingHasNoPod(t *testing.T) {
	service := &unstructured.Unstructured{Object: map[string]any{"metadata": map[string]any{"name": "web", "uid": "one"}, "spec": map[string]any{}}}
	objects := dynamicfake.NewSimpleDynamicClient(runtime.NewScheme())
	objects.PrependReactor("get", "*", func(k8stesting.Action) (bool, runtime.Object, error) { return true, service, nil })
	pods := fake.NewClientset(livePod("web", "web", corev1.PodRunning))
	w := workloadOf(objects, "k8s:/services", "ns", "web", "app=web", 80, nil)
	_, err := w.pod(t.Context(), pods, "ns")
	require.ErrorIs(t, err, errNoRunningPod, "it is waited for")
	require.Empty(t, pods.Actions(), "a list without a selector finds every pod")

	service.Object["spec"] = map[string]any{"selector": map[string]any{"app": "web"}}
	name, err := w.pod(t.Context(), pods, "ns")
	require.NoError(t, err)
	require.Equal(t, "web", name)
}

func TestAServiceIsForwardedToThePortItHasNow(t *testing.T) {
	ports := func(target any) map[string]any {
		return map[string]any{"selector": map[string]any{"app": "web"}, "ports": []any{map[string]any{"port": int64(80), "targetPort": target}}}
	}
	service := &unstructured.Unstructured{Object: map[string]any{"metadata": map[string]any{"name": "web", "uid": "one"}}}
	var failed error
	objects := dynamicfake.NewSimpleDynamicClient(runtime.NewScheme())
	objects.PrependReactor("get", "*", func(k8stesting.Action) (bool, runtime.Object, error) { return true, service, failed })
	pods := fake.NewClientset(livePod("web", "web", corev1.PodRunning))
	w := workloadOf(objects, "k8s:/services", "ns", "web", "app=web", 80, nil)
	for _, c := range []struct {
		target any
		failed error
		want   containerPort
	}{
		{int64(9090), nil, containerPort{number: 9090}},
		{"http", nil, containerPort{name: "http"}},
		{int64(1), errors.New("connection refused"), containerPort{name: "http"}},
	} {
		service.Object["spec"], failed = ports(c.target), c.failed
		_, err := w.pod(t.Context(), pods, "ns")
		require.NoError(t, err)
		require.Equal(t, c.want, w.target)
	}
}

func TestAForwardStaysOnThePortOfItsService(t *testing.T) {
	port := func(name string, number, target int64) map[string]any {
		entry := map[string]any{"port": number, "targetPort": target}
		if name != "" {
			entry["name"] = name
		}
		return entry
	}
	for name, c := range map[string]struct {
		before, after []any
		want          int32
	}{
		"dropped":                               {[]any{port("", 80, 8080)}, []any{port("", 81, 8080)}, 0},
		"dropped, with another left":            {[]any{port("http", 80, 8080), port("metrics", 9100, 9100)}, []any{port("metrics", 9100, 9100)}, 0},
		"renumbered under its name":             {[]any{port("http", 80, 8080)}, []any{port("http", 81, 8081)}, 8081},
		"renamed":                               {[]any{port("http", 80, 8080)}, []any{port("web", 80, 9090)}, 9090},
		"its number given to another":           {[]any{port("http", 80, 8080)}, []any{port("admin", 80, 1), port("http", 81, 8081)}, 8081},
		"asked for by a number it does not say": {[]any{port("http", 443, 8443)}, []any{port("http", 443, 8444)}, 80},
	} {
		t.Run(name, func(t *testing.T) {
			spec := func(ports []any) map[string]any {
				return map[string]any{"selector": map[string]any{"app": "web"}, "ports": ports}
			}
			service := &unstructured.Unstructured{Object: map[string]any{"metadata": map[string]any{"name": "web", "uid": "one"}, "spec": spec(c.after)}}
			objects := dynamicfake.NewSimpleDynamicClient(runtime.NewScheme())
			objects.PrependReactor("get", "*", func(k8stesting.Action) (bool, runtime.Object, error) { return true, service, nil })
			pods := fake.NewClientset(livePod("web", "web", corev1.PodRunning))
			w := workloadOf(objects, "k8s:/services", "ns", "web", "app=web", 80, taggedFixture(map[string]any{"spec": spec(c.before)}))
			_, err := w.pod(t.Context(), pods, "ns")
			if c.want == 0 {
				require.EqualError(t, err, "Port not in Service", "also while a pod runs")
				return
			}
			require.NoError(t, err)
			require.Equal(t, containerPort{number: c.want}, w.target)
		})
	}
}
