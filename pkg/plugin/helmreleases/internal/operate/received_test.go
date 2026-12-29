package operate

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"reflect"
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
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
)

// These tests ask nobody what is right. Helm runs against a cluster that keeps what it receives, and each count that the reader
// tells must be what is another in that cluster since the last revision that finished. What a failed revision added and Helm 3
// left there is in no revision that finished, so nothing is told of it.

// receiver is a cluster that keeps the objects that Helm sends it, as Helm's own client does it: see Update there.
type receiver struct {
	fake.PrintingKubeClient
	rest rest.Interface
	live state
	// stops is where the next operation fails, once.
	stops string
}

// state has the data of each object.
type state map[string]map[string]string

func (s state) clone() state {
	out := make(state, len(s))
	for name, data := range s {
		out[name] = maps.Clone(data)
	}
	return out
}

func dataOf(info *resource.Info) map[string]string {
	data, _, err := unstructured.NestedStringMap(info.Object.(*unstructured.Unstructured).Object, "data")
	if err != nil {
		panic(err)
	}
	return data
}

// patch does what Helm 3 does: it compares three ways, and what only the cluster has stays.
func (c *receiver) patch(original kube.ResourceList, target *resource.Info) {
	live, now := c.live[target.Name], dataOf(target)
	if live == nil {
		c.live[target.Name] = now
		return
	}
	if was := original.Get(target); was != nil {
		for key := range dataOf(was) {
			if _, stays := now[key]; !stays {
				delete(live, key)
			}
		}
	}
	maps.Copy(live, now)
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
	if at == "timeout" {
		return errors.New("context deadline exceeded")
	}
	return errors.New("BackoffLimitExceeded")
}

func (c *receiver) Create(all kube.ResourceList) (*kube.Result, error) {
	for _, info := range all {
		if info.Mapping.GroupVersionKind.Kind == "ConfigMap" { // The others are hooks.
			c.patch(nil, info)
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
		c.patch(original, info)
	}
	for _, info := range original.Difference(target) {
		if info.Object.(*unstructured.Unstructured).GetAnnotations()[kube.ResourcePolicyAnno] != kube.KeepPolicy {
			delete(c.live, info.Name)
			out.Deleted = append(out.Deleted, info)
		}
	}
	return out, nil
}

func (c *receiver) Wait(kube.ResourceList, time.Duration) error { return c.fails("timeout") }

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
	had     map[int]state
}

func (w *witness) Create(key string, r *release.Release) error {
	w.had[r.Version] = w.cluster.live.clone()
	return w.written.Create(key, r)
}

// chartOf has a ConfigMap for each `name=value`, or `name=value,more` with one key more, and the hooks before and after the objects of
// an upgrade and of a rollback, unless one is called `bare`. A name with a star is kept.
func chartOf(objects string) *chart.Chart {
	out := &chart.Chart{Metadata: &chart.Metadata{APIVersion: "v2", Name: "shop", Version: "1.0.0"}}
	file := func(name, text string) {
		out.Templates = append(out.Templates, &chart.File{Name: "templates/" + name + ".yaml", Data: []byte(text)})
	}
	for _, one := range strings.Fields(objects) {
		name, value, _ := strings.Cut(one, "=")
		value, more, _ := strings.Cut(value, ",")
		marks := ""
		if bare, kept := strings.CutPrefix(name, "*"); kept {
			name, marks = bare, "  annotations: {helm.sh/resource-policy: keep}\n"
		}
		file(name, "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: "+name+"\n"+marks+"data: {v: \""+value+"\""+strings.Repeat(", key: x", min(len(more), 1))+"}\n")
	}
	if strings.Contains(objects, "bare=") {
		return out
	}
	for name, events := range map[string]string{"before": "pre-upgrade,pre-rollback", "after": "post-upgrade,post-rollback"} {
		file(name, fmt.Sprintf("apiVersion: batch/v1\nkind: Job\nmetadata:\n  name: %s\n  annotations: {helm.sh/hook: %q}\n", name, events))
	}
	return out
}

// differsIn answers what is another in a cluster, of the objects of two revisions that finished. known are those of all until
// the first of the two: any other was left by one that failed. open are those that a failed one had changed in between, so that the
// two records differ and the cluster does not.
func differsIn(before, after, known, first, second state) (out, open []string) {
	both := second.clone()
	for name, data := range first {
		if both[name] == nil {
			both[name] = make(map[string]string)
		}
		maps.Copy(both[name], data)
	}
	for name, keys := range both {
		had, was := before[name]
		if known[name] == nil {
			was = false
		}
		has, is := after[name]
		switch {
		case is && !was:
			out = append(out, "added "+name)
		case was && !is:
			out = append(out, "removed "+name)
		case second[name] == nil, first[name] == nil && !maps.Equal(had, known[name]):
			// Helm kept it when a chart dropped it, and one that failed wrote to it in between.
			open = append(open, name)
		default:
			stays := first[name] != nil
			for key := range keys {
				if had[key] != has[key] {
					out, stays = append(out, "differs "+name), false
					break
				}
			}
			if gone := !maps.Equal(first[name], second[name]); stays && gone {
				open = append(open, name) // Helm 3 does not look at the last one that finished after a refused rollback, and leaves what only that one had.
			}
		}
	}
	slices.Sort(out)
	return out, open
}

// turn is an operation: how it goes, and with which objects.
type turn struct{ goes, objects string }

func TestACountIsWhatTheClusterReceived(t *testing.T) {
	server := httptest.NewServer(http.NotFoundHandler())
	defer server.Close()
	config := &rest.Config{Host: server.URL, QPS: -1, APIPath: "/api", ContentConfig: rest.ContentConfig{GroupVersion: &v1.SchemeGroupVersion, NegotiatedSerializer: scheme.Codecs}}
	client, err := rest.RESTClientFor(config)
	if err != nil {
		t.Fatal(err)
	}
	const first = "web=1 config=1 old=1 *held=1 same=1"
	outcomes := []string{"finished", "before", "middle", "after", "timeout", "cleaned", "atomic before", "atomic after", "atomic timeout", "rollback"}
	seconds := []string{"web=2,more config=1 old=1 *held=1 same=1", "web=2 config=1 extra=1 same=1"}
	thirds := []string{"web=2 config=1 extra=1 same=1", "web=3 config=2 fresh=1 *held=2 same=1", first}

	compared, unknown, wrong := 0, 0, 0
	try := func(steps ...turn) {
		t.Helper()
		c, u, w := follow(t, client, steps)
		compared, unknown, wrong = compared+c, unknown+u, wrong+w
	}
	report := func(what string, allowed int) {
		t.Logf("%s: %d revisions were compared with their cluster, and %d are unknown", what, compared, unknown)
		if unknown > allowed || compared == 0 {
			t.Errorf("%s: %d are unknown, although every record is there", what, unknown)
		}
		compared, unknown = 0, 0
	}
	for _, second := range outcomes {
		for _, next := range seconds {
			for _, third := range outcomes {
				for _, last := range thirds {
					try(turn{"finished", first}, turn{second, next}, turn{third, last})
				}
			}
		}
	}
	report("pairs", 0)

	// These are what a person meets most.
	good := turn{"finished", first}
	try(good, turn{"timeout", seconds[0]}, turn{"finished", thirds[1]})
	try(good, turn{"atomic timeout", seconds[0]})
	try(turn{"timeout", first}, turn{"finished", seconds[0]}, turn{"finished", thirds[1]})
	try(turn{"finished", "bare=1 web=1"}, turn{"timeout", "bare=1 web=2,more"}, turn{"finished", "bare=1 web=1"})
	try(good, turn{"after", seconds[0]}, good)
	try(good, turn{"before", seconds[0]}, turn{"timeout", seconds[1]}, turn{"atomic after", thirds[1]}, turn{"finished", seconds[0]})
	report("chains", 0)

	// A client that is killed leaves its record as it was. Only a rollback goes on from there, and nobody knows what is deleted.
	for _, goes := range []string{"killed middle", "killed timeout"} {
		for _, dropping := range []string{seconds[0], thirds[1], first} {
			try(good, turn{"finished", thirds[0]}, turn{goes, dropping}, turn{"rollback", ""})
			try(good, turn{"finished", thirds[0]}, turn{"before", seconds[1]}, turn{goes, dropping}, turn{"rollback", ""})
		}
	}
	report("killed", 0)

	// A refused rollback leaves no revision deployed, and the next good upgrade calls it superseded.
	refused := turn{"refused", ""}
	for _, second := range outcomes {
		for _, next := range seconds {
			for _, last := range slices.Concat(seconds, thirds) {
				try(good, turn{second, next}, refused, turn{"finished", last})
				try(good, turn{"finished", next}, refused, turn{second, last}, turn{"finished", next})
			}
		}
	}
	report("refused rollbacks", 0)

	few := []string{"finished", "before", "middle", "after", "timeout", "rollback", "refused"}
	charts := slices.Concat(seconds, thirds)
	for i := 0; i < len(few)*len(few)*len(few)*len(few); i += 2 {
		chain := []turn{good}
		for n := i; len(chain) < 5; n /= len(few) {
			chain = append(chain, turn{few[n%len(few)], charts[(i+2*len(chain))%len(charts)]})
		}
		try(chain...)
	}
	report("chains of five", 70)
	t.Logf("%d objects of failed revisions were left behind, and %d are told", behind, mayRemain)
	if behind == 0 {
		t.Error("nothing was left behind")
	}
	if wrong > 0 {
		t.Errorf("%d counts are wrong", wrong)
	}
}

// follow does the steps, and compares what the reader tells of each revision with the cluster.
// behind and mayRemain count what failed revisions left, and what was told of it.
var behind, mayRemain int

func follow(t *testing.T, client rest.Interface, steps []turn) (compared, unknown, wrong int) {
	t.Helper()
	cluster := &receiver{PrintingKubeClient: fake.PrintingKubeClient{Out: io.Discard, LogOutput: io.Discard}, rest: client, live: make(state)}
	store := &witness{&written{Driver: driver.NewMemory(), last: make(map[int][]byte)}, cluster, make(map[int]state)}
	store.Driver.(*driver.Memory).SetNamespace("payments")
	config := &action.Configuration{Releases: helmstore.Init(store), KubeClient: cluster, Capabilities: chartutil.DefaultCapabilities, Log: func(string, ...any) {}}
	var ends []string // How each revision went. A failure that is undone by itself makes two.
	for i, s := range steps {
		stops, undo := strings.CutPrefix(s.goes, "atomic ")
		stops, killed := strings.CutPrefix(stops, "killed ")
		cleans := stops == "cleaned"
		if cleans {
			stops = "after"
		}
		if cluster.stops = stops; stops == "finished" || stops == "rollback" {
			cluster.stops = ""
		}
		var err error
		switch {
		case i == 0:
			install := action.NewInstall(config)
			install.ReleaseName, install.Namespace, install.Wait = "checkout", "payments", true
			_, err = install.Run(chartOf(s.objects), nil)
		case stops == "rollback", stops == "refused":
			rollback := action.NewRollback(config)
			rollback.Version = 1
			if stops == "refused" {
				cluster.stops, stops = "middle", "middle"
			} else {
				stops = "finished"
			}
			err = rollback.Run("checkout")
		default:
			upgrade := action.NewUpgrade(config)
			upgrade.Namespace, upgrade.Wait, upgrade.Atomic, upgrade.CleanupOnFail = "payments", true, undo, cleans
			_, err = upgrade.Run("checkout", chartOf(s.objects), nil)
		}
		if (err == nil) != (stops == "finished") {
			t.Fatal(steps, i, err)
		}
		if killed {
			last, err := config.Releases.Last("checkout")
			if err != nil {
				t.Fatal(err)
			}
			last.SetStatus(release.StatusPendingUpgrade, "Preparing upgrade")
			if err := config.Releases.Update(last); err != nil {
				t.Fatal(err)
			}
		}
		if ends = append(ends, stops); undo {
			ends = append(ends, "finished")
		}
	}
	var items []v1.Secret
	has := make(map[int]state) // The objects of each record.
	for revision, r := range timed(t, store.last) {
		list, err := cluster.Build(strings.NewReader(r.Manifest), false)
		if err != nil {
			t.Fatal(err)
		}
		has[revision] = make(state)
		for _, info := range list {
			has[revision][info.Name] = dataOf(info)
		}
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
		t.Fatal(steps, err, len(got.History), ends)
	}
	store.had[len(ends)+1] = cluster.live
	told, base := make(state), 0
	for i, end := range ends {
		revision, row := i+1, got.History[len(ends)-i-1]
		// A rollback that finished has the sentence of one that a killed client left, once a rollback after it was refused.
		if doubted := end == "finished" && !row.Finished && strings.HasPrefix(row.Description, "Rollback to") && i+1 < len(ends) && ends[i+1] == "middle"; doubted {
			return compared, unknown + 1, wrong
		}
		if want := map[string]string{"before": "before", "after": "after"}[end]; row.Finished != (end == "finished") || row.StoppedAt != want {
			t.Errorf("%v: r%d went %q and was told as finished: %v, stopped: %q", steps, revision, end, row.Finished, row.StoppedAt)
		}
		before, after := store.had[revision], store.had[revision+1]
		if end == "before" && !reflect.DeepEqual(before, after) {
			t.Fatalf("%v: r%d: the cluster received something", steps, revision)
		}
		if row.Change.First != (base == 0) || row.Change.Against != base {
			t.Errorf("%v: r%d is told against r%d (nothing: %v), and r%d is the last that finished", steps, revision, row.Change.Against, row.Change.First, base)
		}
		if end != "finished" {
			continue
		}
		since, known := base, told.clone()
		now := make(state)
		for name := range after {
			if data := has[revision][name]; data != nil {
				now[name] = data
			} else if told[name] != nil {
				now[name] = told[name]
			}
		}
		told = now
		if base = revision; since == 0 {
			continue
		}
		if !row.Change.ObjectsKnown {
			unknown++
			continue
		}
		var names []string
		for _, o := range row.Change.Objects {
			if !o.Hook && o.Change != "kept" && o.Change != "mayRemain" {
				names = append(names, o.Change+" "+o.Name)
			}
			if _, there := after[o.Name]; o.Change == "kept" && !there {
				wrong++
				t.Logf("%v: r%d kept %s, which is gone", steps, revision, o.Name)
			}
		}
		slices.Sort(names)
		if row.Change.Added+row.Change.Removed+row.Change.Differs != len(names) {
			t.Errorf("%v: r%d counts others than it names: %+v", steps, revision, row.Change)
		}
		compared++
		received, open := differsIn(store.had[since+1], after, known, has[since], has[revision])
		for _, o := range row.Change.Objects {
			if o.Change == "mayRemain" { // It may say so of one that is gone.
				received = slices.DeleteFunc(received, func(is string) bool { return is == "removed "+o.Name })
			}
		}
		for name := range after {
			_, was := store.had[since+1][name]
			made := false
			for between := since + 1; between < revision; between++ {
				made = made || has[between][name] != nil
			}
			if made && !was && has[since][name] == nil && has[revision][name] == nil {
				behind++
				if !slices.ContainsFunc(row.Change.Behind.Objects, func(o manifests.Object) bool { return o.Name == name }) {
					wrong++
					t.Logf("%v: r%d does not say that %s remains", steps, revision, name)
				}
			}
		}
		mayRemain += row.Change.Behind.Count
		names = slices.DeleteFunc(names, func(name string) bool {
			object, differs := strings.CutPrefix(name, "differs ")
			return differs && slices.Contains(open, object)
		})
		if !slices.Equal(names, received) {
			wrong++
			t.Logf("%v: r%d against r%d\n told %v\n is   %v", steps, revision, since, names, received)
		}
	}
	return compared, unknown, wrong
}
