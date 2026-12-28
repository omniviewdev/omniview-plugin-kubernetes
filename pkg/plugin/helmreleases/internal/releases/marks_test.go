package releases

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

func managerOf(t *testing.T, live Live) string {
	t.Helper()
	health, _ := live.Object()["health"].(map[string]any)
	raw, err := json.Marshal(health["manager"])
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func TestWhoManagesAReleaseIsWhatItsOwnObjectsSay(t *testing.T) {
	const web, keys = "/apis/apps/v1/namespaces/payments/deployments/web", "/api/v1/namespaces/payments/configmaps/keys"
	flux := map[string]any{"helm.toolkit.fluxcd.io/name": "checkout", "helm.toolkit.fluxcd.io/namespace": "apps"}
	marked := func(name, group string, marks map[string]any) map[string]any {
		out := running(name)
		metadata := out["metadata"].(map[string]any)
		all, _ := metadata[group].(map[string]any)
		if all == nil {
			all = map[string]any{}
			metadata[group] = all
		}
		for k, v := range marks {
			all[k] = v
		}
		return out
	}
	others := marked("keys", "labels", flux)
	others["metadata"].(map[string]any)["annotations"] = map[string]any{"meta.helm.sh/release-name": "another", "meta.helm.sh/release-namespace": "shop"}
	ownKeys := marked("keys", "labels", flux)
	delete(ownKeys, "status")
	ownKeys["kind"], ownKeys["apiVersion"] = "ConfigMap", "v1"
	for name, c := range map[string]struct {
		objects map[string]map[string]any
		want    string
	}{
		"flux":               {map[string]map[string]any{web: marked("web", "labels", flux)}, `{"items":[{"kind":"HelmRelease","name":"checkout","namespace":"apps","objects":1,"tool":"flux"}],"more":0,"of":1}`},
		"argo":               {map[string]map[string]any{web: marked("web", "annotations", map[string]any{"argocd.argoproj.io/tracking-id": "shop:apps/Deployment:payments/web"})}, `{"items":[{"kind":"Application","name":"shop","objects":1,"tool":"argo"}],"more":0,"of":1}`},
		"both on one object": {map[string]map[string]any{web: marked("web", "labels", map[string]any{"helm.toolkit.fluxcd.io/name": "checkout", "argocd.argoproj.io/instance": "shop"})}, `{"items":[{"kind":"HelmRelease","name":"checkout","objects":1,"tool":"flux"},{"kind":"Application","name":"shop","objects":1,"tool":"argo"}],"more":0,"of":1}`},
		// A label on a ConfigMap says nothing of the workloads.
		"a stray label":    {map[string]map[string]any{web: running("web"), keys: ownKeys}, `{"items":[],"more":0,"of":1}`},
		"nobody":           {map[string]map[string]any{web: running("web")}, `{"items":[],"more":0,"of":1}`},
		"nothing was seen": {nil, `null`},
		"another release":  {map[string]map[string]any{web: running("web"), keys: others}, `{"items":[],"more":0,"of":1}`},
	} {
		t.Run(name, func(t *testing.T) {
			reader, server := liveServer(t, manifestOf("apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: web}", "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: keys}"))
			for path, object := range c.objects {
				server.Object(path, object)
			}
			live, err := reader.Live(t.Context(), "payments", "checkout")
			if err != nil {
				t.Fatal(err)
			}
			if got := managerOf(t, live); got != c.want {
				t.Errorf("%s", got)
			}
		})
	}
}

func TestARevisionKeepsTheClientThatMadeIt(t *testing.T) {
	entry := func(manager string, labels ...string) metav1.ManagedFieldsEntry {
		return metav1.ManagedFieldsEntry{Manager: manager, Operation: metav1.ManagedFieldsOperationUpdate, FieldsV1: metav1.NewFieldsV1(fmt.Sprintf(`{"f:metadata":{"f:labels":{%s}}}`, strings.Join(labels, ",")))}
	}
	first := stored(t, 1, nil)
	// The client of the second revision calls the first one superseded, and is the last that wrote it.
	first.ManagedFields = []metav1.ManagedFieldsEntry{entry("helm", `"f:owner":{}`, `"f:version":{}`), entry("helm-controller", `"f:status":{}`)}
	second := stored(t, 2, nil)
	second.ManagedFields = []metav1.ManagedFieldsEntry{{Manager: "broken", FieldsV1: metav1.NewFieldsV1(`[]`)}, {Manager: "empty"}, entry("helm-controller", `"f:version":{}`)}
	reader := serve(t, first, second, stored(t, 3, nil))
	detail, err := reader.Describe(t.Context(), "payments", "checkout")
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, item := range detail.Object()["history"].([]any) {
		by, _ := item.(map[string]any)["by"].(string)
		got = append(got, by)
	}
	if strings.Join(got, "|") != "|helm-controller|helm" {
		t.Errorf("%q", got)
	}
}
