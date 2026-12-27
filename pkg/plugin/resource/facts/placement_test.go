package facts

import (
	"fmt"
	"slices"
	"strings"
	"testing"
)

// What another plugin's offer may ask of a Pod and a Service: where the Pod runs and as whom, its containers, and how the Service is reached inside the cluster.

func TestPodFactsSayWhereAPodRunsAsWhomAndItsContainers(t *testing.T) {
	pod := mixedPod()
	spec := pod["spec"].(map[string]any)
	spec["nodeName"], spec["serviceAccountName"] = "worker-1", "grafana"
	pod["metadata"].(map[string]any)["annotations"] = map[string]any{"kubectl.kubernetes.io/default-container": "sidecar"}

	facts := derive(t, "", "pods", "Pod", object(t, pod)).Facts

	for name, want := range map[string]string{"node": "worker-1", "serviceAccount": "grafana", "defaultContainer": "sidecar"} {
		if got, _ := factString(t, facts, name); got != want {
			t.Errorf("%s = %q; want %q", name, got, want)
		}
	}
	if got := facts["containers"].Strings; !slices.Equal(got, []string{"app", "sidecar"}) {
		t.Errorf("containers = %q; want the regular ones in the spec's order", got)
	}
}

// Absent is not empty: a condition on a fact that the object does not say never matches.
func TestPodFactsSayNothingThatThePodDoesNot(t *testing.T) {
	for _, annotation := range []string{"migrate", "debug", "other", "", strings.Repeat("x", 300)} {
		pod := mixedPod()
		pod["metadata"].(map[string]any)["annotations"] = map[string]any{"kubectl.kubernetes.io/default-container": annotation}
		facts := derive(t, "", "pods", "Pod", object(t, pod)).Facts
		for _, name := range []string{"node", "serviceAccount", "defaultContainer"} {
			if got, ok := facts[name]; ok {
				t.Errorf("annotation %.10q: %s = %+v; want no fact", annotation, name, got)
			}
		}
	}
}

// A list is never cut: a cut list says a different thing.
func TestPodFactsLeaveOutAContainerListTooLongToTell(t *testing.T) {
	containers := make([]any, 65)
	for i := range containers {
		containers[i] = map[string]any{"name": fmt.Sprintf("c%d", i), "image": "nginx"}
	}
	pod := mixedPod()
	pod["spec"].(map[string]any)["containers"] = containers

	if got, ok := derive(t, "", "pods", "Pod", object(t, pod)).Facts["containers"]; ok {
		t.Errorf("containers = %d names; want no fact", len(got.Strings))
	}
}

func TestServiceFactsSayItsTypeAndItsAddressInsideTheCluster(t *testing.T) {
	for _, c := range []struct {
		spec              map[string]any
		serviceType, addr string
	}{
		{map[string]any{"type": "ClusterIP", "clusterIP": "10.96.0.12", "clusterIPs": []any{"10.96.0.12", "fd00::12"}}, "ClusterIP", "10.96.0.12"},
		{map[string]any{"type": "ClusterIP", "clusterIP": "None"}, "ClusterIP", "None"},
		{map[string]any{"type": "ExternalName", "externalName": "db.example.com", "clusterIP": ""}, "ExternalName", ""},
		{map[string]any{"type": "LoadBalancer", "clusterIP": "10.96.0.13", "externalIPs": []any{"203.0.113.7"}}, "LoadBalancer", "10.96.0.13"},
	} {
		service := map[string]any{"apiVersion": "v1", "kind": "Service", "metadata": map[string]any{"name": "db", "namespace": "shop", "uid": "service-uid"}, "spec": c.spec}
		facts := derive(t, "", "services", "Service", object(t, service)).Facts

		if got, _ := factString(t, facts, "serviceType"); got != c.serviceType {
			t.Errorf("serviceType = %q; want %q", got, c.serviceType)
		}
		if got, ok := factString(t, facts, "clusterIP"); got != c.addr || ok != (c.addr != "") {
			t.Errorf("%s: clusterIP = %q, %v; want %q", c.serviceType, got, ok, c.addr)
		}
	}
}

// A sum of some containers' restarts is not the Pod's: it is said once every regular container has reported its own, and stays while one of them is made again, for its report stays.
func TestPodRestartsAreSaidOnlyOfAllItsContainers(t *testing.T) {
	said := func(statuses ...any) (float64, bool) {
		pod := mixedPod()
		pod["status"] = map[string]any{"phase": "Running", "containerStatuses": statuses}
		value, ok := derive(t, "", "pods", "Pod", object(t, pod)).Facts["restarts"]
		if !ok {
			return 0, false
		}
		return *value.Number, true
	}
	app := map[string]any{"name": "app", "ready": true, "restartCount": 2}
	sidecar := map[string]any{"name": "sidecar", "ready": false, "restartCount": 3, "state": map[string]any{"waiting": map[string]any{"reason": "ContainerCreating"}}}

	if got, ok := said(app); ok {
		t.Errorf("one of two: restarts = %v; want no fact", got)
	}
	if got, ok := said(app, sidecar); !ok || got != 5 {
		t.Errorf("both, one being made again: restarts = %v, %v; want 5", got, ok)
	}
}
