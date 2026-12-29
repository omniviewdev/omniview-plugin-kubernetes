package operate

import (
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

func (w *written) Create(key string, r *release.Release) error {
	w.keep(r)
	return w.Driver.Create(key, r)
}

func (w *written) Update(key string, r *release.Release) error {
	w.keep(r)
	return w.Driver.Update(key, r)
}

// server refuses what a case names, and the client dies at the hook that it names.
type server struct {
	fake.PrintingKubeClient
	store                  *written
	refuses, fails, diesAt string
	built                  string
	watched                int
	at                     int
	died                   map[int][]byte
}

func (c *server) Build(r io.Reader, _ bool) (kube.ResourceList, error) {
	body, err := io.ReadAll(r)
	c.built = string(body)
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
	if c.diesAt != "" && strings.Contains(c.built, "name: "+c.diesAt+"\n") && c.died == nil {
		c.died = make(map[int][]byte)
		for revision, body := range c.store.last {
			c.died[revision] = slices.Clone(body)
		}
	}
	if c.fails != "" && strings.Contains(c.built, "name: "+c.fails+"\n") {
		if c.watched++; c.at == 0 || c.watched == c.at {
			return errors.New("1 error occurred:\n\t* job " + c.fails + " failed: BackoffLimitExceeded\n\n")
		}
	}
	return nil
}

func chartWith(hooks ...string) *chart.Chart {
	out := &chart.Chart{Metadata: &chart.Metadata{APIVersion: "v2", Name: "shop", Version: "1.0.0"}}
	file := func(name, text string) {
		out.Templates = append(out.Templates, &chart.File{Name: "templates/" + name + ".yaml", Data: []byte(text)})
	}
	file("web", "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\nspec:\n  replicas: {{ .Release.Revision }}\n")
	file("config", "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: config\ndata:\n  revision: \"{{ .Release.Revision }}\"\n")
	for i, hook := range hooks {
		name, events, _ := strings.Cut(hook, ":")
		file(name, fmt.Sprintf("apiVersion: batch/v1\nkind: Job\nmetadata:\n  name: %s\n  annotations:\n    helm.sh/hook: %s\n    helm.sh/hook-weight: \"%d\"\n", name, events, i))
	}
	return out
}

// timed gives a record times that are the same each day, in the order in which they were: the operation, and each run a second after the one before.
func timed(t *testing.T, body []byte) *release.Release {
	t.Helper()
	var r release.Release
	if err := json.Unmarshal(body, &r); err != nil {
		t.Fatal(err)
	}
	base := time.Date(2026, 12, 23, 19, 10*r.Version, 0, 0, time.UTC)
	at := func(seconds int) helmtime.Time {
		return helmtime.Time{Time: base.Add(time.Duration(seconds) * time.Second)}
	}
	began := r.Info.LastDeployed
	if !r.Info.Deleted.IsZero() {
		began = r.Info.Deleted
	}
	var ran []*release.Hook
	for _, h := range r.Hooks {
		if !h.LastRun.StartedAt.IsZero() {
			ran = append(ran, h)
		}
	}
	slices.SortFunc(ran, func(a, b *release.Hook) int { return a.LastRun.StartedAt.Compare(b.LastRun.StartedAt.Time) })
	seconds := 0
	for i, h := range ran {
		if h.LastRun.StartedAt.Before(began) { // It is a run of the install, which an uninstall leaves.
			h.LastRun.StartedAt, h.LastRun.CompletedAt = at(i-60), at(i-60)
			continue
		}
		seconds++
		h.LastRun.StartedAt = at(seconds)
		if !h.LastRun.CompletedAt.IsZero() {
			h.LastRun.CompletedAt = at(seconds)
		}
	}
	r.Info.FirstDeployed = helmtime.Time{Time: time.Date(2026, 12, 23, 19, 10, 0, 0, time.UTC)}
	if r.Info.Deleted.IsZero() {
		r.Info.LastDeployed = at(0)
	} else {
		r.Info.LastDeployed, r.Info.Deleted = at(-120), at(0)
	}
	return &r
}

func TestWhereAnOperationStopped(t *testing.T) {
	const both = "pre-install,pre-upgrade,post-install,post-upgrade"
	cases := []struct {
		name, does string
		hooks      []string
		with       server
		want       string
	}{
		{"install, its hook before failed", "install", []string{"account:pre-install", "migrate:pre-install", "tell:post-install"}, server{fails: "migrate"}, "before"},
		{"install, objects not ready", "install", []string{"migrate:pre-install", "tell:post-install"}, server{refuses: "timed out waiting for the condition"}, ""},
		{"install, its hook after failed", "install", []string{"migrate:pre-install", "tell:post-install"}, server{fails: "tell"}, "after"},
		{"upgrade, its hook before failed", "upgrade", []string{"role:" + both, "migrate:pre-upgrade", "tell:post-upgrade"}, server{fails: "migrate"}, "before"},
		{"upgrade, objects refused", "upgrade", []string{"role:" + both, "migrate:pre-upgrade", "tell:post-upgrade"}, server{refuses: `Deployment.apps "web" is forbidden`}, ""},
		{"upgrade, its hook after failed", "upgrade", []string{"role:" + both, "migrate:pre-upgrade", "tell:post-upgrade"}, server{fails: "tell"}, "after"},
		{"upgrade, one hook of both stages failed at one of them", "upgrade", []string{"role:pre-upgrade,post-upgrade"}, server{fails: "role"}, ""},
		{"upgrade, a hook of both stages failed before another one", "upgrade", []string{"role:pre-upgrade,post-upgrade", "migrate:pre-upgrade"}, server{fails: "role"}, "before"},
		{"upgrade, a hook of both stages failed the second time", "upgrade", []string{"role:pre-upgrade,post-upgrade", "migrate:pre-upgrade"}, server{fails: "role", at: 2}, "after"},
		{"upgrade, client killed at the last hook before", "upgrade", []string{"migrate:pre-upgrade"}, server{diesAt: "migrate"}, ""},
		{"upgrade, client killed at the first of two hooks before", "upgrade", []string{"migrate:pre-upgrade", "seed:pre-upgrade"}, server{diesAt: "migrate"}, "before"},
		{"upgrade without hooks, objects refused", "upgrade --no-hooks", []string{"migrate:pre-upgrade"}, server{refuses: `Deployment.apps "web" is forbidden`}, ""},
		// Helm leaves the record of this one as it was at the start of the hook.
		{"rollback, its hook before failed", "rollback", []string{"restore:pre-rollback", "tell:post-rollback"}, server{fails: "restore"}, ""},
		{"upgrade", "upgrade", []string{"migrate:pre-upgrade"}, server{}, ""},
		{"uninstall, history kept", "uninstall", []string{"migrate:pre-install", "stop:pre-delete", "check:test"}, server{}, ""},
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
			install := action.NewInstall(config)
			install.ReleaseName, install.Namespace, install.Wait = "checkout", "payments", true
			does, more, _ := strings.Cut(c.does, " ")
			if does == "install" {
				config.KubeClient = client
			}
			if _, err := install.Run(charted, nil); err != nil && does != "install" {
				t.Fatal(err)
			}
			if does == "rollback" {
				if _, err := action.NewUpgrade(config).Run("checkout", charted, nil); err != nil {
					t.Fatal(err)
				}
			}
			config.KubeClient = client
			var err error
			switch does {
			case "upgrade":
				upgrade := action.NewUpgrade(config)
				upgrade.Namespace, upgrade.DisableHooks = "payments", more != ""
				_, err = upgrade.Run("checkout", charted, nil)
			case "rollback":
				err = action.NewRollback(config).Run("checkout")
			case "uninstall":
				uninstall := action.NewUninstall(config)
				uninstall.KeepHistory = true
				_, err = uninstall.Run("checkout")
			}
			if does != "install" && (c.with.fails != "" || c.with.refuses != "") && err == nil {
				t.Fatal("the operation should have failed")
			}
			records := store.last
			if client.died != nil {
				records = client.died
			}
			var items []v1.Secret
			for revision, body := range records {
				data, err := json.Marshal(timed(t, body))
				if err != nil {
					t.Fatal(err)
				}
				var fields map[string]any
				if err := json.Unmarshal(data, &fields); err != nil {
					t.Fatal(err)
				}
				items = append(items, helmtest.Release("payments", "checkout", revision, "deployed", fields))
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
			if answer["stoppedAt"] != c.want {
				t.Errorf("%s: stopped at %q, not at %q", got.Description, answer["stoppedAt"], c.want)
			}
			delete(answer, "metadata")
			answer["name"], answer["namespace"] = "checkout", "payments"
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
