package operate

import (
	"bytes"
	"encoding/base64"
	"io"
	"log"
	"net/http"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	sdk "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	release "helm.sh/helm/v4/pkg/release/v1"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
)

const podsAt = "/api/v1/namespaces/shop/pods/"

// What a program wrote, or an event says, is read by the page for the open Pod alone, or is asked for with a question of its
// own. It is in no answer of the run, and in nothing that the host keeps or hands to an agent, that Helm stores or that this
// process logs.
func TestARunTellsItsPodsAndNoWordOfThem(t *testing.T) {
	l := newLab(t, hooked(release.HookPreRollback))
	given := input(t, l.planned(options()))
	sees, err := kubetest.Connect(l.access.Config)
	if err != nil {
		t.Fatal(err)
	}
	l.sees = sees
	var logged bytes.Buffer
	log.SetOutput(&logged) // slog and klog end there too.
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	l.on = func(w http.ResponseWriter, r *http.Request, _ call) bool {
		if !strings.HasSuffix(r.URL.Path, "/log") {
			return false
		}
		_, _ = io.WriteString(w, "2026-12-25T12:00:05Z canary-log\n")
		return true
	}
	w := l.wire(RollbackAction, 600)
	w.Announce(sdk.FeatureActivityRun)
	events, _ := w.starts(t.Context(), RollbackAction, given)
	for l.get(jobsAt+"hook") == nil {
		time.Sleep(time.Millisecond)
	}
	owner := metadataOf(l.get(jobsAt + "hook"))["uid"]
	made := map[string]any{"message": "canary-log", "exitCode": 137, "reason": "OOMKilled"}
	l.put("/api/v1/namespaces/shop/events/hook-1", func(o map[string]any) { o["message"] = "canary-event" })
	l.put(podsAt+"hook-1", func(o map[string]any) {
		o["apiVersion"], o["kind"] = "v1", "Pod"
		m := metadataOf(o)
		m["name"], m["namespace"] = "hook-1", "shop"
		m["ownerReferences"] = []any{map[string]any{"uid": owner, "controller": true}}
		o["spec"] = map[string]any{"containers": []any{map[string]any{"name": "app", "image": "x", "env": []any{map[string]any{"name": "P", "value": "canary-env"}}}}}
		o["status"] = map[string]any{"phase": "Failed", "message": "canary-status", "containerStatuses": []any{map[string]any{"name": "app", "state": map[string]any{"terminated": made}}}}
	})
	var told []string
	until := time.After(10 * time.Second)
	for l.Run(shop) == nil || !strings.Contains(printed(l.seen()["rollout"]), "hook-1") {
		select {
		case e := <-events:
			told = append(told, printed(withoutLog(e)))
		case <-until:
			t.Fatal(printed(l.seen()))
		case <-time.After(5 * time.Millisecond):
		}
	}
	live := printed(l.seen()["rollout"])
	for _, want := range []string{`"hook":"pre-rollback"`, `"name":"hook-1"`, `"ended":"OOMKilled"`, `"state":"known"`} {
		if !strings.Contains(live, want) {
			t.Error(live, " without ", want)
		}
	}
	// The hook fails, and Helm or somebody else takes everything away. The run still says what it saw.
	l.put(jobsAt+"hook", func(o map[string]any) {
		o["status"] = map[string]any{"conditions": []any{map[string]any{"type": "Failed", "status": "True", "message": "canary-job"}}}
	})
	var last *sdk.ActivityRun
	for {
		e := <-events
		told = append(told, printed(withoutLog(e)))
		if e.Activity != nil && e.Activity.Run != nil {
			last = e.Activity.Run
		}
		if e.Type != sdkaction.EventProgress && e.Type != sdkaction.EventReady {
			break
		}
	}
	run := l.seen()
	if !strings.Contains(printed(run["rollout"]), `"ended":"OOMKilled"`) {
		t.Error(printed(run["rollout"]))
	}
	if i := slices.IndexFunc(last.Items, func(it sdk.ActivityItem) bool { return it.Title == "hook-1" }); i < 0 {
		t.Error("the activity has no Pod: ", printed(last))
	} else {
		it := last.Items[i]
		expect(t, []any{it.State, it.Reason, it.Message, it.Group}, []any{sdk.ActivityFailed, "OOMKilled", "Exit 137.", "pre-rollback batch/Job//hook"})
		expect(t, []any{it.Resource.Address.Type, it.Resource.Address.ID, it.Resource.Address.Authority}, []any{"k8s:/pods", "hook-1", "host"})
	}
	if i := slices.IndexFunc(last.Groups, func(g sdk.ActivityGroup) bool { return g.Kind == "Job" }); i < 0 {
		t.Error("the activity has no hook: ", printed(last))
	} else {
		g := last.Groups[i]
		expect(t, []any{g.Phase, g.State, g.Reason, g.Failed, g.Total}, []any{before, sdk.ActivityFailed, "OOMKilled", uint32(1), uint32(1)})
	}
	expect(t, last.Log, []string{"hook-1 / app", "canary-log"})
	if all := printed(run) + strings.Join(told, ""); strings.Contains(all, "canary-") {
		t.Error("a foreign text is told: ", all)
	}
	if logs, err := l.Logs(t.Context(), l.api, shop, run["run"].(string)); err != nil || !strings.Contains(printed(logs), "canary-log") {
		t.Error("nothing was kept: ", printed(logs), err)
	}
	l.api.mu.Lock()
	defer l.api.mu.Unlock()
	asked := 0
	for _, r := range l.tape {
		if strings.Contains(r.what, "/events") {
			t.Error("the run asked for ", r.what)
		}
		if strings.Contains(r.what, "/log?") {
			asked++
		}
	}
	if asked != 1 {
		t.Error("one cause was asked for ", asked, " times")
	}
	for path, object := range l.objects {
		if !strings.Contains(path, "/secrets/") {
			continue
		}
		data, _ := object["data"].(map[string]any)["release"].(string)
		packed, _ := base64.StdEncoding.DecodeString(data)
		if body, err := opened(packed); err != nil || strings.Contains(printed(body), "canary-log") {
			t.Error("the record holds the log: ", path)
		}
	}
	if strings.Contains(logged.String(), "canary") {
		t.Error("the process logs it: ", logged.String())
	}
}

// Whoever has no shared watches, or no right to them, has a run like before.
func TestARunNeedsNoRollout(t *testing.T) {
	l := newLab(t, hooked(release.HookPreRollback))
	l.ends("Complete")
	run, err := l.run(options())
	expect(t, []any{err, run["state"], run["rollout"]}, []any{nil, succeeded, nil})
}
