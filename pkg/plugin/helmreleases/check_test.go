package helmreleases

import (
	"fmt"
	"strings"
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/helmtest"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
)

const oneWeb = "apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: web}"

func putWeb(server *kubetest.Server, namespace string, ready int) {
	server.Object("/apis/apps/v1/namespaces/"+namespace+"/deployments/web", map[string]any{
		"apiVersion": "apps/v1", "kind": "Deployment",
		"metadata": map[string]any{"name": "web", "namespace": namespace, "uid": "web-" + namespace, "generation": 1, "annotations": map[string]any{"meta.helm.sh/release-name": "app", "meta.helm.sh/release-namespace": namespace}},
		"spec":     map[string]any{"replicas": 2},
		"status": map[string]any{"observedGeneration": 1, "replicas": 2, "updatedReplicas": 2, "readyReplicas": ready, "availableReplicas": ready, "conditions": []any{
			map[string]any{"type": "Progressing", "status": map[bool]string{true: "True", false: "False"}[ready == 2], "reason": map[bool]string{true: "NewReplicaSetAvailable", false: "ProgressDeadlineExceeded"}[ready == 2]},
		}},
	})
}

func clientOn(t *testing.T, server *kubetest.Server) *Client {
	t.Helper()
	from, err := helmtest.Connect(server.Config)
	if err != nil {
		t.Fatal(err)
	}
	return NewClient(from, NewOperations(), NewLoans())
}

func healthsOf(t *testing.T, c *Client) map[string]string {
	t.Helper()
	value, err := runAction(t.Context(), c, resource.ActionRequest{Action: healthAction, TypeTarget: &resource.TypeActionTarget{Scope: resource.QueryScope{{Dimension: "namespace", Match: resource.ScopeAny}, {Dimension: "name", Match: resource.ScopeAny}}}})
	if err != nil {
		t.Fatal(err)
	}
	native, err := resource.NativeFromValue(value)
	if err != nil {
		t.Fatal(err)
	}
	// Every test cluster answers, so nothing may be called silent, also not the Pods of the second round.
	if silent := native.(map[string]any)["silent"].([]any); len(silent) != 0 {
		t.Errorf("%v gave no answer", silent)
	}
	out := make(map[string]string)
	for _, item := range native.(map[string]any)["releases"].([]any) {
		row := item.(map[string]any)
		health := row["health"].(map[string]any)
		word := fmt.Sprint(health["state"])
		if value, ok := health["value"].(map[string]any); ok {
			word = fmt.Sprint(value["word"])
		} else if needs, ok := health["needs"]; ok {
			word += " " + fmt.Sprint(needs)
		}
		out[fmt.Sprintf("%s/%s", row["namespace"], row["name"])] = word
	}
	return out
}

// A page of many clusters asks for the health when a person presses. That is one list for each kind of workload, and
// Pods only where something is wrong. No watch is left, and none is opened.
func TestAHealthCheckReadsEachKindOnceAndFollowsNothing(t *testing.T) {
	server := kubetest.InMemory(t)
	everyKind(server)
	const healthy = 5
	for i := range healthy {
		namespace := fmt.Sprintf("team-%d", i)
		server.Put(helmtest.Release(namespace, "app", 1, "deployed", map[string]any{"manifest": oneWeb}))
		putWeb(server, namespace, 2)
	}
	server.Put(helmtest.Release("shop", "app", 1, "deployed", map[string]any{"manifest": oneWeb}), helmtest.Release("gone", "app", 1, "deployed", map[string]any{"manifest": oneWeb}))
	putWeb(server, "shop", 0)
	got := healthsOf(t, clientOn(t, server))
	if got["shop/app"] != "degraded" || got["gone/app"] != "missing" || got["team-0/app"] != "ready" || len(got) != healthy+2 {
		t.Errorf("%v", got)
	}
	counts, _ := server.Requests()
	if counts["list deployments"] != 1 || server.Watches() != 0 {
		t.Errorf("%v, %d watches", counts, server.Watches())
	}
	for what, count := range counts {
		if count > 1 && what != "list secrets metadata" {
			t.Errorf("%s: %d", what, count)
		}
	}
	t.Log(counts)
}

func TestAHealthCheckNamesTheRightThatIsMissing(t *testing.T) {
	server := kubetest.InMemory(t)
	everyKind(server)
	server.Deny = func(request string) bool { return strings.Contains(request, "deployments") }
	server.Put(helmtest.Release("shop", "app", 1, "deployed", map[string]any{"manifest": oneWeb}))
	// To read once needs no right to watch.
	if got := healthsOf(t, clientOn(t, server))["shop/app"]; got != "denied list deployments.apps" {
		t.Error(got)
	}
}

func TestAHealthCheckIsAboutTheType(t *testing.T) {
	if _, err := runAction(t.Context(), nil, resource.ActionRequest{Action: healthAction}); resource.ErrorCode(err) != "INVALID_REQUEST" {
		t.Error(err)
	}
}
