package operate

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	release "helm.sh/helm/v4/pkg/release/v1"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/way"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
)

// A rolls without a cluster: what it reads is what the test says.
func reader(t *testing.T, read func(context.Context, manifests.Fallen) ([]logLine, error)) *rolls {
	r := &Run{from: New()}
	f := &rolls{run: r, read: read, tries: make(map[string]int), last: make(chan struct{})}
	f.ctx, f.leave = context.WithCancel(t.Context())
	return f
}

func crash(of, reason, pod string) manifests.Fallen {
	return manifests.Fallen{Of: of, Reason: reason, Pod: pod, Failed: true}
}

func (f *rolls) pods() (out []string) {
	f.run.mu.Lock()
	defer f.run.mu.Unlock()
	for _, l := range f.run.logs {
		out = append(out, l.of.Pod)
	}
	return out
}

func TestARunReadsOneLogForEachCause(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		asked := 0
		f := reader(t, func(context.Context, manifests.Fallen) ([]logLine, error) { asked++; return nil, nil })
		unready := manifests.Fallen{Of: "web", Reason: "ContainersNotReady", Pod: "web-9"}
		for _, fallen := range [][]manifests.Fallen{
			{unready}, {crash("web", "Crashed", "web-1"), crash("web", "Crashed", "web-2")}, {crash("web", "Crashed", "web-2")},
			{crash("web", "OOMKilled", "web-3")}, {crash("api", "Crashed", "api-1")}, {crash("db", "Crashed", "db-1")},
		} {
			f.catch(fallen, false)
			synctest.Wait()
		}
		expect(t, []any{f.pods(), asked}, []any{[]string{"web-1", "web-3", "api-1"}, 3})

		// What only never became ready is read before it goes, where nothing else tells of its workload.
		f = reader(t, func(context.Context, manifests.Fallen) ([]logLine, error) { return nil, nil })
		f.catch([]manifests.Fallen{unready, crash("api", "Crashed", "api-1"), {Of: "api", Pod: "api-2"}}, true)
		synctest.Wait()
		if got := f.pods(); len(got) != 2 || strings.Contains(fmt.Sprint(got), "api-2") {
			t.Error(got)
		}
	})
}

// A cluster that does not answer costs a run two seconds at its end, and nothing before it.
func TestALogHoldsNoRunUp(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		asked := 0
		f := reader(t, func(ctx context.Context, _ manifests.Fallen) ([]logLine, error) {
			asked++
			<-ctx.Done()
			return nil, ctx.Err()
		})
		began := time.Now()
		f.catch([]manifests.Fallen{crash("web", "Crashed", "web-1")}, false)
		if spent := time.Since(began); spent != 0 {
			t.Error("a failure held the run up for ", spent)
		}
		f.end()
		if spent := time.Since(began); spent != logFor || f.pods() != nil {
			t.Error("the end took ", spent, f.pods())
		}
		// It is asked again when it fails again, and not for ever.
		f = reader(t, func(context.Context, manifests.Fallen) ([]logLine, error) { asked++; return nil, errors.New("refused") })
		asked = 0
		for range 9 {
			f.catch([]manifests.Fallen{crash("web", "Crashed", "web-1")}, false)
			synctest.Wait()
		}
		expect(t, asked, maxLogTries)
	})
}

func TestTheEndOfALogIsBounded(t *testing.T) {
	ended := time.Date(2026, 12, 25, 12, 0, 5, 0, time.UTC)
	line := func(at time.Time, text string) string { return at.Format(time.RFC3339Nano) + " " + text + "\n" }
	texts := func(body string) []string {
		t.Helper()
		lines, err := linesOf(io.MultiReader(strings.NewReader(body)), ended)
		if err != nil {
			t.Fatal(err)
		}
		out := make([]string, len(lines))
		for i, l := range lines {
			out[i] = l.text
		}
		return out
	}
	expect(t, texts(line(ended, "a b")+line(ended.Add(900*time.Millisecond), "fatal: no database")+line(ended.Add(3*time.Second), "of the next start")), []string{"a b", "fatal: no database"})
	expect(t, len(texts(strings.Repeat(line(ended, "x"), 80))), logLines)
	many := texts(strings.Repeat(line(ended, strings.Repeat("y", 1000)), 40) + line(ended, "last"))
	if size := len(strings.Join(many, "")); size > logBytes || many[len(many)-1] != "last" || len(many[0]) != 1000 {
		t.Error(len(many), size)
	}
	if one := texts(line(ended, strings.Repeat("z", 1<<20))); len(one) != 1 || len(one[0]) > logBytes {
		t.Error(len(one))
	}
}

// Right after its end the log of a container is the current one. When it starts again under the question it is the one before.
func TestTheLogIsOfTheContainerThatEnded(t *testing.T) {
	l := newLab(t)
	ended := time.Date(2026, 12, 25, 12, 0, 5, 0, time.UTC)
	var asked []string
	current := ended
	l.on = func(w http.ResponseWriter, r *http.Request, _ call) bool {
		if !strings.HasSuffix(r.URL.Path, "/pods/web-1/log") {
			return false
		}
		asked = append(asked, r.URL.RawQuery)
		if r.URL.Query().Get("previous") == "true" {
			_, _ = io.WriteString(w, ended.Format(time.RFC3339Nano)+" before\n")
		} else {
			_, _ = io.WriteString(w, current.Format(time.RFC3339Nano)+" now\n")
		}
		return true
	}
	read := func(of manifests.Fallen) string {
		of.Namespace, of.Pod, of.Container, of.Ended = "shop", "web-1", "app", ended
		var text string
		if err := way.Look(t.Context(), l.api, func(ctx context.Context, access way.Looking) error {
			lines, err := logsThrough(access)(ctx, of)
			if len(lines) == 1 {
				text = lines[0].text
			}
			return err
		}); err != nil {
			t.Fatal(err)
		}
		return text
	}
	expect(t, read(manifests.Fallen{}), "now")
	expect(t, asked, []string{"container=app&tailLines=50&timestamps=true"})
	expect(t, read(manifests.Fallen{Previous: true}), "before")
	current = ended.Add(2 * time.Second)
	expect(t, read(manifests.Fallen{}), "before")
}

// The end of a hook deletes its Job and Pod at once. What they wrote is read first, and only the question for it tells it.
func TestTheLogOfAFailedHookIsReadBeforeItGoes(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, hooked(release.HookPreRollback), func(r *release.Release) {
			r.Hooks[0].DeletePolicies = []release.HookDeletePolicy{release.HookFailed}
		})
		given := input(t, l.planned(options()))
		sees, err := kubetest.Connect(l.access.Config)
		if err != nil {
			t.Fatal(err)
		}
		l.sees = sees
		l.on = func(w http.ResponseWriter, r *http.Request, c call) bool {
			switch {
			case strings.HasSuffix(r.URL.Path, "/log"):
				if l.get(jobsAt+"hook") == nil {
					t.Error("the log was read after the hook was deleted")
				}
				_, _ = io.WriteString(w, "2026-12-25T12:00:05Z canary-log\n")
				return true
			case c.resource == "jobs" && c.verb == "watch" && l.get(jobsAt+"hook") != nil:
				owner := metadataOf(l.get(jobsAt + "hook"))["uid"]
				go func() { // Both in one moment, so nobody saw the Pod before.
					l.put(podsAt+"hook-1", func(o map[string]any) {
						o["apiVersion"], o["kind"] = "v1", "Pod"
						m := metadataOf(o)
						m["name"], m["namespace"], m["ownerReferences"] = "hook-1", "shop", []any{map[string]any{"uid": owner, "controller": true}}
						o["spec"] = map[string]any{"containers": []any{map[string]any{"name": "app", "image": "x"}}}
						o["status"] = map[string]any{"phase": "Failed", "containerStatuses": []any{map[string]any{"name": "app", "state": map[string]any{"terminated": map[string]any{"exitCode": 1, "reason": "Error", "finishedAt": "2026-12-25T12:00:05Z"}}}}}
					})
					l.put(jobsAt+"hook", func(o map[string]any) {
						o["status"] = map[string]any{"conditions": []any{map[string]any{"type": "Failed", "status": "True"}}}
					})
				}()
			}
			return false
		}
		_, err = l.Rollback(t.Context(), l.api, shop, given)
		if err == nil || l.get(jobsAt+"hook") != nil {
			t.Fatal("the hook did not fail, or is still there: ", err)
		}
		run := l.seen() // It looks for canaries.
		logs, err := l.Logs(shop, run["run"].(string))
		if err != nil || !strings.Contains(printed(logs), `"lines":[{"at":"2026-12-25T12:00:05Z","text":"canary-log"}]`) || !strings.Contains(printed(logs), `"pod":"hook-1"`) {
			t.Error(printed(logs), err)
		}
		for _, id := range []string{"other", run["run"].(string) + ":rollback"} {
			if _, err := l.Logs(shop, id); err == nil {
				t.Error(id, " has logs")
			}
		}
	})
}
