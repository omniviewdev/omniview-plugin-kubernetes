package facts

import (
	"maps"
	"testing"
)

// What may break later, as the facts say it: "" where there is no fact, "?" where there is one that does not say.
func TestWhatWillBreak(t *testing.T) {
	const unknown = "?"
	said := func(group, resourceName, kind, name, key string, object_ map[string]any) string {
		fact, present := derive(t, group, resourceName, kind, object(t, object_)).Facts[name]
		switch {
		case !present:
			return ""
		case fact.StringMap[key] == "":
			return unknown
		}
		return fact.StringMap[key]
	}

	quota := func(hard, used map[string]any) map[string]any {
		return map[string]any{"apiVersion": "v1", "kind": "ResourceQuota", "metadata": map[string]any{"name": "q", "namespace": "shop"}, "status": map[string]any{"hard": hard, "used": used}}
	}
	for _, row := range []struct {
		name       string
		hard, used map[string]any
		want       string
	}{
		{"room left", map[string]any{"pods": "10"}, map[string]any{"pods": "9"}, ""},
		{"at the limit", map[string]any{"pods": "10"}, map[string]any{"pods": "10"}, "pods"},
		{"over a limit that was lowered", map[string]any{"pods": "10"}, map[string]any{"pods": "12"}, "pods"},
		{"the same quantity in other words", map[string]any{"limits.memory": "1Gi", "requests.cpu": "2"}, map[string]any{"limits.memory": "1024Mi", "requests.cpu": "1999m"}, "limits.memory"},
		{"the first full one by name", map[string]any{"services": "1", "configmaps": "1", "pods": "9"}, map[string]any{"services": "1", "configmaps": "1", "pods": "1"}, "configmaps"},
		{"nothing may be made, on purpose", map[string]any{"services.loadbalancers": "0"}, map[string]any{"services.loadbalancers": "0"}, ""},
		{"not counted yet", map[string]any{"pods": "10"}, nil, ""},
		{"a limit no one can read", map[string]any{"pods": "lots"}, map[string]any{"pods": "1"}, unknown},
		{"a use no one can read", map[string]any{"pods": "10"}, map[string]any{"pods": "some"}, unknown},
		{"one unreadable, one full", map[string]any{"cpu": "lots", "pods": "1"}, map[string]any{"cpu": "1", "pods": "1"}, "pods"},
	} {
		t.Run("quota "+row.name, func(t *testing.T) {
			if got := said("", "resourcequotas", "ResourceQuota", QuotaFull, "resource", quota(row.hard, row.used)); got != row.want {
				t.Errorf("full %q, want %q", got, row.want)
			}
		})
	}

	definition := func(stored []any, versions ...any) map[string]any {
		return map[string]any{"apiVersion": "apiextensions.k8s.io/v1", "kind": "CustomResourceDefinition", "metadata": map[string]any{"name": "widgets.acme.example.com"},
			"spec": map[string]any{"versions": versions}, "status": map[string]any{"storedVersions": stored}}
	}
	version := func(name string, storage bool) any {
		return map[string]any{"name": name, "served": true, "storage": storage}
	}
	for _, row := range []struct {
		name   string
		object map[string]any
		want   string
	}{
		{"one version", definition([]any{"v1"}, version("v1", true)), ""},
		{"an old one is served and no longer stored", definition([]any{"v1"}, version("v1", true), version("v1beta1", false)), ""},
		{"objects from before", definition([]any{"v1beta1", "v1"}, version("v1", true), version("v1beta1", false)), "v1beta1"},
		{"a new one is served and not written yet", definition([]any{"v1beta1"}, version("v1", false), version("v1beta1", true)), ""},
		{"two old ones", definition([]any{"v1alpha1", "v1beta1", "v1"}, version("v1", true), version("v1beta1", false), version("v1alpha1", false)), "v1alpha1, v1beta1"},
		{"no list", definition(nil, version("v1", true)), unknown},
		{"none is written", definition([]any{"v1"}, version("v1", false)), unknown},
	} {
		t.Run("definition "+row.name, func(t *testing.T) {
			if got := said("apiextensions.k8s.io", "customresourcedefinitions", "CustomResourceDefinition", StoredOld, "versions", row.object); got != row.want {
				t.Errorf("stored %q, want %q", got, row.want)
			}
		})
	}

	budget := func(spec, status map[string]any, deleting bool) map[string]any {
		metadata := map[string]any{"name": "b", "namespace": "shop"}
		if deleting {
			metadata["deletionTimestamp"] = "2026-03-01T10:00:00Z"
		}
		return map[string]any{"apiVersion": "policy/v1", "kind": "PodDisruptionBudget", "metadata": metadata, "spec": spec, "status": status}
	}
	status := func(allowed, healthy, expected int) map[string]any {
		return map[string]any{"disruptionsAllowed": allowed, "currentHealthy": healthy, "expectedPods": expected}
	}
	for _, row := range []struct {
		name   string
		object map[string]any
		want   string
	}{
		{"it asks for every Pod", budget(map[string]any{"minAvailable": 3}, status(0, 3, 3), false), "minAvailable 3"},
		{"it lets none be away", budget(map[string]any{"maxUnavailable": 0}, status(0, 3, 3), false), "maxUnavailable 0"},
		{"in percent", budget(map[string]any{"minAvailable": "100%"}, status(0, 1, 1), false), "minAvailable 100%"},
		{"a Pod is down now", budget(map[string]any{"minAvailable": 3}, status(0, 2, 3), false), ""},
		{"one may go", budget(map[string]any{"minAvailable": 2}, status(1, 3, 3), false), ""},
		{"it covers no Pod", budget(map[string]any{"minAvailable": 1}, status(0, 0, 0), false), ""},
		{"it covers a Pod that no controller owns", budget(map[string]any{"maxUnavailable": 1}, status(0, 1, 0), false), "maxUnavailable 1"},
		{"not counted yet", budget(map[string]any{"minAvailable": 1}, nil, false), ""},
		{"being deleted", budget(map[string]any{"minAvailable": 3}, status(0, 3, 3), true), ""},
		// A Pod that was just evicted is listed here until the budget counts again, which every drain goes through.
		{"an eviction is being counted", budget(map[string]any{"minAvailable": 2}, map[string]any{"disruptionsAllowed": 0, "currentHealthy": 3, "expectedPods": 3,
			"disruptedPods": map[string]any{"web-1": "2026-03-01T10:00:00Z"}}, false), ""},
		// The cluster could not work the budget out: it allows nothing, so every eviction is refused, whatever it counted.
		{"it cannot be worked out", budget(map[string]any{"minAvailable": "50%"}, map[string]any{"disruptionsAllowed": 0, "currentHealthy": 0, "expectedPods": 0,
			"conditions": []any{map[string]any{"type": "DisruptionAllowed", "status": "False", "reason": "SyncFailed"}}}, false), "the cluster cannot work it out"},
		{"it allows nothing for its Pods that are down", budget(map[string]any{"minAvailable": 3}, map[string]any{"disruptionsAllowed": 0, "currentHealthy": 2, "expectedPods": 3,
			"conditions": []any{map[string]any{"type": "DisruptionAllowed", "status": "False", "reason": "InsufficientPods"}}}, false), ""},
	} {
		t.Run("budget "+row.name, func(t *testing.T) {
			if got := said("policy", "poddisruptionbudgets", "PodDisruptionBudget", BudgetBlocks, "rule", row.object); got != row.want {
				t.Errorf("blocks by %q, want %q", got, row.want)
			}
		})
	}

	// A budget counts from when it stopped allowing: its condition turned False.
	for _, row := range []struct {
		name, status, reason, since, want string
	}{
		{"it stopped allowing then", "False", "InsufficientPods", "2026-03-01T08:00:00Z", "2026-03-01T08:00:00Z"},
		{"the cluster stopped working it out then", "False", "SyncFailed", "2026-03-01T08:00:00Z", "2026-03-01T08:00:00Z"},
		{"its condition still says it allows", "True", "SufficientPods", "2026-03-01T08:00:00Z", unknown},
		{"since no one knows when", "False", "InsufficientPods", "", unknown},
	} {
		t.Run("budget since: "+row.name, func(t *testing.T) {
			condition := map[string]any{"type": "DisruptionAllowed", "status": row.status, "reason": row.reason}
			if row.since != "" {
				condition["lastTransitionTime"] = row.since
			}
			counted := status(0, 3, 3)
			counted["conditions"] = []any{condition}
			if got := said("policy", "poddisruptionbudgets", "PodDisruptionBudget", BudgetBlocks, "since", budget(map[string]any{"minAvailable": 3}, counted, false)); got != row.want {
				t.Errorf("since %q, want %q", got, row.want)
			}
		})
	}

	condition := func(kind, status, reason, since string) map[string]any {
		out := map[string]any{"type": kind, "status": status, "reason": reason}
		if since != "" {
			out["lastTransitionTime"] = since
		}
		return out
	}
	autoscaler := func(status map[string]any, conditions ...any) map[string]any {
		all := map[string]any{"conditions": conditions}
		maps.Copy(all, status)
		return map[string]any{"apiVersion": "autoscaling/v2", "kind": "HorizontalPodAutoscaler", "metadata": map[string]any{"name": "a", "namespace": "shop"},
			"spec": map[string]any{"maxReplicas": 5}, "status": all}
	}
	const early, late = "2026-03-01T08:00:00Z", "2026-03-01T09:00:00Z"
	limited := condition("ScalingLimited", "True", "TooManyReplicas", early)
	for _, row := range []struct {
		name   string
		object map[string]any
		want   string
	}{
		{"wants more", autoscaler(nil, limited), early},
		// The condition keeps the time it became True, at its minimum too: the autoscaler reached its maximum when it last scaled.
		{"rested at its minimum, then scaled to its maximum", autoscaler(map[string]any{"lastScaleTime": late}, limited), late},
		{"it rests at its minimum", autoscaler(nil, condition("ScalingLimited", "True", "TooFewReplicas", early)), ""},
		{"not limited", autoscaler(nil, condition("ScalingLimited", "False", "DesiredWithinRange", early)), ""},
		{"it does not scale at all", autoscaler(nil, limited, condition("ScalingActive", "False", "FailedGetResourceMetric", early)), ""},
		{"its target cannot be read", autoscaler(nil, limited, condition("AbleToScale", "False", "FailedGetScale", early)), ""},
		{"since no one knows when", autoscaler(nil, condition("ScalingLimited", "True", "TooManyReplicas", "")), unknown},
	} {
		t.Run("autoscaler "+row.name, func(t *testing.T) {
			if got := said("autoscaling", "horizontalpodautoscalers", "HorizontalPodAutoscaler", AutoscalerAtLimit, "since", row.object); got != row.want {
				t.Errorf("since %q, want %q", got, row.want)
			}
		})
	}
}
