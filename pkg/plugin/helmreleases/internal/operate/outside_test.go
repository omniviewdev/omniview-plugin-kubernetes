package operate

import (
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"helm.sh/helm/v4/pkg/release/common"
)

func (l lab) writers(revision int) string {
	l.t.Helper()
	answer, err := l.Outside(l.t.Context(), l.api, shop, revision, "")
	if err != nil {
		l.t.Fatal(err)
	}
	if text := printed(answer); strings.Contains(text, "canary") || strings.Contains(text, "PRIVATE") {
		l.t.Errorf("a value is told: %s", text)
	}
	if wrote := l.wrote(); len(wrote) != 0 {
		l.t.Errorf("a read writes: %v", wrote)
	}
	if stored := answer["stored"].([]any); len(stored) != 1 || stored[0].(map[string]any)["revision"] != int64(revision) || stored[0].(map[string]any)["at"] == "" {
		l.t.Errorf("when the records were stored: %v", stored)
	}
	var out []string
	for _, it := range answer["writes"].([]any) {
		one := it.(map[string]any)
		at, _ := one["at"].(string)
		if one["cluster"] == true {
			one["by"] = "Cluster " + one["by"].(string)
		}
		out = append(out, strings.TrimSpace(fmt.Sprint(one["kind"], "/", one["name"], " ", one["by"], " ", one["fields"], " ", at)))
	}
	if n := answer["unread"].(int64); n != 0 {
		out = append(out, fmt.Sprint(n, " unread ", answer["needs"]))
	}
	if n := answer["missing"].(int64); n != 0 {
		out = append(out, fmt.Sprint(n, " missing"))
	}
	return strings.Join(out, "; ")
}

func TestWhoWroteBesideHelm(t *testing.T) {
	const web = "/apis/apps/v1/namespaces/shop/deployments/web"
	manifest := deployment("nginx:1", "web", 2) + configMap("a", "blue") + "---\napiVersion: v1\nkind: Secret\nmetadata: {name: login}\ndata: {password: Y2FuYXJ5}\n"
	data := func(name string) map[string]any {
		return map[string]any{"f:data": map[string]any{"f:" + name: map[string]any{}}}
	}
	spec := func(fields map[string]any) map[string]any { return map[string]any{"f:spec": fields} }
	none := map[string]any{}
	for name, c := range map[string]struct {
		change func(lab)
		want   string
	}{
		"nobody": {func(l lab) { l.put(objectsAt+"a", func(o map[string]any) { wroteBy(o, "helm", data("color")) }) }, ""},
		"a person, and what they wrote": {func(l lab) {
			l.put(objectsAt+"a", func(o map[string]any) { wroteBy(o, "helm", data("size")); wroteBy(o, "kubectl-patch", data("color")) })
		}, "ConfigMap/a kubectl-patch [data.color] 2026-12-22T10:00:00Z"},
		"the state and the marks of a controller": {func(l lab) {
			l.put(web, func(o map[string]any) {
				wroteBy(o, "kube-controller-manager", map[string]any{"f:status": map[string]any{"f:replicas": none}, "f:metadata": map[string]any{"f:annotations": map[string]any{".": none, "f:deployment.kubernetes.io/revision": none}}})
			})
		}, ""},
		"a restart, and a number of Pods": {func(l lab) {
			l.put(web, func(o map[string]any) {
				wroteBy(o, "kubectl-rollout", spec(map[string]any{"f:template": map[string]any{"f:metadata": map[string]any{"f:annotations": map[string]any{"f:kubectl.kubernetes.io/restartedAt": none}}}}))
				wroteBy(o, "kubectl", spec(map[string]any{"f:replicas": none}))
			})
		}, "Deployment/web kubectl [spec.replicas] 2026-12-22T10:00:00Z; Deployment/web kubectl-rollout [spec.template.metadata.annotations[kubectl.kubernetes.io/restartedAt]] 2026-12-21T10:00:00Z"},
		"an item of a list": {func(l lab) {
			l.put(web, func(o map[string]any) {
				wroteBy(o, "kubectl-set", spec(map[string]any{"f:template": map[string]any{"f:spec": map[string]any{"f:containers": map[string]any{`k:{"name":"web"}`: map[string]any{".": none, "f:image": none}}}}}))
			})
		}, "Deployment/web kubectl-set [spec.template.spec.containers[web].image] 2026-12-21T10:00:00Z"},
		"a value of a set is no name": {func(l lab) {
			l.put(objectsAt+"a", func(o map[string]any) {
				metadataOf(o)["finalizers"] = []any{"canary"}
				wroteBy(o, "job", map[string]any{"f:metadata": map[string]any{"f:finalizers": map[string]any{".": none, `v:"canary"`: none}}})
			})
		}, "ConfigMap/a job [metadata.finalizers] 2026-12-21T10:00:00Z"},
		"a time that cannot be": {func(l lab) {
			l.put(objectsAt+"a", func(o map[string]any) {
				metadataOf(o)["creationTimestamp"] = "2026-12-21T12:00:00Z"
				wroteBy(o, "early", data("color"))
				metadataOf(o)["managedFields"].([]any)[0].(map[string]any)["time"] = "2026-12-20T00:00:00Z"
				wroteBy(o, "late", data("color"))
				metadataOf(o)["managedFields"].([]any)[1].(map[string]any)["time"] = "2999-01-01T00:00:00Z"
			})
		}, "ConfigMap/a early [data.color]; ConfigMap/a late [data.color]"},
		"an edit in Omniview, and a restart": {func(l lab) {
			l.put(objectsAt+"a", func(o map[string]any) { wroteBy(o, "omniview", data("color")) })
			l.put(web, func(o map[string]any) { wroteBy(o, "omniview-kubernetes", spec(map[string]any{"f:paused": none})) })
		}, "ConfigMap/a omniview [data.color] 2026-12-21T10:00:00Z; Deployment/web omniview-kubernetes [spec.paused] 2026-12-21T10:00:00Z"},
		"a script with helm in its name": {func(l lab) {
			l.put(objectsAt+"a", func(o map[string]any) {
				wroteBy(o, "fix-helm-values.sh", data("color"))
				wroteBy(o, "helm-controller", data("size"))
			})
		}, "ConfigMap/a fix-helm-values.sh [data.color] 2026-12-21T10:00:00Z"},
		"the cluster, and a person beside an autoscaler": {func(l lab) {
			l.put("/apis/autoscaling/v2/namespaces/shop/horizontalpodautoscalers/web", func(o map[string]any) {
				o["spec"] = map[string]any{"scaleTargetRef": map[string]any{"apiVersion": "apps/v1", "kind": "Deployment", "name": "web"}, "maxReplicas": 9}
			})
			l.put(web, func(o map[string]any) {
				wroteBy(o, "kube-controller-manager", spec(map[string]any{"f:replicas": none}))
				wroteBy(o, "kubectl", spec(map[string]any{"f:replicas": none}))
			})
		}, "Deployment/web kubectl [spec.replicas] 2026-12-22T10:00:00Z; Deployment/web Cluster kube-controller-manager [spec.replicas] 2026-12-21T10:00:00Z"},
		"an object that somebody deleted": {func(l lab) { l.erase(objectsAt + "a") }, "1 missing"},
		"an object that nobody may read": {func(l lab) {
			l.hides("secrets", "login")
		}, "1 unread [get secrets in shop]"},
	} {
		t.Run(name, func(t *testing.T) {
			l := lab{newAPI(t), New()}
			l.record(1, common.StatusDeployed, manifest)
			l.install(manifest)
			c.change(l)
			l.reset()
			expect(t, l.writers(1), c.want)
		})
	}
}

func TestTheClockOfTheCluster(t *testing.T) {
	for ahead, want := range map[time.Duration]time.Duration{40 * time.Second: 40 * time.Second, -time.Hour: -time.Hour, time.Second: 0} {
		c := new(clock)
		c.hear(http.Header{"Date": {time.Now().Add(ahead).UTC().Format(http.TimeFormat)}})
		at := time.Now()
		if got := at.Sub(c.here(at)); (got - want).Abs() > time.Second {
			t.Errorf("a cluster %v ahead: %v", ahead, got)
		}
		c.hear(http.Header{})
		if got := at.Sub(c.here(at)); (got - want).Abs() > time.Second {
			t.Errorf("an answer without a time: %v", got)
		}
	}
}
