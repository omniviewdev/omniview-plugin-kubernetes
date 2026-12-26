package manifests

import (
	"maps"
	"testing"
)

func TestThePodHasABoundOnlyWhereEveryRunningContainerSaysIt(t *testing.T) {
	container := func(restart, cpu, memory string) any {
		return map[string]any{"restartPolicy": restart, "resources": map[string]any{"limits": map[string]any{"cpu": cpu, "memory": memory}}}
	}
	for name, c := range map[string]struct {
		spec map[string]any
		want map[string]float64
	}{
		"both":           {map[string]any{"containers": []any{container("", "250m", "128Mi"), container("", "1", "128Mi")}}, map[string]float64{"cpu": 1.25, "memory": 256 << 20}},
		"one has none":   {map[string]any{"containers": []any{container("", "250m", "128Mi"), container("", "", "128Mi")}}, map[string]float64{"memory": 256 << 20}},
		"0 is no limit":  {map[string]any{"containers": []any{container("", "0", "128Mi")}}, map[string]float64{"memory": 128 << 20}},
		"a sidecar":      {map[string]any{"containers": []any{container("", "1", "")}, "initContainers": []any{container("Always", "1", ""), container("", "8", "")}}, map[string]float64{"cpu": 2}},
		"the Pod itself": {map[string]any{"resources": map[string]any{"limits": map[string]any{"cpu": "3"}}, "containers": []any{container("", "", "")}}, map[string]float64{"cpu": 3}},
		"no answer":      {map[string]any{}, map[string]float64{}},
	} {
		if got := boundsOf(map[string]any{"spec": c.spec}, "limits"); !maps.Equal(got, c.want) {
			t.Errorf("%s: %v, want %v", name, got, c.want)
		}
	}
}
