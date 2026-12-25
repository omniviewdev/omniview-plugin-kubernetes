package manifests_test

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
)

// canary stands for whatever a program, an event or a manifest wrote.
const canary = "canary-7f3a"

type rolling struct {
	*testing.T
	server *kubetest.Server
	at     *manifests.Rollout
	news   chan struct{}
}

func openRollout(t *testing.T, deny string) *rolling {
	r := &rolling{t, kubetest.InMemory(t), nil, make(chan struct{}, 1)}
	for _, kind := range [][3]string{
		{"v1", "Pod", "pods"}, {"apps/v1", "Deployment", "deployments"}, {"apps/v1", "ReplicaSet", "replicasets"}, {"apps/v1", "StatefulSet", "statefulsets"},
		{"apps/v1", "DaemonSet", "daemonsets"}, {"apps/v1", "ControllerRevision", "controllerrevisions"}, {"batch/v1", "Job", "jobs"},
	} {
		r.server.Serve(kind[0], kind[1], kind[2], true)
	}
	r.server.Deny = func(request string) bool { return deny != "" && strings.HasPrefix(request, "list "+deny) }
	from, err := kubetest.Connect(r.server.Config)
	if err != nil {
		t.Fatal(err)
	}
	r.at = manifests.OpenRollout(t.Context(), from, func(int) time.Duration { return time.Millisecond }, func() {
		select {
		case r.news <- struct{}{}:
		default:
		}
	})
	t.Cleanup(r.at.Close)
	return r
}

type fields = map[string]any

func (r *rolling) put(group, kind, name, owner string, more fields) {
	metadata := fields{"name": name, "uid": name, "namespace": "shop", "creationTimestamp": "2026-12-25T00:00:00Z"}
	if owner != "" {
		metadata["ownerReferences"] = []any{fields{"uid": owner, "controller": true}}
	}
	body := fields{"apiVersion": group, "metadata": metadata}
	for _, name := range []string{"labels", "annotations", "generation"} {
		if more[name] != nil {
			metadata[name] = more[name]
		}
	}
	for _, name := range []string{"spec", "status", "revision", "data"} {
		if more[name] != nil {
			body[name] = more[name]
		}
	}
	body["kind"] = map[string]string{"pods": "Pod", "deployments": "Deployment", "replicasets": "ReplicaSet", "statefulsets": "StatefulSet", "daemonsets": "DaemonSet", "controllerrevisions": "ControllerRevision", "jobs": "Job"}[kind]
	root := "/apis/" + group
	if group == "v1" {
		root = "/api/v1"
	}
	r.server.Object(root+"/namespaces/shop/"+kind+"/"+name, body)
}

// pod is one whose container is in this state: ready, oom, image or probe.
func (r *rolling) pod(name, owner, hash, state string) {
	container := fields{"name": "app", "ready": state == "ready", "restartCount": 0, "state": fields{"running": fields{}}}
	switch state {
	case "oom":
		container["restartCount"], container["state"] = 3, fields{"waiting": fields{"reason": "CrashLoopBackOff", "message": canary}}
		container["lastState"] = fields{"terminated": fields{"exitCode": 137, "reason": "OOMKilled", "message": canary}}
	case "image":
		container["state"] = fields{"waiting": fields{"reason": "ImagePullBackOff", "message": canary + ": not found"}}
	}
	r.put("v1", "pods", name, owner, fields{
		"labels": fields{"controller-revision-hash": hash},
		"spec":   fields{"nodeName": "n1", "containers": []any{fields{"name": "app", "image": "user:" + canary + "@registry.test/app", "env": []any{fields{"name": "P", "value": canary}}}}},
		"status": fields{"phase": "Running", "message": canary, "startTime": "2026-12-25T00:00:00Z", "containerStatuses": []any{container}, "conditions": []any{
			fields{"type": "Ready", "status": map[bool]string{true: "True", false: "False"}[state == "ready"], "message": canary, "lastTransitionTime": "2026-12-25T00:00:00Z"},
		}},
	})
}

func (r *rolling) read(of ...manifests.Rolling) string {
	r.Helper()
	state, err := r.at.Read(r.Context(), of)
	if err != nil {
		r.Fatal(err)
	}
	body, _ := json.Marshal(state)
	if strings.Contains(string(body), canary) {
		r.Errorf("a foreign text is told: %s", body)
	}
	return string(body)
}

// until reads again at each news. Nothing here sleeps.
func (r *rolling) until(want string, of ...manifests.Rolling) string {
	r.Helper()
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	for {
		got := r.read(of...)
		if strings.Contains(got, want) {
			return got
		}
		select {
		case <-r.news:
		case <-ctx.Done():
			r.Fatalf("%s\nwant %s", got, want)
		}
	}
}

func (r *rolling) says(body string, parts ...string) {
	r.Helper()
	for _, part := range parts {
		if !strings.Contains(body, part) {
			r.Errorf("%s\nwithout %s", body, part)
		}
	}
}

func of(version, kind, name string) manifests.Rolling {
	return manifests.Rolling{Object: manifests.Object{APIVersion: version, Kind: kind, Name: name, Namespace: "shop"}, ID: "id/" + name}
}

func TestADeploymentHasASideForEachReplicaSet(t *testing.T) {
	r := openRollout(t, "")
	r.put("apps/v1", "deployments", "web", "", fields{"generation": 2, "spec": fields{"replicas": 30}, "status": fields{"observedGeneration": 2}})
	for revision, name := range map[string]string{"1": "web-1", "2": "web-2"} {
		r.put("apps/v1", "replicasets", name, "web", fields{"annotations": fields{"deployment.kubernetes.io/revision": revision}, "spec": fields{"replicas": 25}})
	}
	for i := range 25 {
		r.pod(fmt.Sprintf("old-%02d", i), "web-1", "", "ready")
		r.pod(fmt.Sprintf("new-%02d", i), "web-2", "", map[bool]string{true: "oom", false: "image"}[i < 22])
	}
	got := r.read(of("apps/v1", "Deployment", "web"))
	r.says(got, `"id":"id/web"`, `"sided":true`, `"state":"known"`,
		`"new":{"causes":[{"count":22,"reason":"OOMKilled"},{"count":3,"reason":"ImagePullBackOff"}],"desired":30,"failing":25,`,
		`"container":"app","created":"2026-12-25T00:00:00Z","ended":"OOMKilled","exitCode":137,"name":"new-00","node":"n1","reason":"CrashLoopBackOff","restarts":3,"uid":"new-00","word":"failing"`,
		`"old":{"causes":[],"desired":25,"failing":0,`)
	if n := strings.Count(got, `"more":5`); n != 2 {
		t.Errorf("each side lists 20 of 25: %s", got)
	}
	if n := strings.Count(got, `"uid"`); n != 40 {
		t.Errorf("%d Pods are listed", n)
	}

	r.server.Object("/api/v1/namespaces/shop/pods/new-24", nil)
	r.pod("new-23", "web-2", "", "ready")
	r.until(`"failing":23`, of("apps/v1", "Deployment", "web"))
}

func TestTheImageSaysWhyInOurWords(t *testing.T) {
	r := openRollout(t, "")
	r.put("v1", "pods", "x", "", nil)
	r.pod("x", "", "", "image")
	r.says(r.read(of("v1", "Pod", "x")), `"why":"The registry has no such image."`, `"sided":false`, `"old":null`)
}

func TestASetHasASideForEachRevision(t *testing.T) {
	r := openRollout(t, "")
	set := func(observed int) {
		r.put("apps/v1", "statefulsets", "db", "", fields{"generation": 2, "spec": fields{"replicas": 3}, "status": fields{"observedGeneration": observed, "updateRevision": "db-new"}})
	}
	set(2)
	r.pod("db-0", "db", "db-old", "ready")
	r.pod("db-1", "db", "db-old", "ready")
	r.pod("db-2", "db", "db-new", "oom")
	db := of("apps/v1", "StatefulSet", "db")
	r.says(r.read(db), `"sided":true`, `"new":{"causes":[{"count":1,"reason":"OOMKilled"}],"desired":3,"failing":1`, `"old":{"causes":[],"desired":2,"failing":0`)
	// The controller did not see the last change, so what it calls new is not.
	set(1)
	r.says(r.until(`"sided":false`, db), `"old":null`, `"total":3`)
}

func TestADaemonSetHasSidesWithTheRightToSeeItsRevisions(t *testing.T) {
	agent := of("apps/v1", "DaemonSet", "agent")
	for deny, want := range map[string][]string{
		"":                    {`"sided":true`, `"desired":2,"failing":1`, `"old":{"causes":[],"desired":1`},
		"controllerrevisions": {`"sided":false`, `"state":"known"`, `"old":null`, `"total":2`},
		"pods":                {`{"items":[],"more":0`, `"state":"denied"`, `"needs":"list and watch pods in shop"`},
	} {
		r := openRollout(t, deny)
		r.put("apps/v1", "daemonsets", "agent", "", fields{"generation": 1, "status": fields{"observedGeneration": 1, "desiredNumberScheduled": 2}})
		for i, hash := range []string{"aaa", "bbb"} {
			r.put("apps/v1", "controllerrevisions", "agent-"+hash, "agent", fields{"revision": i + 1, "labels": fields{"controller-revision-hash": hash}, "data": fields{"env": canary}})
		}
		r.pod("agent-1", "agent", "aaa", "ready")
		r.pod("agent-2", "agent", "bbb", "oom")
		r.says(r.read(agent), want...)
	}
}

func TestAHookKeepsItsLastState(t *testing.T) {
	r := openRollout(t, "")
	r.put("batch/v1", "jobs", "migrate", "", fields{"spec": fields{"backoffLimit": 2}, "status": fields{"failed": 1}})
	r.pod("migrate-1", "migrate", "", "oom")
	hook := of("batch/v1", "Job", "migrate")
	hook.Hook, hook.UID = "pre-upgrade", "migrate"
	r.says(r.read(hook), `"hook":"pre-upgrade"`, `"attempts":{"failed":1,"limit":3}`, `"sided":false`, `"reason":"CrashLoopBackOff"`)
	r.server.Object("/apis/batch/v1/namespaces/shop/jobs/migrate", nil)
	r.server.Object("/api/v1/namespaces/shop/pods/migrate-1", nil)
	r.put("batch/v1", "jobs", "other", "", nil)
	<-r.news
	r.says(r.read(hook), `"reason":"CrashLoopBackOff"`)

	// A Job of the name that the run did not make is not its hook.
	hook.UID = "another"
	r.put("batch/v1", "jobs", "migrate", "", nil)
	fresh := openRollout(t, "")
	fresh.put("batch/v1", "jobs", "migrate", "", nil)
	if got := fresh.read(hook); got != `{"items":[],"more":0,"state":"known"}` {
		t.Error(got)
	}
}

func TestARolloutIsBounded(t *testing.T) {
	r := openRollout(t, "")
	var all []manifests.Rolling
	for i := range 25 {
		name := fmt.Sprintf("s%02d", i)
		r.put("apps/v1", "statefulsets", name, "", fields{"spec": fields{"replicas": 15}})
		for j := range 15 {
			r.pod(fmt.Sprintf("%s-%02d", name, j), name, "", map[bool]string{true: "oom", false: "ready"}[i == 24])
		}
		all = append(all, of("apps/v1", "StatefulSet", name))
	}
	got := r.read(all...)
	if n := strings.Count(got, `"uid"`); n != 200 {
		t.Errorf("%d Pods are listed", n)
	}
	if !strings.HasPrefix(got, `{"items":[{"id":"id/s24"`) || !strings.HasSuffix(got, `"more":5,"state":"known"}`) {
		t.Errorf("%.80s … %s", got, got[len(got)-60:])
	}
	if requests, _ := r.server.Requests(); requests["list pods in shop"] != 1 {
		t.Errorf("%v", requests)
	}
}
