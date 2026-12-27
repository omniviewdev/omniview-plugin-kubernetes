package releases

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/helmtest"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
)

func serveAll(server *kubetest.Server) {
	server.Serve("v1", "Pod", "pods", true)
	server.Serve("v1", "Service", "services", true)
	server.Serve("v1", "ConfigMap", "configmaps", true)
	server.Serve("apps/v1", "Deployment", "deployments", true)
	server.Serve("apps/v1", "ReplicaSet", "replicasets", true)
	server.Serve("discovery.k8s.io/v1", "EndpointSlice", "endpointslices", true)
	server.Serve("networking.k8s.io/v1", "Ingress", "ingresses", true)
	server.Serve("policy/v1", "PodDisruptionBudget", "poddisruptionbudgets", true)
	server.Serve("apps/v1", "StatefulSet", "statefulsets", true)
	server.Serve("v1", "PersistentVolumeClaim", "persistentvolumeclaims", true)
	server.Serve("autoscaling/v1", "HorizontalPodAutoscaler", "horizontalpodautoscalers", true)
}

// owned by a controller, with a UID that says what it is.
func controlled(kind, name, owner string, extra map[string]any) map[string]any {
	metadata := map[string]any{"name": name, "uid": kind + "/" + name, "creationTimestamp": "2026-12-23T19:01:10Z"}
	if owner != "" {
		metadata["ownerReferences"] = []any{map[string]any{"uid": owner, "controller": true}}
	}
	if kind == "EndpointSlice" {
		metadata["labels"] = map[string]any{"kubernetes.io/service-name": "web"}
	}
	out := map[string]any{"kind": kind, "apiVersion": "v1", "metadata": metadata}
	for k, v := range extra {
		out[k] = v
	}
	return out
}

func broken(name string) map[string]any {
	body := running(name)
	body["spec"].(map[string]any)["template"].(map[string]any)["metadata"] = map[string]any{"labels": map[string]any{"app": name}}
	body["status"] = map[string]any{"observedGeneration": 1, "readyReplicas": 0, "updatedReplicas": 1, "unavailableReplicas": 1}
	return body
}

func putBroken(server *kubetest.Server, namespace, name string) {
	server.Object("/apis/apps/v1/namespaces/"+namespace+"/deployments/"+name, broken(name))
	set := controlled("ReplicaSet", name+"-2", "u-"+name, map[string]any{"apiVersion": "apps/v1", "spec": map[string]any{"replicas": 1}})
	set["metadata"].(map[string]any)["annotations"] = map[string]any{"deployment.kubernetes.io/revision": "2"}
	server.Object("/apis/apps/v1/namespaces/"+namespace+"/replicasets/"+name+"-2", set)
	server.Object("/api/v1/namespaces/"+namespace+"/pods/"+name+"-2-a", controlled("Pod", name+"-2-a", "ReplicaSet/"+name+"-2", map[string]any{
		"spec": map[string]any{"containers": []any{map[string]any{"name": "app", "image": "x:1", "env": []any{map[string]any{"name": "P", "value": "hunter2"}}}}},
		"status": map[string]any{"phase": "Running", "containerStatuses": []any{map[string]any{
			"name": "app", "ready": false, "restartCount": 4, "state": map[string]any{"waiting": map[string]any{"reason": "CrashLoopBackOff"}},
			"lastState": map[string]any{"terminated": map[string]any{"exitCode": 2, "message": "hunter2"}},
		}}},
	}))
}

func TestAnOpenReleaseFollowsWhatRunsAndWhatStandsAroundIt(t *testing.T) {
	synctest.Test(t, anOpenReleaseFollows)
}

func anOpenReleaseFollows(t *testing.T) {
	reader, server := serving(t, stored(t, 1, map[string]any{"manifest": manifestOf(
		"apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: web}", "apiVersion: v1\nkind: Service\nmetadata: {name: web}", "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: settings}",
	)}))
	serveAll(server)
	putBroken(server, "payments", "web")
	server.Object("/api/v1/namespaces/payments/configmaps/settings", owned("settings", map[string]any{"data": map[string]any{"k": "hunter2"}}))
	server.Object("/api/v1/namespaces/payments/services/web", owned("web", map[string]any{"kind": "Service", "apiVersion": "v1", "spec": map[string]any{"type": "ClusterIP", "ports": []any{map[string]any{"name": "http", "port": 8443}}}}))
	endpoint := func(uid string, ready any) any {
		return map[string]any{"conditions": map[string]any{"ready": ready}, "targetRef": map[string]any{"kind": "Pod", "name": "web-" + uid, "uid": uid}}
	}
	server.Object("/apis/discovery.k8s.io/v1/namespaces/payments/endpointslices/web-4", controlled("EndpointSlice", "web-4", "u-web", map[string]any{"endpoints": []any{endpoint("a", true), endpoint("b", false)}}))
	server.Object("/apis/discovery.k8s.io/v1/namespaces/payments/endpointslices/web-6", controlled("EndpointSlice", "web-6", "u-web", map[string]any{"endpoints": []any{endpoint("a", true)}}))
	backend := func(service string) map[string]any {
		return map[string]any{"spec": map[string]any{"rules": []any{map[string]any{"host": service + ".example.com", "http": map[string]any{"paths": []any{map[string]any{"backend": map[string]any{"service": map[string]any{"name": service}}}}}}}}}
	}
	server.Object("/apis/networking.k8s.io/v1/namespaces/payments/ingresses/ours", controlled("Ingress", "ours", "", backend("web")))
	server.Object("/apis/networking.k8s.io/v1/namespaces/payments/ingresses/theirs", controlled("Ingress", "theirs", "", backend("another")))
	selecting := func(app string) map[string]any {
		return map[string]any{"spec": map[string]any{"selector": map[string]any{"matchLabels": map[string]any{"app": app}}}, "status": map[string]any{"disruptionsAllowed": 0, "expectedPods": 1}}
	}
	server.Object("/apis/policy/v1/namespaces/payments/poddisruptionbudgets/ours", controlled("PodDisruptionBudget", "ours", "", selecting("web")))
	server.Object("/apis/policy/v1/namespaces/payments/poddisruptionbudgets/theirs", controlled("PodDisruptionBudget", "theirs", "", selecting("another")))
	server.Object("/apis/autoscaling/v1/namespaces/payments/horizontalpodautoscalers/ours", controlled("HorizontalPodAutoscaler", "ours", "", map[string]any{
		"spec": map[string]any{"maxReplicas": 5, "scaleTargetRef": map[string]any{"kind": "Deployment", "name": "web"}},
	}))

	poked := make(chan struct{}, 100)
	session := reader.OpenSession(t.Context(), "payments", "checkout", func() { poked <- struct{}{} })
	defer session.Close()
	got, err := session.Read(t.Context(), true)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(got.Object())
	if err != nil {
		t.Fatal(err)
	}
	public := string(raw)
	for _, want := range []string{
		`"cause":{"container":"app","exitCode":2,"image":"x:1","init":false,"message":"The container ended with exit code 2.","neverReady":true,"pod":"web-2-a","problem":true,"reason":"CrashLoopBackOff","restarts":4,"since":"2026-12-23T19:01:10Z","workload":"apps/Deployment//web"}`,
		`"word":"degraded"`, `"endpoints":{"state":"known","value":{"notReady":1,"pods":[{"name":"web-a","ready":true},{"name":"web-b","ready":false}],"ready":1}}`, `"hosts":["web.example.com"]`, `"target":"Deployment/web"`, `"allowed":0`, `"newest":true`, `"ports":[{"name":"http","port":8443,"protocol":"TCP"}]`,
	} {
		if !strings.Contains(public, want) {
			t.Errorf("%s is missing: %s", want, public)
		}
	}
	for _, no := range []string{"hunter2", "theirs"} {
		if strings.Contains(public, no) {
			t.Errorf("%s is told: %s", no, public)
		}
	}

	// A change of a Pod is told without any request.
	eventually(t, "not every watch is open", func() bool { return server.Watches() == 8 })
	synctest.Wait() // The reader knows it too.
	server.Requests()
	server.Object("/apis/apps/v1/namespaces/payments/deployments/web", running("web"))
	server.Object("/api/v1/namespaces/payments/pods/web-2-a", nil)
	eventually(t, "the release is not ready", func() bool {
		<-poked
		got, err = session.Read(t.Context(), false)
		return err == nil && got.State.Health.Word == "ready"
	})
	synctest.Wait()
	if counts, _ := server.Requests(); len(counts) != 0 {
		t.Errorf("a change cost %v", counts)
	}

	// No watch tells that a ConfigMap is gone. Somebody who opens the release has it read again.
	server.Object("/api/v1/namespaces/payments/configmaps/settings", nil)
	time.Sleep(time.Minute)
	reader.Touch("payments", "checkout", manifests.Opened)
	eventually(t, "the ConfigMap is still there", func() bool {
		<-poked
		got, err = session.Read(t.Context(), false)
		return err == nil && slices.ContainsFunc(got.State.Objects, func(o manifests.LiveObject) bool { return o.Kind == "ConfigMap" && o.State == manifests.Absent })
	})
	session.Close()
	eventually(t, "a watch is left", func() bool { return server.Watches() == 0 })
}

// A list looks into the Pods of a bounded number of releases, in a bounded number of namespaces.
func TestAListExplainsTheFirstBrokenReleases(t *testing.T) { synctest.Test(t, aListExplains) }

func aListExplains(t *testing.T) {
	server := kubetest.InMemory(t)
	serveAll(server)
	const namespaces, each = 14, 4
	for n := range namespaces {
		for i := range each {
			namespace, name := fmt.Sprintf("team-%02d", n), fmt.Sprintf("app-%d", i)
			server.Put(helmtest.Release(namespace, name, 1, "deployed", map[string]any{"manifest": manifestOf("apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: " + name + "}")}))
			putBroken(server, namespace, name)
			body := broken(name)
			body["metadata"].(map[string]any)["annotations"] = map[string]any{ownerName: name, ownerNamespace: namespace}
			server.Object("/apis/apps/v1/namespaces/"+namespace+"/deployments/"+name, body)
		}
	}
	reader := New(connected(t, server.Config), inSecrets)
	rows, err := reader.List(t.Context(), Scope{})
	if err != nil {
		t.Fatal(err)
	}
	poked := make(chan struct{}, 1000)
	overview := reader.OpenOverview(t.Context(), []Scope{{}}, func() { poked <- struct{}{} })
	defer overview.Close()
	sets := make([]manifests.Set, len(rows))
	for i, row := range rows {
		sets[i] = row.Set()
	}
	overview.Observe(t.Context(), sets, nil)
	explained := func() (out []Key) {
		for _, row := range rows {
			k := Key{Namespace: row.Namespace, Name: row.Name}
			if value, _ := overview.Health(k)["value"].(map[string]any); value["cause"] != nil {
				out = append(out, k)
			}
		}
		return out
	}
	eventually(t, "the first releases are not explained", func() bool {
		<-poked
		overview.Observe(t.Context(), nil, nil)
		return len(explained()) == 20
	})
	synctest.Wait() // A list is told before its watch is open.
	counts, _ := server.Requests()
	watched := 0
	for words, n := range counts {
		if strings.HasPrefix(words, "watch pods") {
			watched += n
		}
	}
	if watched > 10 || counts["watch deployments"] != 1 {
		t.Errorf("%d namespaces of Pods, %v", watched, counts)
	}
	last := overview.Health(Key{Namespace: "team-13", Name: "app-3"})
	if pods, _ := last["pods"].(map[string]any); pods["state"] != "unknown" || pods["reason"] == "" {
		t.Errorf("the list does not say what it leaves out: %v", last)
	}

	// One that is healthy makes room for the next.
	first := explained()[0]
	body := running(first.Name)
	body["metadata"].(map[string]any)["annotations"] = map[string]any{ownerName: first.Name, ownerNamespace: first.Namespace}
	server.Object("/apis/apps/v1/namespaces/"+first.Namespace+"/deployments/"+first.Name, body)
	eventually(t, "no other release takes its place", func() bool {
		<-poked
		overview.Observe(t.Context(), nil, nil)
		now := explained()
		return !slices.Contains(now, first) && len(now) == 20
	})
}

func TestRecordsComeFromSecretsThatAnotherReaderHolds(t *testing.T) {
	synctest.Test(t, recordsOfAnotherReader)
}

func recordsOfAnotherReader(t *testing.T) {
	reader, server := serving(t)
	object := func(revision int, version string) *unstructured.Unstructured {
		secret := stored(t, revision, nil)
		secret.ResourceVersion, secret.UID = version, "uid"
		raw, err := json.Marshal(secret)
		if err != nil {
			t.Fatal(err)
		}
		out := &unstructured.Unstructured{}
		if err := json.Unmarshal(raw, &out.Object); err != nil {
			t.Fatal(err)
		}
		return out
	}
	from := reader.from.(*helmtest.Connection)
	change, leave := from.Share(cluster.Query{Kind: inSecrets.kind}, object(1, "1"))
	watch := followed(t, reader, Scope{})
	if rows := settled(t, watch); len(rows) != 1 || rows[0].Revision != 1 {
		t.Fatalf("%+v", rows)
	}
	change(cluster.Event{Set: object(2, "2")})
	if got := next(t, watch); !strings.Contains(got, "checkout") {
		t.Fatal(got)
	}
	if rows := settled(t, watch); rows[0].Revision != 2 {
		t.Fatalf("%+v", rows)
	}
	change(cluster.Event{Gone: &cluster.Ref{Kind: inSecrets.kind, Namespace: "payments", Name: "sh.helm.release.v1.checkout.v2"}})
	next(t, watch)
	if rows := settled(t, watch); rows[0].Revision != 1 {
		t.Fatalf("%+v", rows)
	}
	synctest.Wait()
	requests(t, server, map[string]int{})
	// The other reader leaves, and the index goes on by itself.
	server.Put(stored(t, 5, nil))
	leave()
	eventually(t, "the index did not go on", func() bool { rows := settled(t, watch); return len(rows) == 1 && rows[0].Revision == 5 })
}

func TestARedactedRecordKeepsItsShapeAndNoValue(t *testing.T) {
	body, err := json.Marshal(map[string]any{
		"name": "web", "namespace": "shop", "version": 3, "config": map[string]any{"auth": map[string]any{"password": "hunter2"}, "replicaCount": 2},
		"info":     map[string]any{"status": "deployed", "description": "hunter2", "notes": "log in with hunter2"},
		"manifest": "---\n# Source: web/templates/secret.yaml\napiVersion: v1\nkind: Secret\nmetadata: {name: s}\nstringData: {password: hunter2}\n---\napiVersion: apps/v1\nkind: Deployment\nmetadata: {name: d}\nspec: {replicas: 2}\n",
		"chart":    map[string]any{"metadata": map[string]any{"name": "web", "version": "1.0.0"}, "values": map[string]any{"password": "hunter2"}, "templates": []any{map[string]any{"name": "x", "data": "aHVudGVyMg=="}}},
		"hooks":    []any{map[string]any{"name": "h", "kind": "Job", "manifest": "apiVersion: batch/v1\nkind: Job\nmetadata: {name: h}\nspec: {template: {spec: {containers: [{name: a, args: [hunter2]}]}}}"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	record, err := Redact(body)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(record)
	if strings.Contains(string(raw), "hunter2") || strings.Contains(string(raw), "aHVudGVyMg") {
		t.Errorf("a value is told: %s", raw)
	}
	manifest := record["manifest"].(string)
	if !strings.Contains(manifest, "# Source: web/templates/secret.yaml") || !strings.Contains(manifest, "replicas: 2") || !strings.Contains(manifest, "password: <hidden>") {
		t.Errorf("%s", manifest)
	}
	config := record["config"].(map[string]any)
	if config["replicaCount"] != manifests.HiddenText || !manifests.Redacted(config) || manifests.Redacted(map[string]any{"replicaCount": 2}) {
		t.Errorf("%v", config)
	}
}

func TestAReleaseTellsTheClaimsThatHoldItsData(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		reader, server := serving(t, stored(t, 1, map[string]any{"manifest": manifestOf("apiVersion: apps/v1\nkind: StatefulSet\nmetadata: {name: db}")}))
		serveAll(server)
		set := running("db")
		set["kind"] = "StatefulSet"
		set["spec"].(map[string]any)["volumeClaimTemplates"] = []any{map[string]any{"metadata": map[string]any{"name": "data"}}}
		server.Object("/apis/apps/v1/namespaces/payments/statefulsets/db", set)
		claim := func(name, phase string) {
			server.Object("/api/v1/namespaces/payments/persistentvolumeclaims/"+name, controlled("PersistentVolumeClaim", name, "", map[string]any{
				"spec":   map[string]any{"storageClassName": "standard", "resources": map[string]any{"requests": map[string]any{"storage": "8Gi"}}},
				"status": map[string]any{"phase": phase},
			}))
		}
		claim("data-db-0", "Bound")
		claim("data-theirs-0", "Bound")

		session := reader.OpenSession(t.Context(), "payments", "checkout", func() {})
		defer session.Close()
		says := func(want string) func() bool {
			return func() bool {
				got, err := session.Read(t.Context(), false)
				if err != nil {
					t.Fatal(err)
				}
				raw, err := json.Marshal(got.Object()["claims"])
				if err != nil {
					t.Fatal(err)
				}
				return string(raw) == want
			}
		}
		item := func(name, phase string) string {
			return `{"class":"standard","deleting":false,"manifest":false,"name":"` + name + `","namespace":"payments","phase":"` + phase + `","size":"8Gi","usedBy":"StatefulSet/db"}`
		}
		// The first answer has them, so that no card comes late.
		if !says(`{"state":"known","value":{"items":[` + item("data-db-0", "Bound") + `],"more":0}}`)() {
			got, _ := session.Read(t.Context(), false)
			t.Fatalf("%v", got.Object()["claims"])
		}
		claim("data-db-1", "Pending")
		eventually(t, "a claim that comes later is not told", says(`{"state":"known","value":{"items":[`+item("data-db-0", "Bound")+`,`+item("data-db-1", "Pending")+`],"more":0}}`))
		session.Close()
		eventually(t, "a watch stays open", func() bool { return server.Watches() == 0 })
	})
}
