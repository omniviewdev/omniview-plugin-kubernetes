package facts

import (
	"encoding/json"
	"os"
	"slices"
	"strings"
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// serverChecks are the names of the checks that a real API server's warnings say a Pod fails at a level. A warning reads
// `would violate PodSecurity "restricted:latest": <check> (<why>), <check> (<why>)`, and reasons may hold brackets and commas of their own.
func serverChecks(warnings []string) []string {
	var names []string
	for _, warning := range warnings {
		body := warning[strings.Index(warning, `": `)+3:]
		depth, start := 0, 0
		for at, letter := range body {
			switch {
			case letter == '(':
				if depth == 0 {
					names = append(names, strings.TrimSpace(body[start:at]))
				}
				depth++
			case letter == ')':
				depth--
			case letter == ',' && depth == 0:
				start = at + 1
			}
		}
	}
	slices.Sort(names)
	return slices.Compact(names)
}

func deploymentOf(uid string, generation int, template map[string]any) map[string]any {
	return map[string]any{"apiVersion": "apps/v1", "kind": "Deployment", "metadata": map[string]any{"name": "a", "uid": uid, "generation": generation},
		"spec": map[string]any{"template": template}}
}

// The names that the standards' library gives for a template are those a real API server gave for a Pod of the same spec: the 60 Pods that the Pod's page is held
// to as well (ui/src/podspec/security.test.ts), so that the page and the check give one verdict.
func TestPodSecurityAsTheAPIServerNamesIt(t *testing.T) {
	data, err := os.ReadFile("../../../../ui/src/podspec/fixtures/oracle.json")
	if err != nil {
		t.Fatal(err)
	}
	var oracle struct {
		Pods []struct {
			Name   string
			Object map[string]any
			Warn   map[string]struct{ Warnings []string }
		}
	}
	if err := json.Unmarshal(data, &oracle); err != nil {
		t.Fatal(err)
	}
	judged := 0
	for _, pod := range oracle.Pods {
		if pod.Object == nil {
			continue
		}
		judged++
		t.Run(pod.Name, func(t *testing.T) {
			template := map[string]any{"metadata": pod.Object["metadata"], "spec": pod.Object["spec"]}
			fact := derive(t, "apps", "deployments", "Deployment", object(t, deploymentOf(pod.Name, 1, template))).Facts[PodSecurity].StringMap
			for _, level := range []string{"baseline", "restricted"} {
				var got []string
				if fact[level] != "" {
					got = strings.Split(fact[level], ", ")
				}
				if want := serverChecks(pod.Warn[level].Warnings); !slices.Equal(got, want) {
					t.Errorf("at %s %q, the server says %q", level, got, want)
				}
			}
		})
	}
	if judged < 60 {
		t.Fatalf("%d Pods of the oracle were judged", judged)
	}
}

// The library runs when a template changes, which the workload's generation tells, and never for a change of its status. What is kept goes with the connection.
func TestPodSecurityRunsOncePerGeneration(t *testing.T) {
	native := NewNative("apps", "deployments", "Deployment", testKinds())
	template := map[string]any{"spec": map[string]any{"containers": []any{map[string]any{"name": "c", "image": "i"}}}}
	read := func(uid string, generation, ready int) string {
		value := deploymentOf(uid, generation, template)
		value["status"] = map[string]any{"readyReplicas": ready}
		return resource.Derive[*unstructured.Unstructured](native.For("kubernetes", "cluster"), object(t, value)).Facts[PodSecurity].StringMap["restricted"]
	}
	runs := func() int64 { return native.standards.evaluated.Load() }

	first := read("a", 1, 0)
	if first == "" || runs() != 1 {
		t.Fatalf("first read: %q after %d runs", first, runs())
	}
	for ready := range 3 {
		if got := read("a", 1, ready); got != first {
			t.Fatalf("a status update reads %q, want %q", got, first)
		}
	}
	if runs() != 1 {
		t.Errorf("status updates ran the library: %d runs, want 1", runs())
	}
	if read("a", 2, 0); runs() != 2 {
		t.Errorf("a new generation: %d runs, want 2", runs())
	}
	if read("b", 2, 0); runs() != 3 {
		t.Errorf("another workload: %d runs, want 3", runs())
	}
	// An object that gives no generation is judged each time.
	read("c", 0, 0)
	if read("c", 0, 1); runs() != 5 {
		t.Errorf("without a generation: %d runs, want 5", runs())
	}
	native.Retire()
	read("a", 2, 0)
	if read("a", 2, 0); runs() != 7 || native.standards.size() != 0 {
		t.Errorf("after the connection stopped: %d runs and %d kept, want 7 and 0", runs(), native.standards.size())
	}
}

func TestPodSecurityKeepsNoMoreThanItsBound(t *testing.T) {
	cache := newStandardsCache()
	template := map[string]any{"spec": map[string]any{"containers": []any{}}}
	for i := range maxStandards + 10 {
		cache.of(map[string]any{"uid": strings.Repeat("u", 1+i%7) + string(rune(i)), "generation": int64(1)}, template, true)
	}
	if size := cache.size(); size > maxStandards {
		t.Errorf("%d kept, more than %d", size, maxStandards)
	}
}

func TestContainersWithoutAMemoryLimit(t *testing.T) {
	limited := map[string]any{"name": "a", "resources": map[string]any{"limits": map[string]any{"memory": "64Mi"}}}
	requested := map[string]any{"name": "b", "resources": map[string]any{"requests": map[string]any{"memory": "64Mi"}, "limits": map[string]any{"cpu": "1"}}}
	bare := map[string]any{"name": "c"}
	for _, row := range []struct {
		name string
		spec map[string]any
		want string
	}{
		{"every one", map[string]any{"containers": []any{limited}}, ""},
		{"two without", map[string]any{"containers": []any{limited, requested, bare}}, "b, c"},
		{"an init container is not a regular one", map[string]any{"containers": []any{limited}, "initContainers": []any{bare}}, ""},
		{"a sidecar runs as long as the Pod", map[string]any{"containers": []any{limited}, "initContainers": []any{map[string]any{"name": "proxy", "restartPolicy": "Always"}}}, "proxy"},
		{"a limit of nothing is none", map[string]any{"containers": []any{map[string]any{"name": "z", "resources": map[string]any{"limits": map[string]any{"memory": "0"}}}}}, "z"},
		{"a limit on the Pod holds them all", map[string]any{"containers": []any{bare}, "resources": map[string]any{"limits": map[string]any{"memory": "1Gi"}}}, ""},
	} {
		t.Run(row.name, func(t *testing.T) {
			facts := derive(t, "apps", "deployments", "Deployment", object(t, deploymentOf("u", 1, map[string]any{"spec": row.spec}))).Facts
			if got := facts[NoMemoryLimit].StringMap["containers"]; got != row.want {
				t.Errorf("without a limit %q, want %q", got, row.want)
			}
		})
	}
}
