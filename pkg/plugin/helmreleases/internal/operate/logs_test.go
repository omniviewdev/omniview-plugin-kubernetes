package operate

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	release "helm.sh/helm/v4/pkg/release/v1"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/way"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
)

// A rolls without a cluster: what it reads is what the test says.
func reader(t *testing.T, read func(context.Context, manifests.Fallen) ([]logLine, error)) *rolls {
	r := &Run{from: New()}
	f := &rolls{run: r, read: read, causes: make(map[string]*caught), last: make(chan struct{})}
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
		f := reader(t, func(context.Context, manifests.Fallen) ([]logLine, error) {
			asked++
			return []logLine{{text: "x"}}, nil
		})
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
		lines, _, err := linesOf(strings.NewReader(body), ended)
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

func TestTheTailBeginsWithWhatWentWrong(t *testing.T) {
	numbered := func(prefix string, n int) (out []string) {
		for i := range n {
			out = append(out, fmt.Sprint(prefix, i))
		}
		return out
	}
	for name, c := range map[string]struct{ log, want []string }{
		"a panic":                 {append(numbered("ok ", 5), "panic: no database", "", "goroutine 1 [running]:"), []string{"panic: no database", "goroutine 1 [running]:"}},
		"an error before the end": {[]string{"start", "ERROR no host", "try again", "FATAL: no database"}, []string{"ERROR no host", "try again", "FATAL: no database"}},
		"a long way to the end":   {append(append([]string{"error: 1"}, numbered("retry ", 20)...), "FATAL: no database", "bye"), []string{"FATAL: no database", "bye"}},
		"a long trace":            {append([]string{"start", "java.lang.IllegalStateException: x"}, numbered("  at ", 30)...), append([]string{"java.lang.IllegalStateException: x"}, numbered("  at ", 10)...)},
		"klog":                    {[]string{"I1225 12:00:00 ok", "E1225 12:00:01 refused"}, []string{"E1225 12:00:01 refused"}},
		"no such line":            {numbered("0 errors ", 20), numbered("0 errors ", 20)[9:]},
		"only blanks":             {[]string{"", " "}, []string{}},
	} {
		lines := make([]logLine, len(c.log))
		for i, text := range c.log {
			lines[i].text = text
		}
		t.Run(name, func(t *testing.T) { expect(t, tailOf(lines), c.want) })
	}
}

// The activity has the lines of the container that failed first, and of none that is only not ready.
func TestTheActivityHasTheLinesOfTheFirstFailure(t *testing.T) {
	now := time.Now()
	words := func(pod, text string, at time.Duration, failed bool) lastWords {
		of := crash(pod, "Crashed", pod)
		of.Container, of.Failed, of.Ended = "app", failed, now.Add(at)
		return lastWords{of: of, lines: []logLine{{text: text}}}
	}
	r := &Run{plan: &plan{op: upgrades, session: "one"}, from: New(), condition: running, undo: &Run{plan: &plan{op: rollbacks}, condition: running}}
	r.undo.logs = []lastWords{words("undo", "of the rollback", 0, true)}
	log := func() []string { return r.activityNow().Log }
	r.keeps(words("slow", "only slow", -time.Hour, false))
	expect(t, log(), []string{"undo / app", "of the rollback"})
	r.keeps(words("second", "second", 2*time.Second, true))
	r.keeps(words("first", "first", time.Second, true))
	r.keeps(lastWords{of: crash("silent", "Crashed", "silent")})
	expect(t, log(), []string{"first / app", "first"})
	changed, leave := r.from.Watch()
	defer leave()
	r.keeps(words("third", "third", time.Minute, true))
	select {
	case <-changed:
	default:
		t.Error("nobody is told of new lines")
	}

	r.undo.logs, r.condition = nil, succeeded
	expect(t, log(), []string(nil))
	r.condition = failed
	expect(t, len(log()), 2)
	r.forget()
	expect(t, log(), []string(nil))
}

// After its last event nobody can take a line back, also when the connection ends.
func TestARunThatIsLostSightOfLeavesNoLine(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := &Run{plan: &plan{op: upgrades}, from: New(), condition: running, done: make(chan struct{})}
		r.steps = []step{{id: atWait, phase: atWait, kind: "wait", state: active}}
		of := crash("web", "Crashed", "web-1")
		of.Container = "app"
		r.keeps(lastWords{of: of, lines: []logLine{{text: "FATAL: no database"}}})
		expect(t, r.shown(releaseAt).Run.Log, []string{"web-1 / app", "FATAL: no database"})
		out := make(chan Event, 1)
		_ = r.loses(releaseAt, out)
		last := <-out
		expect(t, []any{last.Type, len(last.Activity.Run.Phases), last.Activity.Run.Log}, []any{sdkaction.EventUnknown, 1, []string(nil)})
	})
}

// Somebody stops the run, and then the connection is closed. The last event has no line.
func TestAClosedConnectionTakesTheLinesOfAStoppedRun(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t)
		given := input(t, l.planned(options()))
		l.at("patch configmaps a", func() {
			r := l.Run(shop)
			r.keeps(lastWords{of: crash("web", "Crashed", "web-1"), lines: []logLine{{text: "FATAL: no database"}}})
			expect(t, len(r.activityNow().Log), 2)
			r.stop(errByPerson)
			l.close()
			synctest.Wait()
		})
		out := make(chan Event, 1000)
		_ = l.Stream(t.Context(), l.api, shop, given, RollbackAction, placeAt, out)
		close(out)
		var last Event
		for e := range out {
			last = e
		}
		expect(t, []any{last.Type, last.Activity.Run.Log}, []any{sdkaction.EventCancelled, []string(nil)})
	})
}

// Right after its end the log of a container is the current one. When it starts again under the question it is the one before.
func TestTheLogIsOfTheContainerThatEnded(t *testing.T) {
	l := newLab(t)
	ended := time.Date(2026, 12, 25, 12, 0, 5, 0, time.UTC)
	l.put(podsAt+"web-1", func(o map[string]any) {
		o["apiVersion"], o["kind"] = "v1", "Pod"
		m := metadataOf(o)
		m["name"], m["namespace"], m["uid"] = "web-1", "shop", "first"
	})
	var asked []string
	current, before := ended, ended
	during := func() {}
	l.on = func(w http.ResponseWriter, r *http.Request, _ call) bool {
		if !strings.HasSuffix(r.URL.Path, "/pods/web-1/log") {
			return false
		}
		asked = append(asked, r.URL.RawQuery)
		during()
		if r.URL.Query().Get("previous") == "true" {
			_, _ = io.WriteString(w, before.Format(time.RFC3339Nano)+" before\n")
		} else {
			_, _ = io.WriteString(w, current.Format(time.RFC3339Nano)+" now\n")
		}
		return true
	}
	read := func(of manifests.Fallen) string {
		of.Namespace, of.Pod, of.UID, of.Container, of.Ended = "shop", "web-1", "first", "app", ended
		var text string
		if err := way.Look(t.Context(), l.api, func(ctx context.Context, access way.Looking) error {
			lines, err := logsThrough(access)(ctx, of)
			if len(lines) == 1 {
				text = lines[0].text
			}
			return err
		}); err != nil {
			return err.Error()
		}
		return text
	}
	expect(t, read(manifests.Fallen{}), "now")
	expect(t, asked, []string{"container=app&tailLines=50&timestamps=true"})
	expect(t, read(manifests.Fallen{Previous: true}), "before")
	current = ended.Add(2 * time.Second)
	expect(t, read(manifests.Fallen{}), "before")
	// It ended once more, so its log is of an end that nobody asked for yet.
	before = ended.Add(12 * time.Second)
	expect(t, []string{read(manifests.Fallen{}), read(manifests.Fallen{Previous: true})}, []string{errOtherLine.Error(), errOtherLine.Error()})

	// A Pod that goes under the question was this one. Another one of its name is not, whenever it comes.
	current = ended
	during = func() { l.erase(podsAt + "web-1") }
	expect(t, read(manifests.Fallen{}), "now")
	expect(t, read(manifests.Fallen{}), errOtherPod.Error())
	other := func(uid string) {
		l.put(podsAt+"web-1", func(o map[string]any) {
			o["apiVersion"], o["kind"] = "v1", "Pod"
			m := metadataOf(o)
			m["name"], m["namespace"], m["uid"] = "web-1", "shop", uid
		})
	}
	other("first")
	during = func() { other("second") }
	expect(t, read(manifests.Fallen{}), errOtherPod.Error())
	during = func() {}
	expect(t, read(manifests.Fallen{}), errOtherPod.Error())
}

// A crash that said nothing leaves what an earlier one said, and a later one that says something takes the place of nothing.
func TestTheLastEndThatSaidSomethingIsKept(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ended, says := time.Now(), []string{"", "", "panic: no database", "later"}
		asked := 0
		f := reader(t, func(context.Context, manifests.Fallen) (out []logLine, _ error) {
			if asked++; says[asked-1] != "" {
				out = []logLine{{text: says[asked-1]}}
			}
			return out, nil
		})
		for n := range 4 {
			of := crash("web", "Crashed", "web-1")
			of.Ended = ended.Add(time.Duration(n) * time.Minute)
			for range 3 { // The same end is told more than once.
				f.catch([]manifests.Fallen{of}, false)
				synctest.Wait()
			}
		}
		if asked != 3 || len(f.run.logs) != 1 || f.run.logs[0].lines[0].text != "panic: no database" {
			t.Error(asked, f.run.logs)
		}
		f.run.keeps(lastWords{of: crash("web", "Crashed", "web-1")})
		expect(t, len(f.run.logs[0].lines), 1)
	})
}

func TestManyHooksShareOneWait(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := reader(t, nil)
		f.asks, f.ended = make(chan sighting), make(chan struct{}) // Its look waits for the cluster.
		f.of = []manifests.Rolling{{ID: "hook"}}
		began := time.Now()
		for range 100 {
			f.settle("hook")
		}
		expect(t, time.Since(began), logFor)
	})
}

// A run outlives its connection. The lines that it kept do not, and each time the cluster says who may have them.
func TestWhoGetsAKeptLog(t *testing.T) {
	l := newLab(t)
	run, err := l.run(options())
	if err != nil {
		t.Fatal(err)
	}
	id, r := run["run"].(string), l.Run(shop)
	fill := func() {
		r.forgets, r.logs = false, []lastWords{{manifests.Fallen{Of: "web", Namespace: "shop", Pod: "web-1"}, time.Now(), []logLine{{time.Now(), "canary-log"}}}}
	}
	given := func() bool {
		answer, err := l.Logs(t.Context(), l.api, shop, id)
		if (err == nil) != strings.Contains(printed(answer), "canary-log") {
			t.Error(printed(answer), err)
		}
		return err == nil
	}
	fill()
	var asked []string
	reply := func(w http.ResponseWriter) bool { return false }
	l.reviewed = func(w http.ResponseWriter, body string) bool { asked = append(asked, body); return reply(w) }
	expect(t, given(), true)
	if len(asked) != 1 || !strings.Contains(asked[0], `"namespace":"shop"`) || !strings.Contains(asked[0], `"verb":"get"`) || !strings.Contains(asked[0], `"resource":"pods"`) || !strings.Contains(asked[0], `"subresource":"log"`) {
		t.Error("the cluster was asked ", asked)
	}
	reply = func(w http.ResponseWriter) bool {
		answer(w, 201, map[string]any{"kind": "SelfSubjectAccessReview", "apiVersion": "authorization.k8s.io/v1", "status": map[string]any{"allowed": false}})
		return true
	}
	expect(t, given(), false)
	reply = func(w http.ResponseWriter) bool {
		answer(w, 500, problem(500, "InternalError", "PRIVATE"))
		return true
	}
	expect(t, given(), false)
	reply = func(http.ResponseWriter) bool { return false }
	expect(t, given(), true) // They are still there for who may read them.

	l.api.mu.Lock()
	l.login = "somebody else"
	l.api.mu.Unlock()
	expect(t, []any{given(), r.logs}, []any{false, []lastWords(nil)})
	l.api.mu.Lock()
	l.login = ""
	l.api.mu.Unlock()
	fill()
	l.access.Session = "opened again"
	expect(t, []any{given(), r.logs}, []any{false, []lastWords(nil)})

	fill()
	l.Forget("another opening")
	expect(t, len(r.logs), 1)
	l.Forget(r.plan.session)
	r.keeps(lastWords{of: crash("web", "Crashed", "web-1")}) // A read that ends after the connection did.
	expect(t, r.logs, []lastWords(nil))
}

// The end of a hook deletes its Job and Pod at once. What they wrote is read first, and only the question for it tells it.
func TestTheLogOfAFailedHookIsReadBeforeItGoes(t *testing.T) {
	for _, late := range []time.Duration{0, 700 * time.Millisecond} { // the news of the Pod, which has a watch of its own
		t.Run(late.String(), func(t *testing.T) { failedHook(t, late, true) })
	}
	t.Run("without the right to it", func(t *testing.T) { failedHook(t, 0, false) })
}

func failedHook(t *testing.T, late time.Duration, may bool) {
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
		var begun atomic.Bool
		l.on = func(w http.ResponseWriter, r *http.Request, c call) bool {
			switch {
			case strings.HasSuffix(r.URL.Path, "/log"):
				if l.get(jobsAt+"hook") == nil {
					t.Error("the log was read after the hook was deleted")
				}
				if !may {
					answer(w, 403, problem(403, "Forbidden", "PRIVATE"))
					return true
				}
				_, _ = io.WriteString(w, "2026-12-25T12:00:05Z canary-log\n")
				return true
			case c.resource == "jobs" && c.verb == "watch" && l.get(jobsAt+"hook") != nil:
				owner := metadataOf(l.get(jobsAt + "hook"))["uid"]
				if begun.Swap(true) {
					return false
				}
				go func() { // Nobody saw the Pod before the Job failed.
					l.put(jobsAt+"hook", func(o map[string]any) {
						o["status"] = map[string]any{"conditions": []any{map[string]any{"type": "Failed", "status": "True"}}}
					})
					time.Sleep(late)
					l.put(podsAt+"hook-1", func(o map[string]any) {
						o["apiVersion"], o["kind"] = "v1", "Pod"
						m := metadataOf(o)
						m["name"], m["namespace"], m["ownerReferences"] = "hook-1", "shop", []any{map[string]any{"uid": owner, "controller": true}}
						o["spec"] = map[string]any{"containers": []any{map[string]any{"name": "app", "image": "x"}}}
						o["status"] = map[string]any{"phase": "Failed", "containerStatuses": []any{map[string]any{"name": "app", "state": map[string]any{"terminated": map[string]any{"exitCode": 1, "reason": "Error", "finishedAt": "2026-12-25T12:00:05Z"}}}}}
					})
				}()
			}
			return false
		}
		// The stream looks for canaries in all of an event but the lines of the log.
		_, err = l.Rollback(t.Context(), l.api, shop, given)
		if err == nil || strings.Contains(err.Error(), "canary") || l.get(jobsAt+"hook") != nil {
			t.Fatal("the hook did not fail, is still there, or its log is in the error: ", err)
		}
		run := l.seen() // It looks for canaries.
		if !may {
			expect(t, l.Run(shop).activityNow().Log, []string(nil))
			return
		}
		expect(t, l.Run(shop).activityNow().Log, []string{"hook-1 / app", "canary-log"})
		logs, err := l.Logs(t.Context(), l.api, shop, run["run"].(string))
		if err != nil || !strings.Contains(printed(logs), `"lines":[{"at":"2026-12-25T12:00:05Z","text":"canary-log"}]`) || !strings.Contains(printed(logs), `"pod":"hook-1"`) {
			t.Error(printed(logs), err)
		}
		for _, id := range []string{"other", run["run"].(string) + ":rollback"} {
			if _, err := l.Logs(t.Context(), l.api, shop, id); err == nil {
				t.Error(id, " has logs")
			}
		}
	})
}
