package releases

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/health"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
)

func owned(name string, extra map[string]any) map[string]any {
	out := map[string]any{"metadata": map[string]any{"name": name, "uid": "u-" + name, "generation": 1, "creationTimestamp": "2026-12-23T19:01:10Z", "annotations": map[string]any{
		"meta.helm.sh/release-name": "checkout", "meta.helm.sh/release-namespace": "payments", "note": "hunter2",
	}}}
	for k, v := range extra {
		out[k] = v
	}
	return out
}

func running(name string) map[string]any {
	return owned(name, map[string]any{
		"apiVersion": "apps/v1", "kind": "Deployment",
		"spec":   map[string]any{"replicas": 1, "template": map[string]any{"spec": map[string]any{"containers": []any{map[string]any{"env": []any{map[string]any{"name": "P", "value": "hunter2"}}}}}}},
		"status": map[string]any{"observedGeneration": 1, "readyReplicas": 1, "updatedReplicas": 1},
	})
}

func liveServer(t *testing.T, manifest string) (*Reader, *kubetest.Server) {
	t.Helper()
	reader, server := serving(t, stored(t, 1, map[string]any{"manifest": manifest}))
	server.Serve("v1", "Secret", "secrets", true)
	server.Serve("v1", "ConfigMap", "configmaps", true)
	server.Serve("v1", "Namespace", "namespaces", false)
	server.Serve("apps/v1", "Deployment", "deployments", true)
	server.Serve("kafka.example.com/v1", "Kafka", "kafkas", true)
	return reader, server
}

func states(l Live) string {
	var out []string
	for _, o := range l.State.Objects {
		word := o.Kind + "/" + o.Name + " " + string(o.State)
		if o.Owner != "" {
			word += " " + o.Owner
		}
		if o.Health != nil {
			word += " " + string(o.Health.Word)
		}
		out = append(out, word)
	}
	return strings.Join(out, ", ")
}

func TestLiveAnswersEveryObjectAndNoContent(t *testing.T) {
	reader, server := liveServer(t, manifestOf(
		"apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: web}",
		"apiVersion: v1\nkind: Secret\nmetadata: {name: keys}",
		"apiVersion: v1\nkind: ConfigMap\nmetadata: {name: gone}",
		"apiVersion: v1\nkind: ConfigMap\nmetadata: {name: closed, namespace: other}",
		"apiVersion: v1\nkind: ConfigMap\nmetadata: {name: taken}",
		"apiVersion: v1\nkind: Namespace\nmetadata: {name: wide}",
		"apiVersion: policy/v1beta1\nkind: PodSecurityPolicy\nmetadata: {name: old}",
		"apiVersion: kafka.example.com/v1\nkind: Kafka\nmetadata: {name: orders}",
	))
	server.Object("/apis/apps/v1/namespaces/payments/deployments/web", running("web"))
	server.Object("/api/v1/namespaces/payments/secrets/keys", owned("keys", map[string]any{"data": map[string]any{"password": "aHVudGVyMg=="}}))
	taken := owned("taken", nil)
	taken["metadata"].(map[string]any)["annotations"] = map[string]any{"meta.helm.sh/release-name": "another", "meta.helm.sh/release-namespace": "shop"}
	server.Object("/api/v1/namespaces/payments/configmaps/taken", taken)
	server.Object("/api/v1/namespaces/wide", map[string]any{"metadata": map[string]any{"name": "wide"}})
	server.Object("/apis/kafka.example.com/v1/namespaces/payments/kafkas/orders", owned("orders", nil))
	server.Deny = func(request string) bool { return strings.Contains(request, "closed") }
	got, err := reader.Live(t.Context(), "payments", "checkout")
	if err != nil {
		t.Fatal(err)
	}
	if want := "ConfigMap/taken observed other, ConfigMap/gone absent, ConfigMap/closed denied, Deployment/web observed release ready, Kafka/orders observed release, Namespace/wide observed unmarked, PodSecurityPolicy/old notServed, Secret/keys observed release"; !sameWords(states(got), want) {
		t.Errorf("%s", states(got))
	}
	if got.State.Health.Word != health.Ready || got.State.Health.Ready != 1 || strings.Join(got.State.NotJudged, " ") != "kafka.example.com/Kafka//orders" {
		t.Errorf("%+v %v %v", got.State.Health, got.State.NotJudged, got.State.Unknown)
	}
	raw, err := json.Marshal(got.Object())
	if err != nil {
		t.Fatal(err)
	}
	public := string(raw)
	for _, leak := range []string{"hunter2", "aHVudGVyMg", "private", "note", "env"} {
		if strings.Contains(public, leak) {
			t.Errorf("%q left the reader: %s", leak, public)
		}
	}
	for _, want := range []string{`"needsSharedReads":["events"]`, `"needs":"get configmaps/closed in other"`, `"claimedBy":"shop/another"`, `"id":"apps/Deployment//web"`, `"namespace":"payments","owner":"release"`} {
		if !strings.Contains(public, want) {
			t.Errorf("%s is missing: %s", want, public)
		}
	}
	counts, _ := server.Requests()
	for request := range counts {
		// Contents of a Secret or a ConfigMap are never even asked for.
		if strings.HasPrefix(request, "get ") && !strings.HasSuffix(request, " metadata") && request != "get deployments/web in payments" {
			t.Errorf("read a whole body: %s", request)
		}
	}
	if counts["discover"] != 4 {
		t.Errorf("%d discovery reads for 4 API versions", counts["discover"])
	}
	// The kinds are known now. A second read asks for the objects alone, and for the storage by metadata.
	if _, err := reader.Live(t.Context(), "payments", "checkout"); err != nil {
		t.Fatal(err)
	}
	if counts, _ = server.Requests(); counts["discover"] != 0 || counts["list secrets in payments"] != 0 {
		t.Errorf("%v", counts)
	}
}

func sameWords(a, b string) bool {
	x, y := strings.Split(a, ", "), strings.Split(b, ", ")
	if len(x) != len(y) {
		return false
	}
	for _, word := range x {
		if !strings.Contains(", "+b+", ", ", "+word+", ") {
			return false
		}
	}
	return true
}

func TestLiveHealthNeverGuesses(t *testing.T) {
	web := "apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: web}"
	kafka := "apiVersion: kafka.example.com/v1\nkind: Kafka\nmetadata: {name: orders}"
	for name, test := range map[string]struct {
		manifest string
		prepare  func(*kubetest.Server)
		want     string
	}{
		"denied": {web, func(s *kubetest.Server) {
			s.Deny = func(r string) bool { return strings.HasPrefix(r, "get deployments") }
		}, `{"needs":"get deployments.apps/web in payments","state":"denied","unobserved":["apps/Deployment//web"]}`},
		"another release owns it": {web, func(s *kubetest.Server) {
			body := running("web")
			body["metadata"].(map[string]any)["annotations"] = map[string]any{"meta.helm.sh/release-name": "b", "meta.helm.sh/release-namespace": "a"}
			s.Object("/apis/apps/v1/namespaces/payments/deployments/web", body)
		}, `{"reason":"Deployment/web belongs to release a/b.","state":"unknown","unobserved":["apps/Deployment//web"]}`},
		"missing": {web, func(*kubetest.Server) {}, `{"state":"known","unobserved":[],"value":{"failing":["apps/Deployment//web"],"problem":false,"word":"missing"}}`},
		"a List with something missing": {web + "\n---\napiVersion: v1\nkind: List\nitems: [{apiVersion: apps/v1, kind: Deployment, metadata: {name: broken}}]", func(s *kubetest.Server) {
			s.Object("/apis/apps/v1/namespaces/payments/deployments/web", running("web"))
		}, `{"state":"known","unobserved":[],"value":{"failing":["apps/Deployment//broken"],"problem":false,"word":"missing"}}`},
		"an object without a name": {web + "\n---\napiVersion: batch/v1\nkind: Job\nmetadata: {generateName: migrate-}", func(s *kubetest.Server) {
			s.Object("/apis/apps/v1/namespaces/payments/deployments/web", running("web"))
		}, `{"reason":"Part of the manifest names no object, so nobody could look for it.","state":"unknown","unobserved":["manifest"]}`},
		"a Job that expires": {web + "\n---\napiVersion: batch/v1\nkind: Job\nmetadata: {name: migrate}\nspec: {ttlSecondsAfterFinished: 60}", func(s *kubetest.Server) {
			s.Serve("batch/v1", "Job", "jobs", true)
			s.Object("/apis/apps/v1/namespaces/payments/deployments/web", running("web"))
		}, `{"reason":"Job/migrate is not there. It may have finished: Kubernetes removes this Job some time after that.","state":"unknown","unobserved":["batch/Job//migrate"]}`},
		"a Job that does not expire": {"apiVersion: batch/v1\nkind: Job\nmetadata: {name: migrate}", func(s *kubetest.Server) {
			s.Serve("batch/v1", "Job", "jobs", true)
		}, `{"state":"known","unobserved":[],"value":{"failing":["batch/Job//migrate"],"problem":false,"word":"missing"}}`},
		"a schedule": {"apiVersion: batch/v1\nkind: CronJob\nmetadata: {name: nightly}", func(s *kubetest.Server) {
			s.Serve("batch/v1", "CronJob", "cronjobs", true)
			s.Object("/apis/batch/v1/namespaces/payments/cronjobs/nightly", owned("nightly", nil))
		}, `{"reason":"Nothing here can judge what this release runs.","state":"unknown","unobserved":[]}`},
		"a workload of an old API version": {"apiVersion: extensions/v1beta1\nkind: Deployment\nmetadata: {name: web}", func(*kubetest.Server) {}, `{"reason":"Nothing here can judge what this release runs.","state":"unknown","unobserved":[]}`},
		"no workload":                      {configMap("a", "1"), func(*kubetest.Server) {}, `{"state":"known","unobserved":[],"value":{"failing":[],"problem":false,"word":"noWorkloads"}}`},
		"an operator runs": {kafka, func(s *kubetest.Server) {
			s.Object("/apis/kafka.example.com/v1/namespaces/payments/kafkas/orders", owned("orders", nil))
		}, `{"reason":"Nothing here can judge what this release runs.","state":"unknown","unobserved":[]}`},
	} {
		reader, server := liveServer(t, manifestOf(test.manifest))
		test.prepare(server)
		got, err := reader.Live(t.Context(), "payments", "checkout")
		if err != nil {
			t.Fatal(err)
		}
		told := got.Object()["health"].(map[string]any)
		delete(told, "manager") // Another fact, from the same look.
		if raw, _ := json.Marshal(told); string(raw) != test.want {
			t.Errorf("%s: %s", name, raw)
		}
	}
}

func TestLiveSaysWhenPartOfTheManifestIsMissing(t *testing.T) {
	documents := []string{"apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: web}"}
	for i := range manifests.MaxObjects {
		documents = append(documents, configMap(fmt.Sprintf("a%d", i), "1"))
	}
	reader, server := liveServer(t, manifestOf(documents...))
	server.Object("/apis/apps/v1/namespaces/payments/deployments/web", running("web"))
	got, err := reader.Live(t.Context(), "payments", "checkout")
	if err != nil || got.State.Unknown != "The manifest was not read to its end." || got.State.Set.More != 1 {
		t.Fatalf("%+v %q %v", got.State.Health, got.State.Unknown, err)
	}
}

func TestLiveTellsNoMessageThatQuotesAnObject(t *testing.T) {
	reader, server := liveServer(t, manifestOf("apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: web}"))
	body := running("web")
	body["status"] = map[string]any{"observedGeneration": 1, "conditions": []any{map[string]any{
		"type": "ReplicaFailure", "status": "True", "reason": "FailedCreate", "message": `admission webhook "policy" denied the request: env DB_PASSWORD="hunter2x" is not allowed`,
	}}}
	server.Object("/apis/apps/v1/namespaces/payments/deployments/web", body)
	got, err := reader.Live(t.Context(), "payments", "checkout")
	if err != nil {
		t.Fatal(err)
	}
	if raw, _ := json.Marshal(got.Object()); strings.Contains(string(raw), "hunter2x") || got.State.Health.Reason != "FailedCreate" || got.State.Health.Message != "An admission webhook refused Pods. Details withheld." {
		t.Errorf("%s", raw)
	}
}
