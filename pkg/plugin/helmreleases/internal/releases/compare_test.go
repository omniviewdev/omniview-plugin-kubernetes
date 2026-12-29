package releases

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	v1 "k8s.io/api/core/v1"
)

func manifestOf(documents ...string) string { return "---\n" + strings.Join(documents, "\n---\n") }

func configMap(name, value string) string {
	return fmt.Sprintf("apiVersion: v1\nkind: ConfigMap\nmetadata: {name: %s}\ndata: {v: %s}", name, value)
}

func changesOf(t *testing.T, items ...v1.Secret) []Change {
	t.Helper()
	got, err := serve(t, items...).Describe(t.Context(), "payments", "checkout")
	if err != nil {
		t.Fatal(err)
	}
	var changes []Change
	for _, r := range got.History {
		changes = append(changes, r.Change)
	}
	return changes
}

func words(c Change) string {
	var out []string
	for _, o := range c.Objects {
		word := o.Change + " " + o.Kind + "/" + o.Name
		if o.Hook {
			word += " hook"
		}
		out = append(out, word)
	}
	for _, v := range c.Values {
		out = append(out, fmt.Sprintf("%s:%d", v.Name, v.Settings))
	}
	return strings.Join(out, ", ")
}

func TestChangeNamesWhatDiffersFromTheOlderStoredRevision(t *testing.T) {
	hook := func(body, phase string) []any {
		return []any{map[string]any{"name": "migrate", "kind": "Job", "manifest": body, "last_run": map[string]any{"phase": phase}}}
	}
	same := configMap("same", "1")
	got := changesOf(t,
		// Storage lists by name. Revision 3 is gone, so 4 is compared with 2.
		stored(t, 10, map[string]any{"manifest": manifestOf(configMap("new", "1"), same), "hooks": hook("a", "Succeeded"), "config": map[string]any{"image": map[string]any{"tag": "2"}, "list": []any{1, 2}}}),
		stored(t, 1, map[string]any{"manifest": manifestOf(same)}),
		stored(t, 2, map[string]any{"manifest": manifestOf(same, configMap("old", "1")), "hooks": hook("a", ""), "config": map[string]any{"image": map[string]any{"tag": "1", "pull": "x"}}}),
		stored(t, 4, map[string]any{"manifest": manifestOf(configMap("old", "2"), same), "hooks": hook("b", ""), "config": map[string]any{"image": map[string]any{"tag": "1", "pull": "x"}}}),
	)
	if len(got) != 4 {
		t.Fatalf("%d revisions", len(got))
	}
	for i, want := range []struct {
		against int
		words   string
	}{
		{4, "added ConfigMap/new, differs Job/migrate hook, removed ConfigMap/old, image:2, list:1"},
		// The order of documents and the last run of a hook are not changes of the manifest.
		{2, "differs ConfigMap/old, differs Job/migrate hook"},
		{1, "added ConfigMap/old, added Job/migrate hook, image:2"},
		{0, ""},
	} {
		if got[i].Against != want.against || words(got[i]) != want.words {
			t.Errorf("%d: against %d: %s", i, got[i].Against, words(got[i]))
		}
	}
	if c := got[0]; !c.ObjectsKnown || !c.ValuesKnown || c.Added != 1 || c.Removed != 1 || c.Differs != 0 || c.Hooks.Differs != 1 || c.Settings != 3 {
		t.Errorf("%+v", c)
	}
}

// Many charts name their tests anew each time. Such a hook is no other one, and only what else differs in it is told.
func TestAHookWithANewNameEachTimeIsTheSameHook(t *testing.T) {
	hook := func(name, image string) []any {
		return []any{map[string]any{"name": name, "kind": "Pod", "path": "web/templates/tests/grpc.yaml", "events": []any{"test"},
			"manifest": "apiVersion: v1\nkind: Pod\nmetadata: {name: " + name + "}\nspec: {containers: [{name: c, image: " + image + "}]}"}}
	}
	same := manifestOf(configMap("same", "1"))
	secrets := []v1.Secret{
		stored(t, 1, map[string]any{"manifest": same, "hooks": hook("web-test-aaaaa", "one")}),
		stored(t, 2, map[string]any{"manifest": same, "hooks": hook("web-test-bbbbb", "one")}),
		stored(t, 3, map[string]any{"manifest": same, "hooks": hook("web-test-ccccc", "two")}),
		stored(t, 4, map[string]any{"manifest": same, "hooks": hook("web-test-ddddd", "two, args: [web-test-ddddd]")}),
		stored(t, 5, map[string]any{"manifest": same, "hooks": hook("web-test-eeeee", "two, args: [web-test-eeeee]")}),
	}
	got := changesOf(t, secrets...)
	if words(got[0]) != "differs Pod/web-test-eeeee hook" {
		t.Errorf("a name in its arguments is no difference: %+v", got[0])
	}
	got = got[2:]
	if words(got[1]) != "" || got[1].Added+got[1].Removed+got[1].Differs != 0 {
		t.Errorf("%+v", got[1])
	}
	if words(got[0]) != "differs Pod/web-test-ccccc hook" || got[0].Objects[0].Was != "web-test-bbbbb" || got[0].Hooks.Differs != 1 || got[0].Differs != 0 {
		t.Errorf("%+v", got[0])
	}
	reader := serve(t, secrets...)
	for _, c := range []struct{ from, to, differs int }{{1, 2, 0}, {2, 3, 1}} {
		compared, err := reader.Compare(t.Context(), "payments", "checkout", c.from, c.to)
		if err != nil || compared.Added+compared.Removed+compared.Differs != 0 || compared.Hooks.Differs != c.differs || len(compared.Objects) != c.differs {
			t.Fatalf("%d and %d: %+v, %v", c.from, c.to, compared, err)
		}
		for _, o := range compared.Objects {
			for _, f := range o.Fields {
				if f.Path == "metadata.name" {
					t.Error("the name is told as a difference")
				}
			}
			if o.Was != "web-test-bbbbb" || len(o.Fields) == 0 {
				t.Errorf("%+v", o)
			}
		}
	}
}

func TestChangeTellsNoValueNorAnythingToTestAGuessWith(t *testing.T) {
	secret := func(password string) string {
		return "apiVersion: v1\nkind: Secret\nmetadata: {name: keys}\nstringData: {password: " + password + "}"
	}
	config := func(password string) map[string]any {
		return map[string]any{
			"auth":              map[string]any{"password": password, "tokens": map[string]any{"token-" + password: "admin"}},
			"user@corp.example": password, "sk+live/" + password: true, strings.Repeat("a", 41): password,
			"plain": password,
		}
	}
	reader := serve(t,
		stored(t, 1, map[string]any{"manifest": manifestOf(secret("hunter1")), "config": config("hunter1")}),
		stored(t, 2, map[string]any{"manifest": manifestOf(secret("hunter2")), "config": config("hunter2")}),
	)
	got, err := reader.Describe(t.Context(), "payments", "checkout")
	if err != nil {
		t.Fatal(err)
	}
	// Names below the top level, and top-level names no template could ask for, are only counted.
	c := got.History[0].Change
	if words(c) != "differs Secret/keys, auth:3, plain:1" || c.Settings != 8 {
		t.Fatalf("%s, %d settings", words(c), c.Settings)
	}
	raw, err := json.Marshal(got.Object())
	if err != nil {
		t.Fatal(err)
	}
	public := string(raw)
	leaks := []string{"hunter", "token", "password", "corp", "live", strings.Repeat("a", 41), "stringData"}
	for _, text := range []string{"hunter2", `"hunter2"`, secret("hunter2"), "plain"} {
		sum := sha256.Sum256([]byte(text))
		leaks = append(leaks, hex.EncodeToString(sum[:])[:12], base64.StdEncoding.EncodeToString(sum[:])[:12])
	}
	for _, leak := range leaks {
		if strings.Contains(public, leak) {
			t.Errorf("%q left the reader: %s", leak, public)
		}
	}
}

func TestChangeIsUnknownWhenARevisionWasNotReadWhole(t *testing.T) {
	broken := stored(t, 3, nil)
	broken.Data["release"] = []byte("bad")
	var crowded, many []string
	settings := map[string]any{}
	for i := range maxCompared + 1 {
		crowded = append(crowded, configMap(fmt.Sprintf("c%d", i), "1"))
		settings[fmt.Sprintf("s%d", i)] = i
	}
	for i := range maxChanges + 4 {
		many = append(many, configMap(fmt.Sprintf("m%d", i), "1"))
	}
	got := changesOf(t,
		stored(t, 1, map[string]any{"manifest": manifestOf(crowded...), "config": settings}),
		stored(t, 2, map[string]any{"manifest": manifestOf(many...), "config": map[string]any{"a": 1}}),
		broken,
		stored(t, 4, nil),
		stored(t, 5, map[string]any{"config": "not a map", "manifest": manifestOf(append(many, "{leak: [unterminated")...)}),
		stored(t, 6, map[string]any{"hooks": "none"}),
	)
	slices.Reverse(got)
	for i, want := range []Change{
		{},
		{Against: 1},
		{Against: 2},
		{Against: 3},
		{Against: 4, ObjectsKnown: true, Unidentified: true, Added: maxChanges + 4},
		{Against: 5, Unidentified: true},
	} {
		c := got[i]
		if c.Against != want.Against || c.ObjectsKnown != want.ObjectsKnown || c.ValuesKnown || c.Unidentified != want.Unidentified || c.Added != want.Added || c.Removed+c.Differs+c.Settings+len(c.Values) != 0 {
			t.Errorf("revision %d: %+v", i+1, c)
		}
	}
	if len(got[4].Objects) != maxChanges {
		t.Errorf("%d objects are named", len(got[4].Objects))
	}
}

func TestChangeNamesAreBoundedForTheWholeHistory(t *testing.T) {
	var items []v1.Secret
	for revision := range 40 {
		var documents []string
		config := map[string]any{}
		for i := range maxChanges {
			documents = append(documents, configMap(fmt.Sprintf("c%d", i), fmt.Sprint(revision)))
			config[fmt.Sprintf("v%d", i)] = revision
		}
		items = append(items, stored(t, revision+1, map[string]any{"manifest": manifestOf(documents...), "config": config}))
	}
	total := 0
	for _, c := range changesOf(t, items...) {
		if c.Against != 0 && (c.Differs != maxChanges || c.Settings != maxChanges || len(c.Values) > maxValueNames) {
			t.Fatalf("a count was cut: %+v", c)
		}
		total += len(c.Objects) + len(c.Values)
	}
	if total != maxAllChanges {
		t.Fatalf("%d names", total)
	}
}

func containersOf(name string, count int, tag string) string {
	var list []string
	for i := range count {
		list = append(list, fmt.Sprintf("{name: c%d, image: 'app:%s'}", i, tag))
	}
	return "apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: " + name + "}\nspec: {template: {spec: {containers: [" + strings.Join(list, ", ") + "]}}}"
}

func TestImagesThatAreNotToldAreCounted(t *testing.T) {
	// One object may tell twenty.
	object := changesOf(t, stored(t, 1, map[string]any{"manifest": manifestOf(containersOf("web", 30, "1"))}), stored(t, 2, map[string]any{"manifest": manifestOf(containersOf("web", 30, "2"))}))[0].object()["objects"].([]any)[0].(map[string]any)
	if len(object["fields"].([]any)) != maxMain || object["moreFields"] != 30-maxMain {
		t.Errorf("%d fields and %v more", len(object["fields"].([]any)), object["moreFields"])
	}
	// A history may tell a thousand names. What an older revision cannot tell any more it counts.
	items := make([]v1.Secret, 3)
	for revision := range items {
		var documents []string
		for i := range 45 {
			documents = append(documents, containersOf(fmt.Sprintf("w%d", i), maxMain, fmt.Sprint(revision)))
		}
		items[revision] = stored(t, revision+1, map[string]any{"manifest": manifestOf(documents...)})
	}
	silent := 0
	for _, item := range changesOf(t, items...)[1].object()["objects"].([]any) {
		object := item.(map[string]any)
		fields, _ := object["fields"].([]any)
		more, _ := object["moreFields"].(int)
		if len(fields)+more != maxMain {
			t.Fatalf("%d fields and %d more", len(fields), more)
		}
		if len(fields) == 0 {
			silent++
		}
	}
	if silent == 0 {
		t.Error("the history told everything, so this proves nothing")
	}
}

// Whoever may write a Secret can put anything in the place of an image.
func TestAHostileImageIsNotKept(t *testing.T) {
	t.Parallel()
	texts := manifests.NewDocuments()
	var main []map[string]any
	read := func(document string) {
		texts.Each(document, func(e manifests.Entry) { main = append(main, e.Main) })
	}
	image := func(value string) string {
		return "apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: web}\nspec: {replicas: " + value + ", template: {spec: {containers: [{name: " + value + ", image: " + value + "}]}}}"
	}
	read(image("[" + strings.Repeat("{},", 20_000) + "{}]"))
	read(image("{a: " + strings.Repeat("x", 20_000) + "}"))
	read(image(strings.Repeat("x", 20_000)))
	read(image(strings.Repeat("9", 20_000)))
	read(containersOf("web", 5000, "1"))
	if len(main) != 5 {
		t.Fatalf("%d objects", len(main))
	}
	for i, kept := range main {
		if size := len(fmt.Sprint(kept)); size > 10_000 {
			t.Errorf("%d: %d bytes are kept", i, size)
		}
	}
	// A change is still a change, and tells nothing.
	got := changesOf(t, stored(t, 1, map[string]any{"manifest": manifestOf(deployment("web", "app:1", 1, ""))}), stored(t, 2, map[string]any{"manifest": manifestOf(deployment("web", "app:"+strings.Repeat("hunter2", 200), 1, ""))}))
	if fields := got[0].Objects[0].Main.Fields; len(fields) != 1 || !fields[0].Hidden || fields[0].To != "" {
		t.Errorf("%+v", fields)
	}
}

// One history reads many documents, and few characters state a container.
func TestTheContainersOfAHistoryAreBounded(t *testing.T) {
	t.Parallel()
	texts := manifests.NewDocuments()
	kept := 0
	for i := range 700 {
		texts.Each(strings.Replace(containersOf("web", 100, "1"), "web", fmt.Sprintf("w%d", i), 1), func(e manifests.Entry) { kept += strings.Count(fmt.Sprint(e.Main), "image:") })
	}
	if kept != 50_000 {
		t.Errorf("%d containers are kept", kept)
	}
	// The newest revision is read last, and with a budget of its own.
	texts.Renew()
	texts.Each(containersOf("newest", 1, "2"), func(e manifests.Entry) {
		if !strings.Contains(fmt.Sprint(e.Main), "app:2") {
			t.Errorf("%v", e.Main)
		}
	})
}

func deployment(name, image string, replicas int, more string) string {
	return fmt.Sprintf("apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: %s}\nspec:\n  replicas: %d\n  template:\n    spec:\n      containers:\n      - {name: web, image: %q, env: [{name: TOKEN, value: %q}]}", name, replicas, image, more)
}

func TestChangeTellsTheImageAndTheReplicasThatMoved(t *testing.T) {
	main := func(c Change) string {
		var out []string
		for _, o := range c.Objects {
			for _, f := range o.Main.Fields {
				out = append(out, fmt.Sprintf("%s %s %s>%s hidden=%t", o.Name, f.Path, f.From, f.To, f.Hidden))
			}
		}
		return strings.Join(out, ", ")
	}
	got := changesOf(t,
		stored(t, 1, map[string]any{"manifest": manifestOf(deployment("web", "app:1", 3, "a"))}),
		stored(t, 2, map[string]any{"manifest": manifestOf(deployment("web", "app:2", 4, "hunter2"))}),
		stored(t, 3, map[string]any{"manifest": manifestOf(deployment("web", "app:2", 4, "hunter3"))}),
		stored(t, 4, map[string]any{"manifest": manifestOf(deployment("web", "not an image hunter2", 4, "hunter3"))}),
		stored(t, 5, map[string]any{"manifest": manifestOf(deployment("web", "app:5", 4, "x"), "kind: Broken")}),
	)
	for i, want := range []string{
		// A record that could not be judged whole tells no value.
		"web spec.template.spec.containers[*].image > hidden=true",
		"web spec.template.spec.containers[web].image > hidden=true",
		"",
		"web spec.replicas 3>4 hidden=false, web spec.template.spec.containers[web].image app:1>app:2 hidden=false",
		"",
	} {
		if main(got[i]) != want {
			t.Errorf("%d: %s", i, main(got[i]))
		}
	}
	raw, err := json.Marshal(got[3].object())
	if err != nil || strings.Contains(string(raw), "hunter") || !strings.Contains(string(raw), `"from":"app:1"`) {
		t.Errorf("%s, %v", raw, err)
	}
}

func TestAChangedHookHasTheGroupOfItsManifest(t *testing.T) {
	hook := func(body string) map[string]any {
		return map[string]any{"hooks": []any{map[string]any{"name": "load", "kind": "Job", "path": "shop/templates/load.yaml", "events": []any{"pre-upgrade"}, "manifest": "apiVersion: batch/v1\nkind: Job\nmetadata: {name: load, namespace: ops}\nspec: {parallelism: " + body + "}\n"}}}
	}
	reader := serve(t, stored(t, 1, hook("1")), stored(t, 2, hook("2")))
	got, err := reader.Describe(t.Context(), "payments", "checkout")
	if err != nil {
		t.Fatal(err)
	}
	listed := got.History[0].Change.Objects
	if len(listed) != 1 || !listed[0].Hook || listed[0].APIVersion != "batch/v1" || listed[0].Namespace != "ops" {
		t.Fatalf("%+v", listed)
	}
	if own := got.Hooks[0]; own.APIVersion != listed[0].APIVersion || own.Namespace != listed[0].Namespace {
		t.Fatalf("%+v is not %+v", own, listed[0])
	}
}

// A list that is cut keeps what runs Pods, whatever else changed, and counts no hook as an object.
func TestALongChangeTellsWhatRunsPodsFirst(t *testing.T) {
	revision := func(value string) map[string]any {
		var objects []string
		for i := range maxChanges + 10 {
			objects = append(objects, configMap(fmt.Sprintf("a%03d", i), value))
		}
		objects = append(objects, "apiVersion: apps/v1\nkind: StatefulSet\nmetadata: {name: zoo}\nspec: {serviceName: s"+value+"}")
		return map[string]any{"manifest": manifestOf(objects...), "hooks": []any{map[string]any{"name": "load", "kind": "Job", "manifest": "apiVersion: batch/v1\nkind: Job\nmetadata: {name: load}\nspec: {parallelism: " + value + "}"}}}
	}
	got := changesOf(t, stored(t, 1, revision("1")), stored(t, 2, revision("2")))[0]
	said := words(got)
	if got.Differs != maxChanges+11 || got.Hooks.Differs != 1 || len(got.Objects) != maxChanges || !strings.Contains(said, "StatefulSet/zoo") || !strings.Contains(said, "Job/load hook") {
		t.Fatalf("%d objects, %+v, %d told: %s", got.Differs, got.Hooks, len(got.Objects), said)
	}
}
