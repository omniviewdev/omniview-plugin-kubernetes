package operate

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"helm.sh/helm/v4/pkg/release/common"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
)

const oldService = "---\napiVersion: v1\nkind: Service\nmetadata: {name: old}\nspec: {ports: [{port: 80}]}\n"

func theirIngress(service string) map[string]any {
	return map[string]any{
		"apiVersion": "networking.k8s.io/v1", "kind": "Ingress", "metadata": map[string]any{"name": "edge", "namespace": shop.Namespace, "annotations": map[string]any{releaseName: "gateway", releaseNamespace: "edge"}},
		"spec": map[string]any{"defaultBackend": map[string]any{"service": map[string]any{"name": service}}},
	}
}

func affectedLab(t *testing.T) lab {
	l := lab{newAPI(t), New()}
	l.record(1, common.StatusSuperseded, deployment("web:1", "web", 2)+configMap("a", "red"))
	current := deployment("web:2", "web", 2) + configMap("a", "blue") + oldService
	l.record(2, common.StatusDeployed, current)
	l.install(current)
	edge := theirIngress("old")
	l.api.mu.Lock()
	l.objects["/apis/networking.k8s.io/v1/namespaces/"+shop.Namespace+"/ingresses/edge"] = edge
	l.api.mu.Unlock()
	l.reset()
	return l
}

func (l lab) affected(plan map[string]any) string {
	l.t.Helper()
	defer l.onlyAsks()()
	answer, err := l.Affected(l.t.Context(), l.api, shop, plan["plan"].(string))
	if err != nil {
		l.t.Fatal(err)
	}
	text := printed(answer)
	if strings.Contains(text, "canary") || strings.Contains(text, "PRIVATE") {
		l.t.Errorf("a value is told: %s", text)
	}
	return text
}

func says(t *testing.T, text string, parts ...string) {
	t.Helper()
	for _, part := range parts {
		if !strings.Contains(text, part) {
			t.Errorf("%s is missing: %s", part, text)
		}
	}
}

func TestARollbackAndAnUninstallSayWhatTheyTouch(t *testing.T) {
	l := affectedLab(t)
	lost := `"kind":"target","object":{"apiVersion":"networking.k8s.io/v1","claimedBy":"edge/gateway","kind":"Ingress","name":"edge"`
	back := l.affected(l.planned(options()))
	says(t, back, `"totals":{"restart":2,"target":1}`, lost, `"unread":[]`)
	away := l.affected(l.plansAway(awayOptions()))
	says(t, away, `"totals":{"stop":2,"target":1}`, lost)
}

// The plan is the same whether or not somebody asked, and says nothing of it.
func TestWhatAPlanTouchesIsNoPartOfIt(t *testing.T) {
	l := newUpgradeLab(t, nil)
	first := l.plans(upgradeOptions(), ofRepository(""))
	says(t, l.affected(first), `"effects":[]`)
	l.api.mu.Lock()
	l.objects["/apis/networking.k8s.io/v1/namespaces/"+shop.Namespace+"/ingresses/edge"] = theirIngress("old")
	l.api.mu.Unlock()
	second := l.plans(upgradeOptions(), ofRepository(""))
	expect(t, second["basis"], first["basis"])
	for _, name := range []string{"effects", "affected", "followers"} {
		if _, ok := second[name]; ok {
			t.Errorf("the plan has %s", name)
		}
	}
}

func TestARefusedOrLargeListIsNotNothing(t *testing.T) {
	l := affectedLab(t)
	plan := l.planned(options())
	l.on = func(w http.ResponseWriter, r *http.Request, it call) bool {
		switch {
		case it.verb == "list" && it.resource == "ingresses":
			answer(w, 403, problem(403, "Forbidden", "PRIVATE"))
			return true
		case it.verb == "list" && it.resource == "deployments":
			if r.URL.Query().Get("limit") != "500" {
				t.Errorf("a list without an end: %s", r.URL)
			}
			answer(w, 200, map[string]any{"kind": "DeploymentList", "apiVersion": "apps/v1", "metadata": map[string]any{"continue": "more"}, "items": []any{}})
			return true
		case it.verb == "list" && it.resource == "statefulsets":
			answer(w, 500, problem(500, "InternalError", "PRIVATE"))
			return true
		}
		return false
	}
	says(t, l.affected(plan),
		`{"kind":"Ingress","namespace":"shop","needs":"list ingresses.networking.k8s.io in shop","state":"denied"}`,
		`{"kind":"Deployment","namespace":"shop","reason":"There are more than 500.","state":"unknown"}`,
		`{"kind":"StatefulSet","namespace":"shop","reason":"The cluster gave no usable answer.","state":"unknown"}`,
	)
}

func TestAPlanThatNobodyHoldsTouchesNothing(t *testing.T) {
	l := affectedLab(t)
	plan := l.planned(options())
	for _, id := range []string{"", "another"} {
		if _, err := l.Affected(t.Context(), l.api, shop, id); err == nil || !strings.Contains(err.Error(), "Plan again") {
			t.Errorf("%q: %v", id, err)
		}
	}
	if _, err := l.Affected(t.Context(), l.api, Key{Namespace: "another", Name: shop.Name}, plan["plan"].(string)); err == nil {
		t.Error("another release reads the plan")
	}
	for range maxPlans {
		l.planned(options())
	}
	if len(l.Operations.touches) != maxPlans {
		t.Errorf("%d are held", len(l.Operations.touches))
	}
}

// A watch that a page holds answers without a list, and a cluster that is silent ends the question in time.
func TestTheListsAreHeldOrEnd(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		from, err := kubetest.Connect(kubetest.InMemory(t).Config)
		if err != nil {
			t.Fatal(err)
		}
		q := cluster.Query{Kind: cluster.Kind{Group: "networking.k8s.io", Resource: "ingresses"}, Namespace: "shop"}
		_, leave := from.Share(q, &unstructured.Unstructured{Object: theirIngress("old")})
		defer leave()
		if got := users(t.Context(), from, nil, q); len(got.Objects) != 1 || got.Unread != "" { // Without a client a list would panic.
			t.Errorf("%+v", got)
		}
	})
}

func TestAClosedPageEndsTheQuestion(t *testing.T) {
	l := affectedLab(t)
	plan := l.planned(options())
	ctx, leave := context.WithCancel(t.Context())
	defer leave()
	l.on = func(_ http.ResponseWriter, r *http.Request, it call) bool {
		if it.verb == "list" {
			leave()
			<-r.Context().Done()
			return true
		}
		return false
	}
	began := time.Now()
	if _, err := l.Affected(ctx, l.api, shop, plan["plan"].(string)); err == nil {
		t.Error("an answer after the end")
	}
	if took := time.Since(began); took > affectedWithin {
		t.Errorf("it took %s", took)
	}
}
