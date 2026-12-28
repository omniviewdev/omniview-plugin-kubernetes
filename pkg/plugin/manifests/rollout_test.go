package manifests_test

import (
	"context"
	_ "embed"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"testing"
	"testing/synctest"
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
	r.at = manifests.OpenRollout(t.Context(), from, time.Now().Add(-time.Hour), func(int) time.Duration { return time.Millisecond }, func() {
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
		`"new":{"causes":[{"count":22,"reason":"OOMKilled"},{"count":3,"reason":"ImagePullBackOff"}],"desired":30,"done":0,"failing":25,`,
		`"container":"app","created":"2026-12-25T00:00:00Z","ended":"OOMKilled","exitCode":137,"name":"new-00","node":"n1","reason":"OOMKilled","restarts":3,"uid":"new-00","word":"failing"`,
		`"old":{"causes":[],"desired":25,"done":25,"failing":0,`)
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
	r.says(r.read(db), `"sided":true`, `"new":{"causes":[{"count":1,"reason":"OOMKilled"}],"desired":3,"done":0,"failing":1`, `"old":{"causes":[],"desired":2,"done":2,"failing":0`)
	// The controller did not see the last change, so what it calls new is not.
	set(1)
	r.says(r.until(`"sided":false`, db), `"old":null`, `"total":3`)
}

func TestADaemonSetHasSidesWithTheRightToSeeItsRevisions(t *testing.T) {
	agent := of("apps/v1", "DaemonSet", "agent")
	for deny, want := range map[string][]string{
		"":                    {`"sided":true`, `"desired":2,"done":0,"failing":1`, `"old":{"causes":[],"desired":1`},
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
	r.says(r.read(hook), `"hook":"pre-upgrade"`, `"attempts":{"failed":1,"limit":3}`, `"sided":false`, `"reason":"OOMKilled"`)
	r.server.Object("/apis/batch/v1/namespaces/shop/jobs/migrate", nil)
	r.server.Object("/api/v1/namespaces/shop/pods/migrate-1", nil)
	r.put("batch/v1", "jobs", "other", "", nil)
	<-r.news
	r.says(r.read(hook), `"reason":"OOMKilled"`)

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

// recorded is the status of one Pod, state after state: without a probe, it runs for four seconds and ends with exit code 1.
//
//go:embed testdata/crash.json
var recorded []byte

var instants = regexp.MustCompile(`20\d\d-\d\d-\d\dT\d\d:\d\d:\d\dZ`)

// aged moves the times of a status, so that the last of them was this long ago.
func aged(status json.RawMessage, ago time.Duration) (out fields) {
	last := time.Time{}
	for _, text := range instants.FindAllString(string(status), -1) {
		if at, _ := time.Parse(time.RFC3339, text); at.After(last) {
			last = at
		}
	}
	by := time.Now().Add(-ago).Sub(last)
	_ = json.Unmarshal(instants.ReplaceAllFunc(status, func(text []byte) []byte {
		at, _ := time.Parse(time.RFC3339, string(text))
		return []byte(at.Add(by).UTC().Format(time.RFC3339))
	}), &out)
	return out
}

func states(t *testing.T) (out []json.RawMessage) {
	if err := json.Unmarshal(recorded, &out); err != nil || len(out) != 10 {
		t.Fatal(len(out), err)
	}
	return out
}

func (r *rolling) crashing(status fields, spec fields) manifests.Rolling {
	r.put("apps/v1", "statefulsets", "web", "", fields{"spec": spec})
	r.put("v1", "pods", "web-0", "web", fields{"status": status})
	return of("apps/v1", "StatefulSet", "web")
}

// Between two crashes the Pod is ready, and a run that ended then would look like one that went well.
func TestACrashIsNotForgottenWhileItRunsAgain(t *testing.T) { synctest.Test(t, crashedAndRunsAgain) }

func crashedAndRunsAgain(t *testing.T) {
	r := openRollout(t, "")
	// The end, the pause after it and the next run are one failure, with one word.
	const crashed = `"causes":[{"count":1,"reason":"Crashed"}]`
	for i, status := range states(t) {
		web := r.crashing(aged(status, 0), fields{"replicas": 1})
		if i > 0 {
			r.until(fmt.Sprintf(`"restarts":%v`, aged(status, 0)["containerStatuses"].([]any)[0].(fields)["restartCount"]), web)
		}
		runs := strings.Contains(string(status), `"state":{"running"`)
		switch got := r.until(map[bool]string{true: `"ready":1`, false: `"ready":0`}[runs], web); {
		case i < 2: // It did not crash yet.
			r.says(got, `"failing":0`)
		case runs:
			r.says(got, crashed, `"done":0`, `"failing":1`, `"word":"ready"`, `"unstable":true`, `"container":"app"`, `"exitCode":1`, `"ended":"Error"`, `"reason":"Crashed"`)
		default:
			r.says(got, crashed, `"failing":1`, `"word":"failing"`, `"exitCode":1`, `"reason":"Crashed"`)
		}
	}
}

func TestACrashIsOverWhenTheContainerStaysUp(t *testing.T) { synctest.Test(t, crashedAndStaysUp) }

func crashedAndStaysUp(t *testing.T) {
	last := states(t)[9]
	for name, c := range map[string]struct {
		ago      time.Duration
		least    int
		unstable bool
	}{
		"27 s": {27 * time.Second, 0, true}, "32 s": {32 * time.Second, 0, false},
		"31 s of 60": {31 * time.Second, 60, true}, "12 s of 10": {12 * time.Second, 10, false},
	} {
		r := openRollout(t, "")
		web := r.crashing(aged(last, c.ago), fields{"replicas": 1, "minReadySeconds": c.least})
		if got := r.read(web); strings.Contains(got, `"unstable":true`) != c.unstable || strings.Contains(got, `"failing":1`) != c.unstable {
			t.Error(name, got)
		}
		if name == "27 s" { // Nothing of the Pod changes, and it is told all the same.
			r.until(`"failing":0`, web)
		}
	}
	// What crashed before the change began is not its failure.
	r := openRollout(t, "")
	r.says(r.read(r.crashing(aged(last, 0), fields{"replicas": 1})), `"failing":1`)
	old := strings.ReplaceAll(string(last), "2026-", "2025-")
	status := aged(json.RawMessage(old), 0)
	status["containerStatuses"].([]any)[0].(fields)["lastState"] = fields{"terminated": fields{"exitCode": 1, "reason": "Error", "finishedAt": time.Now().Add(-2 * time.Hour).UTC().Format(time.RFC3339)}}
	r = openRollout(t, "")
	r.says(r.read(r.crashing(status, fields{"replicas": 1})), `"failing":0`, `"word":"ready"`)
}
