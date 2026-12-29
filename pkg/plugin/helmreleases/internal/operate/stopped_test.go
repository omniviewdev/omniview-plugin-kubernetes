package operate

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"helm.sh/helm/v3/pkg/action"
	"helm.sh/helm/v3/pkg/chart"
	"helm.sh/helm/v3/pkg/chartutil"
	"helm.sh/helm/v3/pkg/kube"
	"helm.sh/helm/v3/pkg/kube/fake"
	"helm.sh/helm/v3/pkg/release"
	helmstore "helm.sh/helm/v3/pkg/storage"
	"helm.sh/helm/v3/pkg/storage/driver"
	helmtime "helm.sh/helm/v3/pkg/time"
	v1 "k8s.io/api/core/v1"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/helmtest"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/releases"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
)

// answersOfFailures are what the page is tested with. HELM_UPDATE_ANSWERS=1 writes them again.
const answersOfFailures = "../../../../../ui/src/helm/answers/failures.json"

// written keeps each record as Helm wrote it. The driver of Helm keeps the record itself, which goes on changing.
type written struct {
	driver.Driver
	last map[int][]byte
}

func (w *written) keep(r *release.Release) {
	body, err := json.Marshal(r)
	if err != nil {
		panic(err)
	}
	w.last[r.Version] = body
}

func (w *written) Delete(key string) (*release.Release, error) {
	r, err := w.Driver.Delete(key)
	if err == nil {
		delete(w.last, r.Version)
	}
	return r, err
}

func (w *written) Create(key string, r *release.Release) error {
	w.keep(r)
	return w.Driver.Create(key, r)
}

// The driver of a cluster decodes a record each time. That of a test hands out the one that it has.
func decoded(all []*release.Release) []*release.Release {
	out := make([]*release.Release, len(all))
	for i, r := range all {
		body, err := json.Marshal(r)
		if err == nil {
			out[i] = new(release.Release)
			err = json.Unmarshal(body, out[i])
		}
		if err != nil {
			panic(err)
		}
	}
	return out
}

func (w *written) Get(key string) (*release.Release, error) {
	r, err := w.Driver.Get(key)
	if err != nil {
		return nil, err
	}
	return decoded([]*release.Release{r})[0], nil
}

func (w *written) List(filter func(*release.Release) bool) ([]*release.Release, error) {
	all, err := w.Driver.List(filter)
	return decoded(all), err
}

func (w *written) Query(labels map[string]string) ([]*release.Release, error) {
	all, err := w.Driver.Query(labels)
	return decoded(all), err
}

func (w *written) Update(key string, r *release.Release) error {
	w.keep(r)
	return w.Driver.Update(key, r)
}

// server refuses what a case names, and the client dies, or a person stops it, at the hook that it names.
type server struct {
	fake.PrintingKubeClient
	store                  *written
	refuses, fails, diesAt string
	stopsAt                string
	stop                   func()
	over                   chan struct{}
	// why is what the wait for the hook that fails says.
	why     string
	built   string
	watched int
	at      int
	died    map[int][]byte
}

func (c *server) Build(r io.Reader, _ bool) (kube.ResourceList, error) {
	body, err := io.ReadAll(r)
	c.built = string(body)
	time.Sleep(50 * time.Microsecond) // Two moments are never one.
	return nil, err
}

func (c *server) refusal() error {
	if c.refuses != "" {
		return errors.New(c.refuses)
	}
	return nil
}

func (c *server) Update(kube.ResourceList, kube.ResourceList, bool) (*kube.Result, error) {
	return &kube.Result{}, c.refusal()
}

func (c *server) Wait(kube.ResourceList, time.Duration) error { return c.refusal() }

func (c *server) WatchUntilReady(kube.ResourceList, time.Duration) error {
	time.Sleep(50 * time.Microsecond)
	if c.diesAt != "" && strings.Contains(c.built, "name: "+c.diesAt+"\n") && c.died == nil {
		c.died = make(map[int][]byte)
		for revision, body := range c.store.last {
			c.died[revision] = slices.Clone(body)
		}
	}
	if c.stopsAt != "" && strings.Contains(c.built, "name: "+c.stopsAt+"\n") {
		c.stop()
		<-c.over
	}
	if c.fails != "" && strings.Contains(c.built, "name: "+c.fails+"\n") {
		if c.watched++; c.at == 0 || c.watched == c.at {
			if c.why != "" {
				return errors.New(c.why)
			}
			return errors.New("1 error occurred:\n\t* job " + c.fails + " failed: BackoffLimitExceeded\n\n")
		}
	}
	return nil
}

// chartWith has two objects that every revision changes, unless one of the names is `fixed`, and the hooks and objects that are named.
func chartWith(hooks ...string) *chart.Chart {
	out := &chart.Chart{Metadata: &chart.Metadata{APIVersion: "v2", Name: "shop", Version: "1.0.0"}}
	fixed := slices.Contains(hooks, "fixed")
	file := func(name, text string) {
		if fixed {
			text = strings.ReplaceAll(text, "{{ .Release.Revision }}", "1")
		}
		out.Templates = append(out.Templates, &chart.File{Name: "templates/" + name + ".yaml", Data: []byte(text)})
	}
	file("web", "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\nspec:\n  replicas: {{ .Release.Revision }}\n")
	file("config", "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: config\ndata:\n  revision: \"{{ .Release.Revision }}\"\n")
	for i, hook := range hooks {
		name, events, _ := strings.Cut(hook, ":")
		if name == "fixed" {
			continue
		}
		if events == "" { // An object that only this version has.
			marks := ""
			if bare, kept := strings.CutPrefix(name, "*"); kept {
				name, marks = bare, "  annotations: {helm.sh/resource-policy: keep}\n"
			}
			file(name, "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: "+name+"\n"+marks)
			continue
		}
		file(name, fmt.Sprintf("apiVersion: batch/v1\nkind: Job\nmetadata:\n  name: %s\n  annotations:\n    helm.sh/hook: %s\n    helm.sh/hook-weight: \"%d\"\nspec:\n  parallelism: {{ .Release.Revision }}\n", name, events, i))
	}
	return out
}

// timed gives the records of a release times that are the same each day. They keep their order, and what was at one time stays at one.
func timed(t *testing.T, records map[int][]byte) map[int]*release.Release {
	t.Helper()
	out := make(map[int]*release.Release)
	var all []*helmtime.Time
	for revision, body := range records {
		r := new(release.Release)
		if err := json.Unmarshal(body, r); err != nil {
			t.Fatal(err)
		}
		out[revision] = r
		all = append(all, &r.Info.FirstDeployed, &r.Info.LastDeployed, &r.Info.Deleted)
		for _, h := range r.Hooks {
			all = append(all, &h.LastRun.StartedAt, &h.LastRun.CompletedAt)
		}
	}
	all = slices.DeleteFunc(all, func(at *helmtime.Time) bool { return at.IsZero() })
	slices.SortStableFunc(all, func(a, b *helmtime.Time) int { return a.Compare(b.Time) })
	was, seconds := time.Time{}, -1
	for _, at := range all {
		if !at.Time.Equal(was) {
			seconds++
		}
		was = at.Time
		at.Time = time.Date(2026, 12, 23, 19, 10, seconds, 0, time.UTC)
	}
	return out
}

// saidOf is the account of an operation in a line: how it ended, and what each hook did before the objects and after them.
func saidOf(d releases.Detail, named []string) string {
	end := "?"
	if d.Finished {
		end = "finished"
	} else if d.StoppedAt != "" {
		end = d.StoppedAt
	}
	var hooks []string
	for _, name := range named {
		name, _, _ = strings.Cut(name, ":")
		for _, h := range d.Hooks {
			if h.Name != name {
				continue
			}
			line := []string{name, cmp.Or(h.Stages["pre-"+d.Operation], "-"), cmp.Or(h.Stages["post-"+d.Operation], "-")}
			if h.Waited {
				line = append(line, "waited")
			}
			hooks = append(hooks, strings.Join(line, " "))
		}
	}
	return d.Operation + " " + end + " | " + strings.Join(hooks, " ; ")
}

func TestWhereAnOperationStopped(t *testing.T) {
	const both = "pre-install,pre-upgrade,post-install,post-upgrade"
	cases := []struct {
		name, does string
		hooks      []string
		with       server
		want       string
	}{
		{"install", "install", []string{"migrate:pre-install", "tell:post-install"}, server{}, "install finished | migrate passed - ; tell - passed"},
		{"install, its hook before failed", "install", []string{"account:pre-install", "migrate:pre-install", "tell:post-install"}, server{fails: "migrate"}, "install before | account passed - ; migrate last - ; tell - notRun"},
		{"install, objects not ready", "install", []string{"migrate:pre-install", "tell:post-install"}, server{refuses: "timed out waiting for the condition"}, "install ? | migrate passed - ; tell - notRun"},
		{"install, its hook after failed", "install", []string{"migrate:pre-install", "tell:post-install"}, server{fails: "tell"}, "install after | migrate passed - ; tell - last"},
		{"upgrade", "upgrade", []string{"migrate:pre-upgrade"}, server{}, "upgrade finished | migrate passed -"},
		{"upgrade without hooks", "upgrade no-hooks", []string{"migrate:pre-upgrade"}, server{}, "upgrade finished | migrate notRun -"},
		{"upgrade, its hook before failed", "upgrade", []string{"role:" + both, "migrate:pre-upgrade", "tell:post-upgrade"}, server{fails: "migrate"}, "upgrade before | role passed notRun ; migrate last - ; tell - notRun"},
		{"upgrade, objects refused", "upgrade", []string{"role:" + both, "migrate:pre-upgrade", "tell:post-upgrade"}, server{refuses: `Deployment.apps "web" is forbidden`}, "upgrade ? | role passed notRun ; migrate passed - ; tell - notRun"},
		{"upgrade, its hook after failed", "upgrade", []string{"role:" + both, "migrate:pre-upgrade", "tell:post-upgrade"}, server{fails: "tell"}, "upgrade after | role passed passed ; migrate passed - ; tell - last"},
		{"upgrade that adds an object, its hook after failed, cleaned up", "upgrade cleanup", []string{"tell:post-upgrade"}, server{fails: "tell"}, "upgrade after | tell - last"},
		{"upgrade, one hook of both stages failed at one of them", "upgrade", []string{"role:pre-upgrade,post-upgrade"}, server{fails: "role"}, "upgrade before | role last notRun"},
		{"upgrade, one hook of both stages failed after the objects", "upgrade", []string{"role:pre-upgrade,post-upgrade"}, server{fails: "role", at: 2}, "upgrade after | role passed last"},
		{"upgrade, a hook of both stages failed before another one", "upgrade", []string{"role:pre-upgrade,post-upgrade", "migrate:pre-upgrade"}, server{fails: "role"}, "upgrade before | role last notRun ; migrate notRun -"},
		{"upgrade, a hook of both stages failed the second time", "upgrade", []string{"role:pre-upgrade,post-upgrade", "migrate:pre-upgrade"}, server{fails: "role", at: 2}, "upgrade after | role passed last ; migrate passed -"},
		{"upgrade, the wait for a hook ended", "upgrade", []string{"migrate:pre-upgrade", "tell:post-upgrade"}, server{fails: "migrate", why: "timed out waiting for the condition"}, "upgrade before | migrate last - waited ; tell - notRun"},
		{"upgrade, the wait for a hook ended, as Helm 4 says it", "upgrade", []string{"migrate:pre-upgrade", "tell:post-upgrade"}, server{fails: "migrate", why: "resource Job/payments/migrate not ready. status: InProgress, message: Job in progress\ncontext deadline exceeded"}, "upgrade before | migrate last - waited ; tell - notRun"},
		{"upgrade, a hook failed, as Helm 4 says it", "upgrade", []string{"migrate:pre-upgrade", "tell:post-upgrade"}, server{fails: "migrate", why: "resource Job/payments/migrate not ready. status: Failed, message: Job Failed. failed: 1/1\ncontext deadline exceeded"}, "upgrade before | migrate last - ; tell - notRun"},
		{"upgrade, a person stopped the client at a hook", "upgrade", []string{"account:pre-upgrade", "migrate:pre-upgrade", "tell:post-upgrade"}, server{stopsAt: "migrate"}, "upgrade ? | account passed - ; migrate last - ; tell - notRun"},
		{"upgrade again after its hook before failed", "upgrade again", []string{"migrate:pre-upgrade"}, server{}, "upgrade finished | migrate passed -"},
		{"upgrade after objects were refused", "upgrade among", []string{"migrate:pre-upgrade"}, server{}, "upgrade finished | migrate passed -"},
		{"upgrade after a timeout", "upgrade late", []string{"migrate:pre-upgrade"}, server{}, "upgrade finished | migrate passed -"},
		{"upgrade that drops an object that Helm keeps", "upgrade drops", []string{"migrate:pre-upgrade"}, server{}, "upgrade finished | migrate passed -"},
		{"upgrade, described as an install", "upgrade described Install new certificates", []string{"migrate:pre-upgrade"}, server{}, "upgrade finished | migrate passed -"},
		{"upgrade, described as a rollback", "upgrade described Rollback of the flag to b", []string{"migrate:pre-upgrade"}, server{}, "upgrade finished | migrate passed -"},
		{"upgrade, described as nothing of Helm", "upgrade described Ticket 4711", []string{"migrate:pre-upgrade"}, server{}, "upgrade finished | migrate passed -"},
		{"upgrade, then a test that did not pass", "upgrade test", []string{"migrate:pre-upgrade", "check:test"}, server{fails: "check", why: "timed out waiting for the condition"}, "upgrade finished | migrate passed - ; check - -"},
		{"upgrade, client killed at the last hook before", "upgrade", []string{"migrate:pre-upgrade"}, server{diesAt: "migrate"}, "upgrade ? | migrate last -"},
		{"upgrade, client killed at the first of two hooks before", "upgrade", []string{"migrate:pre-upgrade", "seed:pre-upgrade"}, server{diesAt: "migrate"}, "upgrade before | migrate last - ; seed notRun -"},
		{"upgrade without hooks, objects refused", "upgrade no-hooks", []string{"migrate:pre-upgrade"}, server{refuses: `Deployment.apps "web" is forbidden`}, "upgrade ? | migrate notRun -"},
		{"upgrade, failed and rolled back by itself", "upgrade atomic", []string{"migrate:pre-upgrade", "restore:post-rollback"}, server{fails: "migrate"}, "rollback finished | migrate - - ; restore - passed"},
		{"rollback", "rollback", []string{"restore:pre-rollback", "tell:post-rollback"}, server{}, "rollback finished | restore passed - ; tell - passed"},
		// Helm leaves the record of this one as it was at the start of the hook.
		{"rollback, its hook before failed", "rollback", []string{"restore:pre-rollback", "tell:post-rollback"}, server{fails: "restore"}, "rollback ? | restore last - ; tell - notRun"},
		{"rollback, objects refused, with runs of a clock that was ahead", "rollback ahead", []string{"role:pre-install,pre-rollback,post-rollback"}, server{refuses: `ConfigMap "config" is invalid`}, "rollback ? | role passed unknown"},
		{"rollback without hooks, with runs of a clock that was ahead", "rollback ahead no-hooks", []string{"role:pre-install,pre-rollback,post-rollback"}, server{}, "rollback finished | role notRun notRun"},
		{"upgrade after a refused rollback", "upgrade back", []string{"migrate:pre-upgrade"}, server{}, "upgrade finished | migrate passed -"},
		{"upgrade back after one that added objects and failed", "upgrade behind", []string{"fixed", "tell:post-upgrade"}, server{}, "upgrade finished | tell - passed"},
		{"rollback after a killed client that dropped an object", "rollback dropped", []string{"migrate:pre-upgrade"}, server{}, "rollback finished | migrate - -"},
		{"upgrade, its hook before failed, with its base gone", "upgrade gap", []string{"migrate:pre-upgrade"}, server{fails: "migrate"}, "upgrade before | migrate last -"},
		{"upgrade, described with a sentence of a failed rollback", "upgrade forged Rollback \"checkout\" failed: no", []string{"migrate:pre-upgrade"}, server{}, "upgrade finished | migrate passed -"},
		{"upgrade, described with a sentence of an install", "upgrade described Install complete", []string{"migrate:pre-upgrade"}, server{}, "upgrade finished | migrate passed -"},
		{"upgrade, described with a sentence of a rollback", "upgrade described Rollback to 1", []string{"migrate:pre-upgrade"}, server{}, "upgrade finished | migrate passed -"},
		{"upgrade, described with a sentence of a rollback to no revision", "upgrade described Rollback to 12", []string{"migrate:pre-upgrade"}, server{}, "upgrade finished | migrate passed -"},
		{"upgrade after one that was described as replaced", "upgrade replaced", []string{"migrate:pre-upgrade"}, server{}, "upgrade finished | migrate passed -"},
		{"install after an uninstall with its history kept", "install replaces", []string{"migrate:pre-install"}, server{}, "install finished | migrate passed -"},
		{"rollback without hooks to a revision that is gone, with runs of a clock that was ahead", "rollback ahead no-hooks pruned", []string{"role:pre-install,pre-rollback,post-rollback"}, server{}, "rollback finished | role unknown unknown"},
		{"upgrade that failed, called superseded by a rollback that is gone", "upgrade superseded", []string{"migrate:pre-upgrade"}, server{fails: "migrate"}, "upgrade before | migrate last -"},
		{"uninstall, history kept", "uninstall", []string{"migrate:pre-install", "stop:pre-delete", "check:test"}, server{}, "delete finished | migrate - - ; stop passed - ; check - -"},
		{"uninstall of a second revision, history kept", "uninstall second", []string{"role:" + both}, server{}, "delete finished | role - -"},
	}
	answers := make(map[string]any)
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			store := &written{Driver: driver.NewMemory(), last: make(map[int][]byte)}
			client := &c.with
			client.store, client.PrintingKubeClient = store, fake.PrintingKubeClient{Out: io.Discard, LogOutput: io.Discard}
			calm := &server{store: store, PrintingKubeClient: client.PrintingKubeClient}
			config := &action.Configuration{Releases: helmstore.Init(store), KubeClient: calm, Capabilities: chartutil.DefaultCapabilities, Log: func(string, ...any) {}}
			store.Driver.(*driver.Memory).SetNamespace("payments")
			charted := chartWith(c.hooks...)
			does, more, _ := strings.Cut(c.does, " ")
			more, described, _ := strings.Cut(more, "described ")
			more, forged, _ := strings.Cut(more, "forged ")
			is := func(word string) bool { return slices.Contains(strings.Fields(more), word) }
			install := action.NewInstall(config)
			install.ReleaseName, install.Namespace, install.Wait = "checkout", "payments", true
			if does == "install" {
				config.KubeClient = client
			}
			before := charted
			if is("drops") {
				before = chartWith(append([]string{"*held"}, c.hooks...)...)
			}
			if _, err := install.Run(before, nil); err != nil && does != "install" {
				t.Fatal(err)
			}
			if is("back") || is("gap") || is("dropped") || forged != "" {
				upgrade := action.NewUpgrade(config)
				upgrade.Description = forged
				next := charted
				if is("dropped") {
					next = chartWith(append([]string{"extra"}, c.hooks...)...)
				}
				if _, err := upgrade.Run("checkout", next, nil); err != nil {
					t.Fatal(err)
				}
			}
			if is("back") {
				config.KubeClient = &server{store: store, PrintingKubeClient: client.PrintingKubeClient, refuses: `Deployment.apps "web" is forbidden`}
				rollback := action.NewRollback(config)
				rollback.Version = 1
				if rollback.Run("checkout") == nil {
					t.Fatal("the rollback should have failed")
				}
			}
			if is("behind") {
				broken := &server{store: store, PrintingKubeClient: client.PrintingKubeClient, fails: "tell"}
				config.KubeClient = broken
				if _, err := action.NewUpgrade(config).Run("checkout", chartWith(append([]string{"extra", "more"}, c.hooks...)...), nil); err == nil {
					t.Fatal("the first try should have failed")
				}
			}
			if is("dropped") {
				if _, err := action.NewUpgrade(config).Run("checkout", charted, nil); err != nil {
					t.Fatal(err)
				}
				last, err := config.Releases.Last("checkout")
				if err != nil {
					t.Fatal(err)
				}
				last.SetStatus(release.StatusPendingUpgrade, "Preparing upgrade")
				if err := config.Releases.Update(last); err != nil {
					t.Fatal(err)
				}
			}
			if is("replaced") {
				upgrade := action.NewUpgrade(config)
				upgrade.Description = "superseded by new release"
				if _, err := upgrade.Run("checkout", charted, nil); err != nil {
					t.Fatal(err)
				}
			}
			if is("replaces") {
				uninstall := action.NewUninstall(config)
				uninstall.KeepHistory = true
				if _, err := uninstall.Run("checkout"); err != nil {
					t.Fatal(err)
				}
				again := action.NewInstall(config)
				again.ReleaseName, again.Namespace, again.Replace = "checkout", "payments", true
				if _, err := again.Run(charted, nil); err != nil {
					t.Fatal(err)
				}
			}
			if is("ahead") {
				first, err := config.Releases.Get("checkout", 1)
				if err != nil {
					t.Fatal(err)
				}
				for _, h := range first.Hooks {
					h.LastRun.StartedAt, h.LastRun.CompletedAt = h.LastRun.StartedAt.Add(time.Hour), h.LastRun.CompletedAt.Add(time.Hour)
				}
				if err := config.Releases.Update(first); err != nil {
					t.Fatal(err)
				}
			}
			if does == "rollback" && !is("dropped") || is("second") {
				if _, err := action.NewUpgrade(config).Run("checkout", charted, nil); err != nil {
					t.Fatal(err)
				}
			}
			if is("again") || is("among") || is("late") {
				broken := &server{store: store, PrintingKubeClient: client.PrintingKubeClient}
				if broken.fails = "migrate"; is("among") {
					broken.fails, broken.refuses = "", `Deployment.apps "web" is forbidden`
				}
				if is("late") {
					broken.fails, broken.refuses = "", "context deadline exceeded"
				}
				config.KubeClient = broken
				if _, err := action.NewUpgrade(config).Run("checkout", charted, nil); err == nil {
					t.Fatal("the first try should have failed")
				}
			}
			config.KubeClient = client
			ctx, stop := context.WithCancel(t.Context())
			client.stop, client.over = stop, make(chan struct{})
			defer func() { stop(); close(client.over) }()
			var err error
			switch does {
			case "upgrade":
				upgrade := action.NewUpgrade(config)
				upgrade.Namespace, upgrade.DisableHooks, upgrade.CleanupOnFail, upgrade.Atomic = "payments", is("no-hooks"), is("cleanup"), is("atomic")
				next := charted
				if is("cleanup") {
					next = chartWith(append([]string{"extra"}, c.hooks...)...)
				}
				upgrade.Description = described
				_, err = upgrade.RunWithContext(ctx, "checkout", next, nil)
				if is("test") && err == nil {
					_, err = action.NewReleaseTesting(config).Run("checkout")
				}
			case "rollback":
				rollback := action.NewRollback(config)
				rollback.DisableHooks = is("no-hooks")
				if is("pruned") {
					rollback.Version, rollback.MaxHistory = 1, 2
				}
				if is("dropped") {
					rollback.Version = 1
				}
				err = rollback.Run("checkout")
			case "uninstall":
				uninstall := action.NewUninstall(config)
				uninstall.KeepHistory = true
				_, err = uninstall.Run("checkout")
			}
			if does != "install" && (c.with.fails != "" || c.with.refuses != "" || c.with.stopsAt != "") && err == nil {
				t.Fatal("the operation should have failed")
			}
			records := store.last
			if client.died != nil {
				records = client.died
			}
			clocked := timed(t, records)
			if is("gap") {
				delete(clocked, 2)
			}
			if is("superseded") {
				clocked[2].Info.Status = release.StatusSuperseded
			}
			var items []v1.Secret
			for revision, r := range clocked {
				data, err := json.Marshal(r)
				if err != nil {
					t.Fatal(err)
				}
				var fields map[string]any
				if err := json.Unmarshal(data, &fields); err != nil {
					t.Fatal(err)
				}
				items = append(items, helmtest.Release("payments", "checkout", revision, r.Info.Status.String(), fields))
			}
			kube := kubetest.InMemory(t)
			kube.Put(items...)
			from, err := helmtest.Connect(kube.Config)
			if err != nil {
				t.Fatal(err)
			}
			got, err := releases.Open(from, false).Describe(t.Context(), "payments", "checkout")
			if err != nil {
				t.Fatal(err)
			}
			answer := got.Object()
			if said := saidOf(got, c.hooks); said != c.want {
				t.Errorf("%s:\n got %s\nwant %s", got.Description, said, c.want)
			}
			delete(answer["metadata"].(map[string]any), "uid") // It is another one each time.
			answers[c.name] = answer
		})
	}
	if t.Failed() {
		return
	}
	body, err := json.MarshalIndent(answers, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	body = append(body, '\n')
	if os.Getenv("HELM_UPDATE_ANSWERS") != "" {
		if err := os.WriteFile(answersOfFailures, body, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if kept, err := os.ReadFile(answersOfFailures); err != nil || string(kept) != string(body) {
		t.Errorf("%s is not what the reader answers now: HELM_UPDATE_ANSWERS=1 writes it again (%v)", answersOfFailures, err)
	}
}
