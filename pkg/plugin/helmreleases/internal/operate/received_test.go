package operate

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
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
	v1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/cli-runtime/pkg/resource"
	"k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/rest"
	"sigs.k8s.io/yaml"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/helmtest"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/releases"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
)

// These tests ask nobody what is right. Helm runs against a cluster that keeps what it receives, and each count that the reader
// tells must be what changed in that cluster between the beginning of the operation and its end.

// receiver is a cluster that keeps the objects that Helm sends it, as Helm's own client does it: see Update there.
type receiver struct {
	fake.PrintingKubeClient
	rest rest.Interface
	live map[string]string
	// stops is where the next operation fails, once.
	stops string
}

func dataOf(info *resource.Info) string {
	body, err := json.Marshal(info.Object.(*unstructured.Unstructured).Object["data"])
	if err != nil {
		panic(err)
	}
	return string(body)
}

func (c *receiver) Build(r io.Reader, _ bool) (kube.ResourceList, error) {
	body, err := io.ReadAll(r)
	if err != nil {
		return nil, err
	}
	var out kube.ResourceList
	for _, document := range strings.Split(string(body), "\n---\n") {
		var fields map[string]any
		if err := yaml.Unmarshal([]byte(strings.TrimPrefix(document, "---\n")), &fields); err != nil {
			return nil, err
		}
		if len(fields) == 0 {
			continue
		}
		object := &unstructured.Unstructured{Object: fields}
		kind := object.GroupVersionKind()
		out = append(out, &resource.Info{Client: c.rest, Name: object.GetName(), Namespace: "payments", Object: object, Mapping: &meta.RESTMapping{
			GroupVersionKind: kind, Resource: schema.GroupVersionResource{Group: kind.Group, Version: kind.Version, Resource: strings.ToLower(kind.Kind) + "s"}, Scope: meta.RESTScopeNamespace,
		}})
	}
	return out, nil
}

func (c *receiver) fails(at string) error {
	if c.stops != at {
		return nil
	}
	c.stops = ""
	return errors.New("BackoffLimitExceeded")
}

func (c *receiver) Create(all kube.ResourceList) (*kube.Result, error) {
	for _, info := range all {
		if info.Mapping.GroupVersionKind.Kind == "ConfigMap" { // The others are hooks.
			c.live[info.Name] = dataOf(info)
		}
	}
	return &kube.Result{Created: all}, nil
}

func (c *receiver) Update(original, target kube.ResourceList, _ bool) (*kube.Result, error) {
	out := &kube.Result{}
	for i, info := range target {
		if i == 1 {
			if err := c.fails("middle"); err != nil {
				return out, err
			}
		}
		if _, ok := c.live[info.Name]; ok {
			out.Updated = append(out.Updated, info)
		} else {
			out.Created = append(out.Created, info)
		}
		c.live[info.Name] = dataOf(info)
	}
	for _, info := range original.Difference(target) {
		if info.Object.(*unstructured.Unstructured).GetAnnotations()[kube.ResourcePolicyAnno] != kube.KeepPolicy {
			delete(c.live, info.Name)
			out.Deleted = append(out.Deleted, info)
		}
	}
	return out, nil
}

func (c *receiver) Delete(all kube.ResourceList) (*kube.Result, []error) {
	for _, info := range all {
		if info.Mapping.GroupVersionKind.Kind == "ConfigMap" {
			delete(c.live, info.Name)
		}
	}
	return &kube.Result{Deleted: all}, nil
}

func (c *receiver) WatchUntilReady(all kube.ResourceList, _ time.Duration) error {
	for _, info := range all {
		if err := c.fails(info.Name); err != nil {
			return err
		}
	}
	return nil
}

// witness notes what the cluster had when Helm stored a new revision, which is before Helm sends anything.
type witness struct {
	*written
	cluster *receiver
	had     map[int]map[string]string
}

func (w *witness) Create(key string, r *release.Release) error {
	w.had[r.Version] = maps.Clone(w.cluster.live)
	return w.written.Create(key, r)
}

// chartOf has a ConfigMap for each `name=value`, and the hooks before and after the objects of an upgrade and of a rollback. A name with a star is kept.
func chartOf(objects string) *chart.Chart {
	out := &chart.Chart{Metadata: &chart.Metadata{APIVersion: "v2", Name: "shop", Version: "1.0.0"}}
	file := func(name, text string) {
		out.Templates = append(out.Templates, &chart.File{Name: "templates/" + name + ".yaml", Data: []byte(text)})
	}
	for _, one := range strings.Fields(objects) {
		name, value, _ := strings.Cut(one, "=")
		marks := ""
		if bare, kept := strings.CutPrefix(name, "*"); kept {
			name, marks = bare, "  annotations: {helm.sh/resource-policy: keep}\n"
		}
		file(name, "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: "+name+"\n"+marks+"data: {v: \""+value+"\"}\n")
	}
	for name, events := range map[string]string{"before": "pre-upgrade,pre-rollback", "after": "post-upgrade,post-rollback"} {
		file(name, fmt.Sprintf("apiVersion: batch/v1\nkind: Job\nmetadata:\n  name: %s\n  annotations: {helm.sh/hook: %q}\n", name, events))
	}
	return out
}

// differsIn answers what became of the objects of a cluster.
func differsIn(before, after map[string]string) []string {
	var out []string
	for name, body := range after {
		if had, ok := before[name]; !ok {
			out = append(out, "added "+name)
		} else if had != body {
			out = append(out, "differs "+name)
		}
	}
	for name := range before {
		if _, ok := after[name]; !ok {
			out = append(out, "removed "+name)
		}
	}
	slices.Sort(out)
	return out
}

func TestACountIsWhatTheClusterReceived(t *testing.T) {
	server := httptest.NewServer(http.NotFoundHandler())
	defer server.Close()
	config := &rest.Config{Host: server.URL, QPS: -1, APIPath: "/api", ContentConfig: rest.ContentConfig{GroupVersion: &v1.SchemeGroupVersion, NegotiatedSerializer: scheme.Codecs}}
	client, err := rest.RESTClientFor(config)
	if err != nil {
		t.Fatal(err)
	}
	const first = "web=1 config=1 old=1 *held=1 same=1"
	outcomes := []string{"finished", "before", "middle", "after", "cleaned", "atomic", "atomic after", "rollback"}
	charts := map[string][]string{
		"r2": {"web=2 config=1 old=1 *held=1 same=1", "web=2 config=1 extra=1 same=1"},
		"r3": {"web=2 config=1 extra=1 same=1", "web=3 config=2 fresh=1 *held=2 same=1", first},
	}
	counted, unknown := 0, 0
	for _, second := range outcomes {
		for a, next := range charts["r2"] {
			for _, third := range outcomes {
				for b, last := range charts["r3"] {
					name := fmt.Sprintf("%s %d, %s %d", second, a, third, b)
					cluster := &receiver{PrintingKubeClient: fake.PrintingKubeClient{Out: io.Discard, LogOutput: io.Discard}, rest: client, live: make(map[string]string)}
					store := &witness{&written{Driver: driver.NewMemory(), last: make(map[int][]byte)}, cluster, make(map[int]map[string]string)}
					store.Driver.(*driver.Memory).SetNamespace("payments")
					config := &action.Configuration{Releases: helmstore.Init(store), KubeClient: cluster, Capabilities: chartutil.DefaultCapabilities, Log: func(string, ...any) {}}
					install := action.NewInstall(config)
					install.ReleaseName, install.Namespace = "checkout", "payments"
					if _, err := install.Run(chartOf(first), nil); err != nil {
						t.Fatal(name, err)
					}
					// ends is how each operation went. A failure that is undone by itself makes two revisions.
					ends := []string{"finished"}
					// clear says that everybody can know what the cluster has.
					clear := []bool{true}
					does := func(outcome, objects string) {
						if outcome == "rollback" {
							rollback := action.NewRollback(config)
							rollback.Version = 1
							if err := rollback.Run("checkout"); err != nil {
								t.Fatal(name, err)
							}
							ends, clear = append(ends, "finished"), append(clear, true)
							return
						}
						upgrade := action.NewUpgrade(config)
						upgrade.Namespace = "payments"
						stops, undo := outcome, false
						if rest, ok := strings.CutPrefix(outcome, "atomic"); ok {
							undo, stops = true, map[string]string{"": "before", " after": "after"}[rest]
						}
						if outcome == "cleaned" {
							upgrade.CleanupOnFail, stops = true, "after"
						}
						upgrade.Atomic = undo
						if cluster.stops = stops; stops == "finished" {
							cluster.stops = ""
						}
						had := maps.Clone(cluster.live)
						if _, err := upgrade.Run("checkout", chartOf(objects), nil); (err == nil) != (stops == "finished") {
							t.Fatal(name, outcome, err)
						}
						ends = append(ends, stops)
						adds := slices.ContainsFunc(strings.Fields(objects), func(one string) bool {
							object, _, _ := strings.Cut(strings.TrimPrefix(one, "*"), "=")
							_, there := had[object]
							return !there
						})
						was := clear[len(clear)-1]
						clear = append(clear, stops == "finished" || stops == "before" && was || stops == "after" && was && !adds)
						if undo {
							ends, clear = append(ends, "finished"), append(clear, true)
						}
					}
					does(second, next)
					does(third, last)

					var items []v1.Secret
					for revision, r := range timed(t, store.last) {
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
					memory := kubetest.InMemory(t)
					memory.Put(items...)
					from, err := helmtest.Connect(memory.Config)
					if err != nil {
						t.Fatal(err)
					}
					got, err := releases.Open(from, false).Describe(t.Context(), "payments", "checkout")
					if err != nil || len(got.History) != len(ends) {
						t.Fatal(name, err, len(got.History), ends)
					}
					for i := 1; i < len(ends); i++ {
						revision, end := i+1, ends[i]
						change := got.History[len(ends)-revision].Change
						after := store.had[revision+1]
						if revision == len(ends) {
							after = cluster.live
						}
						received := differsIn(store.had[revision], after)
						var told []string
						for _, o := range change.Objects {
							if !o.Hook && o.Change != "kept" {
								told = append(told, o.Change+" "+o.Name)
							}
							if _, there := after[o.Name]; o.Change == "kept" && !there {
								t.Errorf("%s: r%d kept %s, which is gone", name, revision, o.Name)
							}
						}
						slices.Sort(told)
						if change.ObjectsKnown != clear[i-1] {
							t.Errorf("%s: r%d is counted: %v, and the revisions before it ended %v", name, revision, change.ObjectsKnown, ends[:i])
						}
						if !change.ObjectsKnown {
							unknown++
							if change.Unproven == 0 {
								t.Errorf("%s: r%d does not say why", name, revision)
							}
							continue
						}
						if change.Added+change.Removed+change.Differs != len(told) {
							t.Errorf("%s: r%d counts others than it names: %+v", name, revision, change)
						}
						if end == "before" && len(received) != 0 {
							t.Fatalf("%s: r%d: the cluster received %v", name, revision, received)
						}
						if end == "finished" || end == "after" && change.Added == 0 {
							counted++
							if !slices.Equal(told, received) {
								t.Errorf("%s: r%d after %v:\n told     %v against r%d\n received %v", name, revision, ends[:i], told, change.Against, received)
							}
						}
					}
					end := ends[len(ends)-1]
					if want := map[string]string{"before": "before", "after": "after"}[end]; got.Finished != (end == "finished") || got.StoppedAt != want {
						t.Errorf("%s: %q was told as finished: %v, stopped: %q", name, end, got.Finished, got.StoppedAt)
					}
				}
			}
		}
	}
	if counted < 390 || unknown == 0 {
		t.Errorf("%d revisions were compared with their cluster and %d are unknown", counted, unknown)
	}
	t.Logf("%d revisions were compared with their cluster, and %d are unknown", counted, unknown)
}
