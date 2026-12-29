package releases

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
	"testing"
	"time"

	v1 "k8s.io/api/core/v1"
	"k8s.io/client-go/rest"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/helmtest"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
)

func serve(t *testing.T, items ...v1.Secret) *Reader {
	reader, _ := serving(t, items...)
	return reader
}

func connected(t *testing.T, config *rest.Config) *helmtest.Connection {
	t.Helper()
	from, err := helmtest.Connect(config)
	if err != nil {
		t.Fatal(err)
	}
	return from
}

func serving(t *testing.T, items ...v1.Secret) (*Reader, *kubetest.Server) {
	t.Helper()
	server := kubetest.InMemory(t)
	server.Put(items...)
	reader := New(connected(t, server.Config), inSecrets)
	reader.pause = func(int) time.Duration { return time.Millisecond }
	return reader, server
}

func stored(t *testing.T, revision int, fields map[string]any) v1.Secret {
	t.Helper()
	record := map[string]any{
		"name": "checkout", "namespace": "payments", "version": revision,
		"info":  map[string]any{"status": "deployed"},
		"chart": map[string]any{"metadata": map[string]any{"name": "edge", "version": "1.0.0"}},
	}
	for name, value := range fields {
		record[name] = value
	}
	data, err := json.Marshal(record)
	if err != nil {
		t.Fatal(err)
	}
	s := fixture("payments", revision, "deployed")
	s.Data["release"] = encoded(string(data), true)
	return s
}

func TestDescribeReadsPayloadsOnceForEachChange(t *testing.T) {
	reader, server := serving(t, fixture("payments", 1, "superseded"), fixture("payments", 2, "deployed"))
	expect := func(want map[string]int) {
		t.Helper()
		for range 3 {
			if _, err := reader.Describe(t.Context(), "payments", "checkout"); err != nil {
				t.Fatal(err)
			}
		}
		if got, _ := server.Requests(); !maps.Equal(got, want) {
			t.Fatalf("%v", got)
		}
	}
	expect(map[string]int{"list secrets in payments metadata": 3, "list secrets in payments": 1})
	server.Put(fixture("payments", 1, "failed"))
	expect(map[string]int{"list secrets in payments metadata": 3, "list secrets in payments": 1})
	got, err := reader.Describe(t.Context(), "payments", "checkout")
	if err != nil || revisions(got.History) != "2:deployed 1:failed" {
		t.Fatalf("%s %v", revisions(got.History), err)
	}
}

func revisions(rows []Revision) string {
	var words []string
	for _, r := range rows {
		words = append(words, fmt.Sprintf("%d:%s", r.Revision, r.Status))
	}
	return strings.Join(words, " ")
}

func TestDescribeKeepsPrunedAndUnreadableHistory(t *testing.T) {
	broken := fixture("payments", 9, "failed")
	broken.Data["release"] = []byte("bad")
	// Storage lists by name: 10 before 7. Revisions 1 to 6 are gone.
	reader := serve(t, fixture("payments", 10, "failed"), fixture("payments", 7, "superseded"), fixture("payments", 8, "deployed"), broken)
	got, err := reader.Describe(t.Context(), "payments", "checkout")
	if err != nil || got.Revision != 10 || got.Omitted != 0 || revisions(got.History) != "10:failed 9:unreadable 8:deployed 7:superseded" {
		t.Fatalf("%s %+v %v", revisions(got.History), got, err)
	}
}

func TestDescribeBoundsHistory(t *testing.T) {
	var items []v1.Secret
	for i := range 2*maxHistory + 7 {
		items = append(items, fixture("payments", i+1, "superseded"))
	}
	got, err := serve(t, items...).Describe(t.Context(), "payments", "checkout")
	if err != nil || len(got.History) != maxHistory || got.Omitted != maxHistory+7 || got.History[0].Revision != len(items) || got.History[maxHistory-1].Revision != len(items)-maxHistory+1 {
		t.Fatalf("%d kept, %d omitted: %v", len(got.History), got.Omitted, err)
	}
}

func TestDescribeStopsAtTheSharedBudget(t *testing.T) {
	t.Parallel()
	items := []v1.Secret{stored(t, 9, nil)}
	for i := range 5 {
		items = append(items, stored(t, i+1, map[string]any{"manifest": strings.Repeat("a", maxExpanded-4096)}))
	}
	got, err := serve(t, items...).Describe(t.Context(), "payments", "checkout")
	if err != nil || got.Status != "deployed" || got.History[0].Revision != 9 || got.History[len(got.History)-1].Status != "deployed" || !strings.Contains(revisions(got.History), "unread ") && !strings.Contains(revisions(got.History), "5:unread") {
		t.Fatalf("%s: %v", revisions(got.History), err)
	}
}

func TestIdentitiesLeaveBodiesBehind(t *testing.T) {
	hook := map[string]any{
		"name": "migrate", "kind": "Job", "events": []string{"pre-upgrade"}, "weight": -5, "manifest": "leak: hook",
		"last_run": map[string]any{"started_at": "2026-12-16T18:00:00Z", "completed_at": "", "phase": "Failed"},
	}
	manifest := `---
# Source: only a comment
---
apiVersion: v1
kind: Secret
metadata: {name: token, annotations: {note: leak-annotation}}
stringData:
  password: leak-password
---
kind: Secret
metadata: {name: [leak-shape]}
---
{leak: [unterminated
---
leak: no identity
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: web, namespace: other}
---
kind: ConfigMap
metadata: {name: big}
data: {leak: ` + strings.Repeat("x", manifests.MaxDocument) + `}
`
	reader := serve(t, stored(t, 1, map[string]any{"manifest": manifest, "hooks": []any{hook}, "config": map[string]any{"leak": "values"}}))
	got, err := reader.Describe(t.Context(), "payments", "checkout")
	if err != nil {
		t.Fatal(err)
	}
	want := []manifests.Object{{APIVersion: "apps/v1", Kind: "Deployment", Name: "web", Namespace: "other"}, {APIVersion: "v1", Kind: "Secret", Name: "token"}}
	if !slices.Equal(got.Objects, want) || got.Skipped != 4 || got.ManifestCut {
		t.Fatalf("%+v, %d skipped", got.Objects, got.Skipped)
	}
	if len(got.Hooks) != 1 || got.Hooks[0].Phase != "Failed" || got.Hooks[0].Weight != -5 || got.Hooks[0].Completed != "" || got.Hooks[0].Started == "" {
		t.Fatalf("%+v", got.Hooks)
	}
	public, err := json.Marshal(got.Object())
	if err != nil || strings.Contains(string(public), "leak") {
		t.Fatalf("a body left the reader: %s %v", public, err)
	}
}

func TestDescribeSaysTheGroupOfAHookByItsOwnManifest(t *testing.T) {
	hook := func(name, manifest string) map[string]any {
		return map[string]any{"name": name, "kind": "Role", "manifest": manifest, "events": []any{"pre-install"}}
	}
	hooks := []any{
		hook("read", "apiVersion: rbac.authorization.k8s.io/v1\nkind: Role\nmetadata: {name: read, namespace: ops}\n"),
		hook("broken", "{[unterminated"),
		hook("other", "apiVersion: v1\nkind: Secret\nmetadata: {name: other}\n"),
	}
	reader := serve(t, stored(t, 1, map[string]any{"hooks": hooks}))
	got, err := reader.Describe(t.Context(), "payments", "checkout")
	if err != nil {
		t.Fatal(err)
	}
	var heads []string
	for _, h := range got.Hooks {
		heads = append(heads, h.Name+" "+h.APIVersion+" "+h.Namespace)
	}
	if want := []string{"read rbac.authorization.k8s.io/v1 ops", "broken  ", "other  "}; !slices.Equal(heads, want) {
		t.Fatalf("%q", heads)
	}
}

func TestOneDenseHookTakesNoGroupFromTheNext(t *testing.T) {
	hooks := []any{
		map[string]any{"name": "dense", "kind": "Job", "manifest": "a: [" + strings.Repeat(",", 1<<20+1) + "]"},
		map[string]any{"name": "next", "kind": "Job", "manifest": "apiVersion: batch/v1\nkind: Job\nmetadata: {name: next}\n"},
	}
	reader := serve(t, stored(t, 1, map[string]any{"hooks": hooks}))
	got, err := reader.Describe(t.Context(), "payments", "checkout")
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Hooks) != 2 || got.Hooks[1].APIVersion != "batch/v1" {
		t.Fatalf("%+v", got.Hooks)
	}
}

func TestDenseHooksShareATotal(t *testing.T) {
	dense := "a: [" + strings.Repeat(",", 1<<20+1) + "]"
	for _, c := range []struct {
		dense int
		want  string
	}{{3, "batch/v1"}, {4, ""}} {
		var hooks []any
		for i := range c.dense {
			hooks = append(hooks, map[string]any{"name": fmt.Sprint("dense", i), "kind": "Job", "manifest": dense})
		}
		hooks = append(hooks, map[string]any{"name": "next", "kind": "Job", "manifest": "apiVersion: batch/v1\nkind: Job\nmetadata: {name: next}\n"})
		reader := serve(t, stored(t, 1, map[string]any{"hooks": hooks}))
		got, err := reader.Describe(t.Context(), "payments", "checkout")
		if err != nil {
			t.Fatal(err)
		}
		if len(got.Hooks) != c.dense+1 || got.Hooks[c.dense].APIVersion != c.want {
			t.Fatalf("after %d dense hooks: %+v", c.dense, got.Hooks)
		}
	}
}

func TestDescribeBoundsOneRecord(t *testing.T) {
	var many strings.Builder
	for i := range manifests.MaxObjects + 3 {
		fmt.Fprintf(&many, "---\nkind: ConfigMap\nmetadata: {name: c%d}\n", i)
	}
	notes := strings.Repeat("é", maxNotes)
	reader := serve(t, stored(t, 1, map[string]any{"manifest": many.String(), "info": map[string]any{"status": "failed", "notes": notes, "description": notes}}))
	got, err := reader.Describe(t.Context(), "payments", "checkout")
	if err != nil || len(got.Objects) != manifests.MaxObjects || got.MoreObjects != 3 || len(got.Notes) > maxNotes || !got.NotesTruncated || len(got.Description) > maxDescription || strings.ContainsRune(got.Notes, '\uFFFD') {
		t.Fatalf("%d objects, %d more, %d of notes: %v", len(got.Objects), got.MoreObjects, len(got.Notes), err)
	}
	// An optional part of an unexpected shape must not hide the state.
	reader = serve(t, stored(t, 1, map[string]any{"hooks": "none", "info": map[string]any{"status": "failed"}}))
	if got, err = reader.Describe(t.Context(), "payments", "checkout"); err != nil || got.Status != "failed" || !got.ManifestCut {
		t.Fatalf("%+v %v", got, err)
	}
}
