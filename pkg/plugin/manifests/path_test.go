package manifests_test

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
)

var pathKinds = [][3]string{
	{"v1", "ConfigMap", "configmaps"}, {"batch/v1", "CronJob", "cronjobs"}, {"v1", "Pod", "pods"}, {"v1", "Service", "services"}, {"apps/v1", "Deployment", "deployments"}, {"apps/v1", "ReplicaSet", "replicasets"}, {"apps/v1", "StatefulSet", "statefulsets"},
	{"discovery.k8s.io/v1", "EndpointSlice", "endpointslices"}, {"networking.k8s.io/v1", "Ingress", "ingresses"},
	{"policy/v1", "PodDisruptionBudget", "poddisruptionbudgets"}, {"autoscaling/v1", "HorizontalPodAutoscaler", "horizontalpodautoscalers"},
}

// path is one set that is followed, in the namespace shop.
type path struct {
	testing.TB
	server  *kubetest.Server
	session *manifests.Session
	news    chan struct{}
	set     manifests.Set
	fresh   bool
	// namespaces are the ones of a list that somebody holds. Without it nobody knows them.
	namespaces []string
}

func newPath(t testing.TB, deny string) *path {
	p := &path{TB: t, server: kubetest.InMemory(t), news: make(chan struct{}, 1), fresh: true}
	for _, kind := range pathKinds {
		p.server.Serve(kind[0], kind[1], kind[2], true)
	}
	p.server.Deny = func(request string) bool { return deny != "" && strings.HasPrefix(request, "list "+deny) }
	p.set = manifests.Set{Key: manifests.Key{Namespace: "shop", Name: "shop"}, Namespace: "shop", Of: "release", Owner: func(o *unstructured.Unstructured) (string, string) {
		if of := o.GetAnnotations()["of"]; of != "" {
			return manifests.Other, of
		}
		return "release", ""
	}}
	return p
}

// put stores an object, and names it in the set unless another one owns it.
func (p *path) put(kind, name, of string, more fields) {
	for _, known := range pathKinds {
		if known[1] != kind {
			continue
		}
		metadata := fields{"name": name, "namespace": "shop", "uid": kind + "/" + name}
		body := fields{"apiVersion": known[0], "kind": kind, "metadata": metadata}
		for field, value := range more {
			if field == "labels" || field == "ownerReferences" {
				metadata[field] = value
			} else {
				body[field] = value
			}
		}
		if of != "" {
			metadata["annotations"] = fields{"of": of}
		} else {
			p.name(known[0], kind, name)
		}
		root := "/apis/" + known[0]
		if known[0] == "v1" {
			root = "/api/v1"
		}
		p.server.Object(root+"/namespaces/shop/"+known[2]+"/"+name, body)
	}
}

func (p *path) name(apiVersion, kind, name string) {
	p.set.Objects = append(p.set.Objects, manifests.Planned{Object: manifests.Object{APIVersion: apiVersion, Kind: kind, Name: name}})
}

func (p *path) open(ctx context.Context) {
	from, err := kubetest.Connect(p.server.Config)
	if err != nil {
		p.Fatal(err)
	}
	if p.namespaces != nil {
		var held []*unstructured.Unstructured
		for _, name := range p.namespaces {
			held = append(held, &unstructured.Unstructured{Object: fields{"metadata": fields{"name": name}}})
		}
		from.Share(cluster.Query{Kind: cluster.Kind{Resource: "namespaces"}}, held...)
	}
	p.session = manifests.OpenSession(ctx, from, func(int) time.Duration { return time.Millisecond }, func() {
		select {
		case p.news <- struct{}{}:
		default:
		}
	})
}

func (p *path) read(ctx context.Context) []byte {
	p.Helper()
	state, err := p.session.Read(ctx, p.set, p.fresh)
	if err != nil {
		p.Fatal(err)
	}
	p.fresh = false
	body, err := json.Marshal(state.Fields())
	if err != nil {
		p.Fatal(err)
	}
	if strings.Contains(string(body), canary) {
		p.Errorf("a text of a variable is told: %s", body)
	}
	return body
}

// says reads until every part is there, and answers the last answer.
func (p *path) says(t *testing.T, parts ...string) string {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	for {
		got, missing := string(p.read(t.Context())), ""
		for _, part := range parts {
			if !strings.Contains(got, part) {
				missing = part
			}
		}
		if missing == "" {
			return got
		}
		select {
		case <-p.news:
		case <-ctx.Done():
			t.Fatalf("%s\nwant %s", got, missing)
		}
	}
}

func deployment(app string, spec fields) fields {
	return fields{"spec": fields{"replicas": 1, "template": fields{"metadata": fields{"labels": fields{"app": app}}, "spec": spec}}, "status": fields{"replicas": 1, "readyReplicas": 1, "updatedReplicas": 1, "availableReplicas": 1}}
}

func container(env ...any) fields {
	return fields{"containers": []any{fields{"name": "app", "env": env}}}
}

func variable(name, value string) fields { return fields{"name": name, "value": value} }

func service(app string) fields {
	return fields{"spec": fields{"type": "ClusterIP", "selector": fields{"app": app}, "ports": []any{fields{"port": 80}}}}
}

func route(host, service string) fields {
	return fields{"host": host, "http": fields{"paths": []any{fields{"path": "/" + canary, "pathType": "Prefix", "backend": fields{"service": fields{"name": service, "port": fields{"number": 80}}}}}}}
}

func TestThePathOfASet(t *testing.T) { synctest.Test(t, thePath) }

func thePath(t *testing.T) {
	p := newPath(t, "")
	p.put("Deployment", "web", "", deployment("web", container(variable("API_URL", "http://user:"+canary+"@api/"+canary), variable("DB", "db.shop.svc:5432"), variable("GONE", "gone.shop.svc"), variable("FAR", "far.other.svc"), variable("NEAR", "near.other:80"), variable("PUBLIC", "http://example.com"), variable("ROLE", "db"), variable("API_TOKEN", "http://secretly"))))
	p.namespaces = []string{"shop", "other"}
	p.put("Deployment", "api", "", deployment("api", container(variable("WEB_HOST", "web:80")))) // Both name each other.
	p.put("Service", "web", "", service("web"))
	p.put("Service", "api", "", service("api"))
	p.put("Service", "secretly", "shop/other", service("x"))
	p.put("Service", "db", "data/postgres", service("db"))
	p.put("StatefulSet", "queue", "", fields{"spec": fields{"replicas": 1, "volumeClaimTemplates": []any{fields{"metadata": fields{"name": "data"}}}, "template": fields{"metadata": fields{"labels": fields{"app": "queue"}}, "spec": container()}}})
	p.put("Pod", "queue-0", "data/none", fields{
		"ownerReferences": []any{fields{"uid": "StatefulSet/queue", "controller": true}},
		"spec":            fields{"volumes": []any{fields{"name": "data", "persistentVolumeClaim": fields{"claimName": "data-queue-0"}}}, "containers": []any{}}, "status": fields{"phase": "Running"},
	})
	p.put("Ingress", "shop", "", fields{"spec": fields{"tls": []any{fields{"hosts": []any{"shop.test"}, "secretName": "certificate"}}, "rules": []any{route("shop.test", "web"), route("old.test", "removed")}}, "status": fields{"loadBalancer": fields{"ingress": []any{fields{"ip": "192.0.2.4"}}}}})
	p.put("Ingress", "edge", "edge/gateway", fields{"spec": fields{"rules": []any{route("shop.test", "api")}}})
	p.put("Ingress", "unrelated", "edge/gateway", fields{"spec": fields{"rules": []any{route("shop.test", "db")}}})
	p.open(t.Context())
	defer p.session.Close()

	got := p.says(t,
		`{"field":"containers[app].env[API_URL]","kind":"Service","name":"api","named":true,"namespace":"shop"}`,
		`{"field":"containers[app].env[DB]","kind":"Service","name":"db","named":true,"namespace":"shop"}`,
		`{"field":"containers[app].env[GONE]","kind":"Service","missing":true,"name":"gone","named":true,"namespace":"shop"}`,
		`{"field":"containers[app].env[FAR]","kind":"Service","name":"far","named":true,"namespace":"other"}`, // Nobody follows that namespace, so nothing says whether it is there.
		`{"field":"containers[app].env[WEB_HOST]","kind":"Service","name":"web","named":true,"namespace":"shop"}`,
		`{"field":"volumeClaimTemplates[data]","kind":"PersistentVolumeClaim","name":"data-queue-0","namespace":"shop"}`,
		`"workloads":["apps/Deployment//web"]`, `"unreadServices":1`, `"claimedBy":"data/postgres"`,
		`{"host":"shop.test","index":0,"paths":1,"port":80,"secure":true,"service":"web","there":true}`,
		`{"host":"old.test","index":1,"paths":1,"port":80,"secure":false,"service":"removed","there":false}`,
		`"claimedBy":"edge/gateway"`, `"points":[{"ip":"192.0.2.4"}]`,
	)
	for _, no := range []string{"unrelated", "secretly"} {
		if strings.Contains(got, no) {
			t.Errorf("%s is told: %s", no, got)
		}
	}
	synctest.Wait()
	p.server.Requests()

	// Another Service takes the place of one, and one goes.
	p.put("Service", "db", "data/mysql", service("db"))
	p.says(t, `"claimedBy":"data/mysql"`)
	p.server.Object("/api/v1/namespaces/shop/services/web", nil)
	p.says(t, `"service":"web","there":false`)
	synctest.Wait()
	if counts, _ := p.server.Requests(); len(counts) != 0 {
		t.Errorf("a change cost %v", counts)
	}
}

// Where nobody may read Services, only a name that the DNS of a cluster alone gives is one.
func TestARefusedKindMakesNoConnection(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p := newPath(t, "services")
		p.put("Deployment", "web", "", deployment("web", container(variable("API_HOST", "api:80"), variable("DB", "db.shop.svc"))))
		p.put("Service", "api", "", service("api"))
		p.put("Ingress", "shop", "", fields{"spec": fields{"rules": []any{route("shop.test", "api")}}})
		p.open(t.Context())
		defer p.session.Close()
		got := p.says(t, `"services":{"needs":"list and watch services in shop","state":"denied"}`, `"kind":"Service","name":"db","named":true`, `"unreadServices":1`, `"secure":false,"service":"api"}`)
		if strings.Contains(got, `"kind":"Service","name":"api","named"`) || strings.Contains(got, `"there"`) {
			t.Error(got)
		}
	})
}

// A line that was there does not go away with the Service at its end, and a Service of the set is missed from the start.
func TestALineStaysWhenItsServiceIsGone(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p := newPath(t, "")
		p.put("Deployment", "web", "", deployment("web", container(variable("CACHE_URL", "redis://cache:6379"), variable("OTHER_HOST", "other"), variable("NEVER_HOST", "never"), variable("LOST_HOST", "lost"))))
		p.put("Service", "cache", "", service("cache"))
		p.put("Service", "other", "data/other", service("other"))
		p.name("v1", "Service", "lost")
		p.open(t.Context())
		defer p.session.Close()
		gone := func(field, name string) string {
			return fmt.Sprintf(`{"field":"containers[app].env[%s]","kind":"Service","missing":true,"name":"%s","named":true,"namespace":"shop"}`, field, name)
		}
		if got := p.says(t, `"name":"cache","named":true`, gone("LOST_HOST", "lost")); strings.Contains(got, "never") {
			t.Error(got)
		}
		p.server.Object("/api/v1/namespaces/shop/services/cache", nil)
		p.server.Object("/api/v1/namespaces/shop/services/other", nil)
		p.says(t, gone("CACHE_URL", "cache"), gone("OTHER_HOST", "other"))
	})
}

func TestAPortThatIsNotThereIsTold(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p := newPath(t, "")
		p.put("Service", "web", "", fields{"spec": fields{"selector": fields{"app": "web"}, "ports": []any{fields{"name": "web", "port": 80, "targetPort": "http"}, fields{"name": "admin", "port": 81, "targetPort": "admin"}, fields{"name": "raw", "port": 82, "targetPort": 9000}}}})
		to := func(port fields) any {
			return fields{"http": fields{"paths": []any{fields{"backend": fields{"service": fields{"name": "web", "port": port}}}}}}
		}
		p.put("Ingress", "shop", "", fields{"spec": fields{"rules": []any{to(fields{"number": 80}), to(fields{"name": "admin"}), to(fields{"number": 8081}), to(fields{"name": "http"})}}})
		// The cluster says which ports the Pods have. No template does: a container can be put into a Pod later.
		slice := func(name string, ready bool, ports ...string) {
			listed := []any{}
			for _, port := range ports {
				listed = append(listed, fields{"name": port, "port": 8080})
			}
			p.put("EndpointSlice", name, "x/none", fields{"labels": fields{"kubernetes.io/service-name": "web"}, "ports": listed, "endpoints": []any{fields{"conditions": fields{"ready": ready}, "targetRef": fields{"kind": "Pod", "name": name, "uid": name}}}})
		}
		slice("web-1", true, "web")
		p.open(t.Context())
		defer p.session.Close()
		lacks := func(of int, names ...string) string {
			return fmt.Sprintf(`"noPort":[{"at":1,"names":["%s"],"of":%d,"pods":%d,"port":"admin"}]`, strings.Join(names, `","`), of, len(names))
		}
		got := p.says(t, lacks(1, "web-1"), `{"index":2,"noPort":true,"paths":1,"port":8081,`, `{"index":3,"noPort":true,"paths":1,"port":"http",`)
		if n := strings.Count(got, `"noPort":true`); n != 2 {
			t.Errorf("%d rules lead to no port: %s", n, got)
		}
		// One that is not ready does not count, and says nothing against it.
		slice("web-2", false, "web", "admin")
		p.says(t, lacks(1, "web-1"), `"notReady":1`)
		// Of two workloads one can have the port, and the other not.
		slice("web-2", true, "web", "admin")
		p.says(t, lacks(2, "web-1"), `"notReady":0`)
		slice("web-1", true, "web", "admin")
		p.says(t, `"noPort":[]`)
		// Where none is ready, the ones that are not say it.
		slice("web-1", false, "web")
		slice("web-2", false, "web")
		p.says(t, lacks(2, "web-1", "web-2"), `"notReady":2`)
		// Without a Pod nobody can say it.
		p.server.Object("/apis/discovery.k8s.io/v1/namespaces/shop/endpointslices/web-1", nil)
		p.server.Object("/apis/discovery.k8s.io/v1/namespaces/shop/endpointslices/web-2", nil)
		p.says(t, `"noPort":[]`, `"notReady":0`)
	})
}

// A Service can pick Pods that the set did not bring. They answer its requests too.
func TestPodsOfOthersBehindAServiceAreTold(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p := newPath(t, "")
		p.put("Service", "web", "", service("web"))
		var ends []any
		for name, of := range map[string]string{"web": "", "canary": "edge/canary"} {
			p.put("Deployment", name, of, deployment("web", container()))
			p.put("ReplicaSet", name+"-1", "x/none", fields{"ownerReferences": []any{fields{"apiVersion": "apps/v1", "kind": "Deployment", "name": name, "uid": "Deployment/" + name, "controller": true}}, "spec": fields{"replicas": 1}})
			p.put("Pod", name+"-1-a", "x/none", fields{"ownerReferences": []any{fields{"apiVersion": "apps/v1", "kind": "ReplicaSet", "name": name + "-1", "uid": "ReplicaSet/" + name + "-1", "controller": true}}, "status": fields{"phase": "Running"}})
			ends = append(ends, fields{"conditions": fields{"ready": of == ""}, "targetRef": fields{"kind": "Pod", "name": name + "-1-a", "uid": "Pod/" + name + "-1-a"}})
		}
		p.put("EndpointSlice", "web-1", "x/none", fields{"labels": fields{"kubernetes.io/service-name": "web"}, "endpoints": ends})
		p.open(t.Context())
		defer p.session.Close()
		p.says(t, `"others":[{"claimedBy":"edge/canary","kind":"Deployment","name":"canary","pods":1,"ready":0,"uid":"Deployment/canary"}]`, `"notReady":1`)
	})
}

// Nobody follows a CronJob, a ConfigMap or a Secret. They are read by name, and again when somebody opens a page or has a reason to doubt.
func TestWhatNobodyFollowsIsReadAgain(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p := newPath(t, "")
		from := fields{"containers": []any{fields{"name": "app", "image": "registry.test/shop/web:1", "envFrom": []any{fields{"configMapRef": fields{"name": "settings"}}}}}}
		p.put("Deployment", "web", "", deployment("web", from))
		p.put("CronJob", "nightly", "", fields{"spec": fields{"jobTemplate": fields{"spec": fields{"template": fields{"spec": from}}}}})
		p.put("ConfigMap", "settings", "", fields{"data": fields{"k": canary}})
		p.put("ConfigMap", "beside", "", fields{})
		p.open(t.Context())
		defer p.session.Close()
		got := p.says(t, `"images":["registry.test/shop/web:1"]`)
		if n := strings.Count(got, `{"field":"containers[app].envFrom","kind":"ConfigMap","name":"settings","namespace":"shop"}`); n != 2 {
			t.Errorf("%d workloads need it: %s", n, got)
		}
		absent := func(name string) string {
			return `"kind":"ConfigMap","name":"` + name + `","namespace":"shop","state":"absent"`
		}

		// A Pod that misses a thing has that one asked for again, and nothing else, however often it says so.
		p.server.Object("/api/v1/namespaces/shop/configmaps/beside", nil)
		p.session.Recheck(manifests.Opened)
		if got := string(p.read(t.Context())); strings.Contains(got, absent("beside")) {
			t.Error("a new answer was asked for again")
		}
		synctest.Wait()
		p.server.Requests()
		p.put("ReplicaSet", "web-1", "x/none", fields{"ownerReferences": []any{fields{"uid": "Deployment/web", "controller": true}}, "spec": fields{"replicas": 1}})
		down := deployment("web", from)
		down["apiVersion"], down["kind"], down["metadata"] = "apps/v1", "Deployment", fields{"name": "web", "namespace": "shop", "uid": "Deployment/web"}
		down["status"] = fields{"replicas": 1, "updatedReplicas": 1, "unavailableReplicas": 1}
		p.server.Object("/apis/apps/v1/namespaces/shop/deployments/web", down)
		fails := func(reason, message string) {
			p.put("Pod", "web-a", "x/none", fields{"ownerReferences": []any{fields{"uid": "ReplicaSet/web-1", "controller": true}}, "status": fields{"phase": "Pending", "containerStatuses": []any{fields{"name": "app", "ready": false, "state": fields{"waiting": fields{"reason": reason, "message": message}}}}}})
			p.says(t, `"reason":"`+reason+`"`)
			synctest.Wait()
		}
		for range 5 {
			fails("CrashLoopBackOff", "")
			fails("CreateContainerConfigError", `configmap "settings" not found`)
		}
		time.Sleep(29 * time.Second)
		p.read(t.Context())
		if counts, _ := p.server.Requests(); len(counts) > 1 || len(counts) == 1 && slices.Max(slices.Collect(maps.Values(counts))) > 1 {
			t.Errorf("a Pod that crashes cost %v", counts)
		}
		p.server.Object("/api/v1/namespaces/shop/configmaps/settings", nil)
		fails("CrashLoopBackOff", "")
		fails("CreateContainerConfigError", `configmap "settings" not found`)
		time.Sleep(30 * time.Second)
		if got := p.says(t, absent("settings")); strings.Contains(got, absent("beside")) {
			t.Error(got)
		}

		// Somebody opens the page.
		p.session.Recheck(manifests.Opened)
		p.says(t, absent("beside"))
	})
}

// Nobody tells when a right comes back. What was refused is asked for again when somebody opens the page, and not by itself.
func TestARightThatCameBackIsSeenWhenThePageIsOpened(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p := newPath(t, "")
		var allowed atomic.Bool
		p.server.Deny = func(request string) bool {
			return !allowed.Load() && (strings.Contains(request, "services") || strings.Contains(request, "configmaps"))
		}
		p.put("Deployment", "web", "", deployment("web", container()))
		p.put("Service", "web", "", service("web"))
		p.put("ConfigMap", "settings", "", fields{})
		p.open(t.Context())
		defer p.session.Close()
		p.says(t, `"needs":"get services/web in shop"`, `"needs":"get configmaps/settings in shop"`, `"services":{"needs":"get services/web in shop","state":"denied"}`)
		synctest.Wait() // The first watches have all begun.
		allowed.Store(true)
		p.server.Requests()
		time.Sleep(time.Hour)
		synctest.Wait()
		if counts, _ := p.server.Requests(); len(counts) != 0 {
			t.Errorf("nobody looked, and it asked %v", counts)
		}
		p.session.Recheck(manifests.Opened)
		if got := p.says(t, `"kind":"Service","name":"web"`, `"endpoints"`); strings.Contains(got, "needs\":\"") {
			t.Errorf("still refused: %s", got)
		}
	})
}

// A refusal can stand in any part of an answer. Wherever it does, the answer has to say when it was refused, because that has a page ask again when it opens.
func TestARefusalAnywhereIsToldAndAskedForAgain(t *testing.T) {
	const claims = "persistentvolumeclaims"
	for _, resource := range []string{"pods", "services", "deployments", "replicasets", "statefulsets", "endpointslices", "ingresses", "poddisruptionbudgets", "horizontalpodautoscalers", "configmaps", claims} {
		t.Run(resource, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				p := newPath(t, "")
				p.server.Serve("v1", "PersistentVolumeClaim", claims, true)
				var allowed atomic.Bool
				p.server.Deny = func(request string) bool { return !allowed.Load() && strings.Contains(request, resource) }
				keeps := deployment("db", container())
				keeps["spec"].(fields)["template"].(fields)["spec"].(fields)["volumes"] = []any{fields{"name": "data", "persistentVolumeClaim": fields{"claimName": "data"}}}
				p.put("Deployment", "web", "", deployment("web", container()))
				p.put("StatefulSet", "db", "", keeps)
				p.put("Service", "web", "", service("web"))
				p.put("ConfigMap", "settings", "", fields{})
				p.open(t.Context())
				defer p.session.Close()
				p.says(t, `"state":"denied"`)
				var told struct {
					RefusedAt string
					Objects   []struct{ State, At string }
				}
				if err := json.Unmarshal(p.read(t.Context()), &told); err != nil {
					t.Fatal(err)
				}
				for _, object := range told.Objects {
					if object.State == "denied" {
						told.RefusedAt = object.At
					}
				}
				if told.RefusedAt == "" {
					t.Error("nothing says when it was refused")
				}
				allowed.Store(true)
				time.Sleep(2 * time.Second)
				p.session.Recheck(manifests.Opened)
				for range 5 { // One table can lead to the next.
					p.read(t.Context())
					time.Sleep(time.Second)
					synctest.Wait()
				}
				if got := string(p.read(t.Context())); strings.Contains(got, `"state":"denied"`) || strings.Contains(got, "refusedAt") {
					t.Errorf("still refused: %s", got)
				}
			})
		})
	}
}

// A right that did not come back costs one question for each thing, at each opening and not more often than every second.
func TestWhatStaysRefusedIsAskedForOnceAtEachOpening(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p := newPath(t, "services")
		p.put("Deployment", "web", "", deployment("web", container()))
		p.put("Service", "web", "", service("web"))
		p.server.Deny = func(request string) bool { return strings.Contains(request, "services") }
		p.open(t.Context())
		defer p.session.Close()
		p.says(t, `"services":{"needs":"get services/web in shop","state":"denied"}`)
		time.Sleep(11 * time.Second)
		p.server.Requests()
		for range 5 {
			p.session.Recheck(manifests.Opened)
			p.read(t.Context())
			synctest.Wait()
		}
		counts, _ := p.server.Requests()
		if counts["list services in shop"] != 1 || counts["get services/web in shop metadata"] != 1 || len(counts) != 2 {
			t.Errorf("five openings asked %v", counts)
		}
	})
}

// A name in the DNS has no endpoints by nature.
func TestAServiceThatIsANameHasNoEndpoints(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p := newPath(t, "")
		p.put("Service", "ext", "", fields{"spec": fields{"type": "ExternalName", "externalName": "db.example.com"}})
		p.open(t.Context())
		defer p.session.Close()
		if got := p.says(t, `"externalName":"db.example.com"`); strings.Contains(got, `"endpoints"`) {
			t.Error(got)
		}
	})
}

// The name of a variable can say that its text is a host. Only a Service that is there makes a connection of it.
func TestAVariableThatIsCalledAHostNamesAService(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p := newPath(t, "")
		two := fields{"containers": []any{
			fields{"name": "app", "env": []any{variable("DB_HOST", "db"), variable("OTHER_HOST", "not-there"), variable("SELF_HOST", "web"), variable("SMTP_SERVER_LOGIN", "admin"), variable("ADMIN", "admin")}},
			fields{"name": "side", "env": []any{variable("DB_ADDR", "db:80"), variable("CACHE_HOST", "cache")}},
		}}
		p.put("Deployment", "web", "", deployment("web", two))
		p.put("Service", "web", "", service("web"))
		for _, name := range []string{"db", "cache", "admin"} {
			p.put("Service", name, "data/other", service(name))
		}
		p.open(t.Context())
		defer p.session.Close()
		got := p.says(t, `"uses":{"items":[{"field":"containers[app].env[DB_HOST]","kind":"Service","name":"db","named":true,"namespace":"shop"},{"field":"containers[side].env[CACHE_HOST]","kind":"Service","name":"cache","named":true,"namespace":"shop"}],"more":0,"unreadClaims":0,"unreadServices":0}`)
		if strings.Contains(got, "not-there") || strings.Contains(got, `"name":"admin"`) {
			t.Error(got)
		}
	})
}

// `DB_HOST=db.data` names a Service of another namespace. It is a link where that one was read, and unread elsewhere.
func TestAHostWithItsNamespaceIsLookedForThere(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p := newPath(t, "")
		p.put("Deployment", "web", "", deployment("web", container(variable("DB_HOST", "db.data"), variable("GONE_HOST", "gone.data"), variable("FAR_HOST", "far.prod"), variable("MAIL_HOST", "example.com"))))
		p.namespaces = []string{"shop", "data", "prod"}
		p.put("Service", "web", "", service("web"))
		p.set.Objects = append(p.set.Objects, manifests.Planned{Object: manifests.Object{APIVersion: "v1", Kind: "Service", Namespace: "data", Name: "front"}})
		for _, name := range []string{"front", "db"} {
			p.server.Object("/api/v1/namespaces/data/services/"+name, fields{"apiVersion": "v1", "kind": "Service", "metadata": fields{"name": name, "namespace": "data", "uid": name}})
		}
		p.open(t.Context())
		defer p.session.Close()
		if got := p.says(t, `{"field":"containers[app].env[DB_HOST]","kind":"Service","name":"db","named":true,"namespace":"data"}`, `"unreadServices":1`); strings.Contains(got, `"gone"`) {
			t.Error(got)
		}
	})
}

// Only the names of the namespaces tell `db.prod` from `example.com`. Without them nobody says that nothing is there.
func TestAHostOfTwoPartsIsUnreadWhereNobodyKnowsTheNamespaces(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p := newPath(t, "")
		p.put("Deployment", "web", "", deployment("web", container(variable("DB_HOST", "db.prod"), variable("MAIL_HOST", "example.com"), variable("SITE", "https://docs.org"), variable("API", "https://api.payments"))))
		p.open(t.Context())
		defer p.session.Close()
		p.says(t, `"unreadServices":3`)
	})
}

// Without a Service of its own a release follows none, and says so where a text names one.
func TestAnAddressThatNobodyCanLookForIsUnread(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p := newPath(t, "")
		p.put("Deployment", "worker", "", deployment("worker", container(variable("DB", "http://db:80"), variable("CACHE_HOST", "cache"), variable("ROLE", "worker"))))
		p.put("Service", "db", "data/postgres", service("db"))
		p.put("StatefulSet", "queue", "", fields{"spec": fields{"replicas": 1, "volumeClaimTemplates": []any{fields{"metadata": fields{"name": "data"}}}}})
		p.open(t.Context())
		defer p.session.Close()
		if got := p.says(t, `"unreadClaims":0,"unreadServices":2`, `"unreadClaims":1,"unreadServices":0`); strings.Contains(got, `"db"`) {
			t.Error(got)
		}
	})
}

// Each namespace stands for itself: one that nobody may read hides nothing of the others.
func TestARefusedNamespaceHidesNoOther(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p := newPath(t, "")
		p.server.Deny = func(request string) bool {
			return request == "list ingresses in closed" || request == "list services in closed"
		}
		p.put("Service", "web", "", service("web"))
		p.put("Ingress", "edge", "edge/gateway", fields{"spec": fields{"rules": []any{route("shop.test", "web")}}})
		p.set.Objects = append(p.set.Objects, manifests.Planned{Object: manifests.Object{APIVersion: "v1", Kind: "Service", Namespace: "closed", Name: "api"}})
		p.server.Object("/api/v1/namespaces/closed/services/api", fields{"apiVersion": "v1", "kind": "Service", "metadata": fields{"name": "api", "namespace": "closed", "uid": "u"}})
		p.open(t.Context())
		defer p.session.Close()
		p.says(t, `"claimedBy":"edge/gateway"`, `"ingresses":{"gaps":[{"namespace":"closed","needs":"list and watch ingresses.networking.k8s.io in closed","state":"denied"}],"state":"known"`,
			`"services":{"gaps":[{"namespace":"closed","needs":"list and watch services in closed","state":"denied"}],"state":"known"`)
	})
}

// The lists of an answer end, and it says how much they leave out.
func TestThePathOfALargeSetEnds(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p := newPath(t, "")
		large(p)
		p.open(t.Context())
		defer p.session.Close()
		got := p.says(t, `"moreRules":1`)
		if n := strings.Count(got, `"kind":"ConfigMap"`) + strings.Count(got, `"kind":"Secret"`); n != 2000 {
			t.Errorf("%d objects are named", n)
		}
		if !strings.Contains(got, `"more":2,"unread`) || len(got) > 1<<20 {
			t.Errorf("%d bytes", len(got))
		}
	})
}

// large is 500 objects: 250 workloads that name 32 objects each, 249 Services and an Ingress with 51 rules.
func large(p *path) {
	var from, rules []any
	for i := range 16 {
		from = append(from, fields{"configMapRef": fields{"name": fmt.Sprintf("settings-%d", i)}}, fields{"secretRef": fields{"name": fmt.Sprintf("secret-%d", i)}})
	}
	for i := range 250 {
		name := fmt.Sprintf("app-%03d", i)
		p.put("Deployment", name, "", deployment(name, fields{"containers": []any{fields{"name": "app", "envFrom": from}}}))
		if i != 0 {
			p.put("Service", name, "", service(name))
		}
		if i <= 50 {
			rules = append(rules, route(name+".test", name))
		}
	}
	p.put("Ingress", "shop", "", fields{"spec": fields{"rules": rules}})
}

func BenchmarkReadLarge(b *testing.B) { readLarge(b, 0) }

// One Deployment changes before each read.
func BenchmarkReadLargeWithVariables(b *testing.B) { readLarge(b, 100) }

func readLarge(b *testing.B, variables int) {
	p := newPath(b, "")
	large(p)
	var env []any
	for i := range variables {
		env = append(env, variable(fmt.Sprintf("SETTING_NUMBER_%d", i), "http://app-001:80/some/path"))
	}
	change := func(i int) {
		name := fmt.Sprintf("app-%03d", i%250)
		body := deployment(name, container(env...))
		body["apiVersion"], body["kind"] = "apps/v1", "Deployment"
		body["metadata"] = fields{"name": name, "namespace": "shop", "uid": "Deployment/" + name, "generation": i}
		p.server.Object("/apis/apps/v1/namespaces/shop/deployments/"+name, body)
	}
	if variables != 0 {
		for i := range 250 {
			change(i)
		}
	}
	p.open(b.Context())
	defer p.session.Close()
	size := len(p.read(b.Context()))
	n := 0
	for b.Loop() {
		if variables != 0 {
			b.StopTimer()
			change(n)
			for told := false; !told; { // The reader has it.
				<-p.news
				told = true
			}
			b.StartTimer()
		}
		n++
		p.read(b.Context())
	}
	b.ReportMetric(float64(size), "bytes")
}
