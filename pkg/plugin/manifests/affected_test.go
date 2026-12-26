package manifests

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

var apiVersions = map[string]string{
	"Deployment": "apps/v1", "StatefulSet": "apps/v1", "DaemonSet": "apps/v1", "CronJob": "batch/v1", "Job": "batch/v1", "Ingress": "networking.k8s.io/v1", "HorizontalPodAutoscaler": "autoscaling/v2",
}

// touch is an object as it was and as it will be. An empty text is one that is not there.
func touch(t *testing.T, kind, name, before, after string) Touched {
	version := apiVersions[kind]
	if version == "" {
		version = "v1"
	}
	o := Object{APIVersion: version, Kind: kind, Namespace: "shop", Name: name}
	return Touched{Object: o, ID: kind + "/" + name, Before: fieldsOf(t, before), After: fieldsOf(t, after), Changes: before != after, Sure: true}
}

func effectsIn(answer map[string]any) (out []string) {
	for _, item := range answer["effects"].([]any) {
		e := item.(map[string]any)
		object := e["object"].(map[string]any)
		text := fmt.Sprintf("%s %s/%s %v %s", e["kind"], object["kind"], object["name"], e["count"], e["field"])
		for _, more := range []string{"from", "to", "down", "least", "most", "named", "unsure"} {
			if v, ok := e[more]; ok {
				text += fmt.Sprintf(" %s=%v", more, v)
			}
		}
		out = append(out, text)
	}
	return out
}

func noOwner(o *unstructured.Unstructured) (string, string) {
	return Other, o.GetAnnotations()["of"]
}

const podOf = `"template":{"metadata":{"labels":{"app":"web"}},"spec":{"containers":[{"name":"app","image":"web:%s","envFrom":[{"configMapRef":{"name":"conf"}}]}]}}`

func webOf(image, more string) string {
	return `{"spec":{` + fmt.Sprintf(podOf, image) + more + `}}`
}

func TestARolloutIsReadFromItsRules(t *testing.T) {
	for name, c := range map[string]struct {
		kind, before, after string
		want                []string
	}{
		"the usual one keeps every Pod but a quarter": {"Deployment", webOf("1", `,"replicas":4`), webOf("2", `,"replicas":4`), []string{"restart Deployment/web 4 spec.template down=1"}},
		"one Pod gets its next one first":             {"Deployment", webOf("1", `,"replicas":1`), webOf("2", `,"replicas":1`), []string{"restart Deployment/web 1 spec.template down=0"}},
		"without a number there is one":               {"Deployment", webOf("1", ``), webOf("2", ``), []string{"restart Deployment/web 1 spec.template down=0"}},
		"all go at once": {"Deployment", webOf("1", `,"replicas":3`), webOf("2", `,"replicas":3,"strategy":{"type":"Recreate"}`),
			[]string{"spare Deployment/web 1 spec.strategy.type", "restart Deployment/web 3 spec.template down=3"}},
		"no room for another one": {"Deployment", webOf("1", `,"replicas":1`), webOf("2", `,"replicas":1,"strategy":{"rollingUpdate":{"maxUnavailable":0,"maxSurge":0}}`),
			[]string{"spare Deployment/web 1 spec.strategy.rollingUpdate", "restart Deployment/web 1 spec.template down=1"}},
		"a set of one":           {"StatefulSet", webOf("1", `,"replicas":1`), webOf("2", `,"replicas":1`), []string{"spare StatefulSet/web 1 spec.replicas", "restart StatefulSet/web 1 spec.template down=1"}},
		"a set from a number on": {"StatefulSet", webOf("1", `,"replicas":3`), webOf("2", `,"replicas":3,"updateStrategy":{"rollingUpdate":{"partition":2}}`), []string{"waits StatefulSet/web 2 spec.updateStrategy.rollingUpdate.partition", "restart StatefulSet/web 1 spec.template down=1"}},
		"one for each node":      {"DaemonSet", `{"status":{"desiredNumberScheduled":7},` + webOf("1", ``)[1:], webOf("2", ``), []string{"restart DaemonSet/web 7 spec.template"}},
		"only when Pods go":      {"DaemonSet", `{"status":{"desiredNumberScheduled":7},` + webOf("1", ``)[1:], webOf("2", `,"updateStrategy":{"type":"OnDelete"}`), []string{"waits DaemonSet/web 7 spec.updateStrategy.type"}},
		"paused":                 {"Deployment", webOf("1", `,"replicas":2`), webOf("2", `,"replicas":2,"paused":true`), []string{"waits Deployment/web 2 spec.paused"}},
		"with more of them":      {"Deployment", webOf("1", `,"replicas":2`), webOf("2", `,"replicas":3`), []string{"restart Deployment/web 2 spec.template from=2 to=3 down=0"}},
		"fewer":                  {"Deployment", webOf("1", `,"replicas":3`), webOf("1", `,"replicas":1`), []string{"stop Deployment/web 2 spec.replicas"}},
		"none":                   {"Deployment", webOf("1", `,"replicas":3`), webOf("2", `,"replicas":0`), []string{"stop Deployment/web 3 spec.replicas"}},
		"nothing ran":            {"Deployment", webOf("1", `,"replicas":0`), webOf("2", `,"replicas":0`), nil},
		"it comes":               {"Deployment", ``, webOf("2", ``), nil},
		"it goes":                {"Deployment", webOf("1", `,"replicas":3`), ``, []string{"stop Deployment/web 3 metadata.ownerReferences"}},
		"a set goes, its data not": {"StatefulSet", webOf("1", `,"replicas":2,"volumeClaimTemplates":[{"metadata":{"name":"data"}}]`), ``,
			[]string{"stop StatefulSet/web 2 metadata.ownerReferences", "kept StatefulSet/web 2 spec.volumeClaimTemplates"}},
		"a set goes with its data": {"StatefulSet", webOf("1", `,"persistentVolumeClaimRetentionPolicy":{"whenDeleted":"Delete"},"volumeClaimTemplates":[{"metadata":{"name":"data"}}]`), ``, []string{"stop StatefulSet/web 1 metadata.ownerReferences"}},
		"a schedule":               {"CronJob", `{"spec":{"jobTemplate":{"spec":` + webOf("1", ``)[8:] + `}}`, `{"spec":{"jobTemplate":{"spec":` + webOf("2", ``)[8:] + `}}`, nil},
	} {
		t.Run(name, func(t *testing.T) {
			answer := AffectsOf([]Touched{touch(t, c.kind, "web", c.before, c.after)}).Answer(nil, noOwner)
			if got := effectsIn(answer); !slices.Equal(got, c.want) {
				t.Errorf("%q, want %q", got, c.want)
			}
		})
	}
}

// One plan with all of it, and what others in the cluster feel.
func TestWhatAChangeTouches(t *testing.T) {
	const service = `{"spec":{"selector":{"app":"web"},"ports":[{"port":80}]}}`
	const ingress = `{"spec":{"rules":[{"host":"shop.test","http":{"paths":[{"path":"/canary","backend":{"service":{"name":"web"}}}]}}]}}`
	reader := func(ref string) string {
		return `{"spec":{"template":{"spec":{"containers":[{"name":"app","env":[{"name":"X","valueFrom":{"configMapKeyRef":{"name":"conf","key":"` + ref + `"}}}]}]}}}}`
	}
	a := AffectsOf([]Touched{
		touch(t, "Deployment", "web", webOf("1", `,"replicas":2`), webOf("2", `,"replicas":4`)),
		touch(t, "Deployment", "reader", reader("color"), reader("color")),
		touch(t, "Deployment", "calm", reader("other"), reader("other")),
		touch(t, "ConfigMap", "conf", `{"data":{"color":"canary","other":"same"}}`, `{"data":{"color":"canary-2","other":"same"}}`),
		touch(t, "Service", "web", service, service),
		touch(t, "Service", "old", `{"spec":{"ports":[{"port":80}]}}`, ``),
		touch(t, "Secret", "login", `{"data":{"p":"canary"}}`, ``),
		touch(t, "Ingress", "web", ingress, ingress),
		touch(t, "HorizontalPodAutoscaler", "web", ``, `{"spec":{"minReplicas":2,"maxReplicas":8,"scaleTargetRef":{"kind":"Deployment","name":"web"}}}`),
		{Object: Object{APIVersion: "v1", Kind: "ServiceAccount", Namespace: "shop", Name: "hidden"}, ID: "ServiceAccount/hidden", Unread: true},
	})
	queries := make([]string, len(a.Queries()))
	lists := map[string][]string{
		"ingresses.networking.k8s.io": {
			`{"metadata":{"name":"web"},"spec":{"defaultBackend":{"service":{"name":"old"}}}}`, // The change has it, and says what it will be.
			`{"metadata":{"name":"theirs","annotations":{"of":"edge/gateway"}},"spec":{"rules":[{},{"http":{"paths":[{"path":"/canary","backend":{"service":{"name":"old"}}},{"backend":{"service":{"name":"web"}}}]}}]}}`,
		},
		"deployments.apps": {
			`{"metadata":{"name":"stranger"},"spec":{"template":{"spec":{"containers":[{"name":"app","envFrom":[{"configMapRef":{"name":"conf"}},{"secretRef":{"name":"login"}}],"env":[{"name":"OLD_HOST","value":"old"},{"name":"PASSWORD","value":"canary"}]}]}}}}`,
			`{"metadata":{"name":"optional"},"spec":{"template":{"spec":{"containers":[{"name":"app","envFrom":[{"secretRef":{"name":"login","optional":true}}],"env":[{"name":"IMAGE_OF","value":"old:9"}]}]}}}}`,
		},
	}
	listed := make([]Listed, len(queries))
	for i, q := range a.Queries() {
		queries[i] = q.String()
		for _, text := range lists[q.String()] {
			listed[i].Objects = append(listed[i].Objects, unstructured.Unstructured{Object: fieldsOf(t, text)})
		}
		if q.String() == "cronjobs.batch" {
			listed[i].Needs = "list cronjobs.batch in shop"
		}
	}
	if want := []string{"cronjobs.batch", "daemonsets.apps", "deployments.apps", "horizontalpodautoscalers.autoscaling", "httproutes.gateway.networking.k8s.io", "ingresses.networking.k8s.io", "services", "statefulsets.apps"}; !slices.Equal(queries, want) {
		t.Errorf("asks for %q", queries)
	}
	answer := a.Answer(listed, noOwner)
	if got, want := effectsIn(answer), []string{
		"target Deployment/stranger 1 containers[app].envFrom", "target Ingress/theirs 1 spec.rules[1]",
		"old Deployment/optional 1 containers[app].envFrom", "old Deployment/reader 1 containers[app].env[X]", "old Deployment/stranger 1 containers[app].envFrom",
		"restart Deployment/web 2 spec.template from=2 to=4 down=1", "scale Deployment/web 1 spec.scaleTargetRef least=2 most=8",
	}; !slices.Equal(got, want) {
		t.Errorf("%s", strings.Join(got, "\n"))
	}
	raw, _ := json.Marshal(answer)
	for _, want := range []string{
		`"totals":{"old":3,"restart":2,"scale":1,"target":2}`, `"by":["Service/old"]`, `"by":["Secret/login","Service/old"]`, `"claimedBy":"edge/gateway"`, `"unreadObjects":["ServiceAccount/hidden"]`,
		`"unread":[{"kind":"CronJob","namespace":"shop","needs":"list cronjobs.batch in shop","state":"denied"}]`,
		`{"field":"spec.selector","object":{"apiVersion":"v1","id":"Service/web","kind":"Service","name":"web","namespace":"shop"},"of":"Deployment/web"}`,
		`"field":"spec.rules[0]","object":{"apiVersion":"networking.k8s.io/v1","id":"Ingress/web"`, `"field":"spec.rules[1]","object":{"apiVersion":"networking.k8s.io/v1","claimedBy":"edge/gateway"`,
	} {
		if !strings.Contains(string(raw), want) {
			t.Errorf("%s is missing: %s", want, raw)
		}
	}
	if strings.Contains(string(raw), "canary") {
		t.Errorf("a value is told: %s", raw)
	}
	// Who asks again gets the same: an answer changes nothing of what it is made from.
	if again, _ := json.Marshal(a.Answer(listed, noOwner)); string(again) != string(raw) {
		t.Errorf("another answer: %s", again)
	}
}

// Whoever scales a workload that goes away has nothing to scale any more.
func TestAnAutoscalerLosesItsWorkload(t *testing.T) {
	a := AffectsOf([]Touched{touch(t, "Deployment", "web", webOf("1", `,"replicas":2`), ``)})
	listed := make([]Listed, len(a.Queries()))
	for i, q := range a.Queries() {
		if q.Kind != autoscalerKind {
			continue
		}
		for _, name := range []string{"web", "other"} {
			listed[i].Objects = append(listed[i].Objects, unstructured.Unstructured{Object: fieldsOf(t, `{"apiVersion":"autoscaling/v2","metadata":{"name":"`+name+`"},"spec":{"maxReplicas":3,"scaleTargetRef":{"kind":"Deployment","name":"`+name+`"}}}`)})
		}
	}
	if got, want := effectsIn(a.Answer(listed, noOwner)), []string{"target HorizontalPodAutoscaler/web 1 spec.scaleTargetRef", "stop Deployment/web 2 metadata.ownerReferences"}; !slices.Equal(got, want) {
		t.Errorf("%s", strings.Join(got, "\n"))
	}
}

func TestAChangeThatTouchesNothingAsksForNothing(t *testing.T) {
	same := webOf("1", ``)
	a := AffectsOf([]Touched{touch(t, "Deployment", "web", same, same), touch(t, "ConfigMap", "new", ``, `{"data":{"a":"b"}}`)})
	if len(a.Queries()) != 0 || len(effectsIn(a.Answer(nil, noOwner))) != 0 {
		t.Errorf("%v %v", a.Queries(), a.Answer(nil, noOwner))
	}
}
