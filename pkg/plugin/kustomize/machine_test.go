package kustomize

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
	"sync"
	"testing"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	kubeyaml "sigs.k8s.io/yaml"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/changetest"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
)

// liveBody answers one object as the cluster has it, whatever is asked.
type liveBody struct {
	fakeCluster
	body map[string]any
}

func (l *liveBody) Body(context.Context, string, cluster.Ref) (*unstructured.Unstructured, error) {
	return &unstructured.Unstructured{Object: l.body}, nil
}

func fieldsIn(t *testing.T, text string) map[string]any {
	t.Helper()
	body, err := kubeyaml.YAMLToJSON([]byte(text))
	if err != nil {
		t.Fatal(err)
	}
	var out map[string]any
	if err := decodeNumbers(body, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

// The objects of a cluster are changed here before anything is cut from them or written in another way, one place at a time.
func TestEachChangeOfAnObjectAsTheClusterHasItIsSaid(t *testing.T) {
	const full = "cfg-2456789bcd"
	cases := changetest.ServerCases()
	named := "spec: {containers: [{name: web, image: nginx, envFrom: [{configMapRef: {name: " + full + "}}]}], volumes: [{name: v, secret: {secretName: login-bcdfgh2456}}]}"
	cases["generated names"] = changetest.Case{APIVersion: "v1", Kind: "Pod", Name: "it", Stated: named, Live: named}
	cases["two contents of one name"] = cases["generated names"]
	cases["a generated object"] = changetest.Case{APIVersion: "v1", Kind: "ConfigMap", Name: full, Stated: "data: {a: b}", Live: "data: {a: b}"}
	const own = "spec: {a: 1, b: text, c: true, g: [a, b], h: [{name: a, i: 1}, {name: b, i: 2}], j: [{k: 1}, {k: 2}], l: {}, ref: {name: " + full + "}}"
	cases["an own kind"] = changetest.Case{APIVersion: "x.test/v1", Kind: "Thing", Name: "it", Stated: own, Live: own}
	var mu sync.Mutex
	tried, used := 0, map[string]bool{}
	t.Cleanup(func() {
		t.Logf("%d changes of %d objects", tried, len(cases))
		for place, why := range changetest.ReasonsBefore {
			if !used[why] {
				t.Errorf("nothing is taken away at %s any more", place)
			}
		}
	})
	for _, name := range slices.Sorted(maps.Keys(cases)) {
		c := cases[name]
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			head := map[string]any{"name": c.Name}
			if c.Kind != "ClusterRole" {
				head["namespace"] = "shop"
			}
			stated, live := fieldsIn(t, c.Stated), fieldsIn(t, c.Live)
			for _, fields := range []map[string]any{stated, live} {
				metadata, _ := fields["metadata"].(map[string]any)
				metadata = maps.Clone(metadata)
				if metadata == nil {
					metadata = map[string]any{}
				}
				maps.Copy(metadata, head)
				fields["apiVersion"], fields["kind"], fields["metadata"] = c.APIVersion, c.Kind, metadata
			}
			metadata := live["metadata"].(map[string]any)
			maps.Copy(metadata, map[string]any{"uid": "u", "resourceVersion": "7", "generation": json.Number("2"), "creationTimestamp": "2026-12-26T00:00:00Z", "managedFields": []any{map[string]any{"manager": "x", "operation": "Update"}}, "selfLink": "/x"})
			notes, _ := metadata["annotations"].(map[string]any)
			notes = maps.Clone(notes)
			if notes == nil {
				notes = map[string]any{}
			}
			notes["kubectl.kubernetes.io/last-applied-configuration"], notes["deployment.kubernetes.io/revision"] = `{"kind":"`+c.Kind+`"}`, "3"
			metadata["annotations"] = notes
			if _, ok := live["status"]; !ok {
				live["status"] = map[string]any{"phase": "x"}
			}
			objects := []built{
				{Object: Object{APIVersion: c.APIVersion, Kind: c.Kind, Namespace: "shop", Name: c.Name}, Fields: stated},
				{Object: Object{APIVersion: "v1", Kind: "ConfigMap", Namespace: "shop", Name: full}, Hashed: true, Fields: map[string]any{}},
				{Object: Object{APIVersion: "v1", Kind: "Secret", Namespace: "shop", Name: "login-bcdfgh2456"}, Fields: map[string]any{}},
			}
			if c.Name == full {
				objects = objects[:1]
				objects[0].Hashed = true
			}
			if name == "two contents of one name" { // Its digest is the one that the machine tries.
				objects = append(objects, built{Object: Object{APIVersion: "v1", Kind: "ConfigMap", Namespace: "other", Name: "cfg-kmtkmtkmtk"}, Hashed: true, Fields: map[string]any{}})
			}
			hideDigests(objects, true)
			from := &liveBody{body: live}
			l := &looking{from: from, names: newCutter(objects)}
			ref := l.locate(t.Context(), objects[0])
			ref.state = ""
			textOf := func() string {
				var out made
				if l.one(t.Context(), objects, objects[0].Object, &out); out.Object == nil {
					t.Fatalf("no text: %+v", out)
				}
				return out.Object.Text
			}
			if got := l.look(t.Context(), objects[0], ref); got.State != matches {
				t.Fatalf("no match before any change: %+v", got)
			}
			before, count, missed := textOf(), 0, map[string]bool{}
			changetest.EveryChange(stated, live, "", func(place, what string, value any) {
				count++
				from.body = value.(map[string]any)
				got := l.look(t.Context(), objects[0], ref)
				if got.State != matches {
					// A value that is hidden says there only that it is another one.
					if got.State != differs || !got.Renamed && len(got.Fields) == 0 || textOf() == before && !strings.Contains(fmt.Sprint(got.Fields), "hidden:true") {
						missed[fmt.Sprintf("%s: %s is %s, the text is the same: %v", place, what, got.State, textOf() == before)] = true
					}
					return
				}
				why := changetest.Deliberate(changetest.ReasonsBefore, c.Kind, place, what)
				if why != "" {
					mu.Lock()
					used[why] = true
					mu.Unlock()
				} else if changetest.Deliberate(changetest.Reasons, c.Kind, place, what) == "" {
					missed[place+": "+what] = true
				}
			})
			// Each name of an object of the files in the place of each other one.
			var names []string
			for _, b := range objects {
				names = append(names, cmp.Or(b.Full, b.Name))
			}
			exchanged(live, "", names, func(place string, value any) {
				count++
				from.body = value.(map[string]any)
				if got := l.look(t.Context(), objects[0], ref); got.State != differs || !got.Renamed && len(got.Fields) == 0 {
					missed[place+": the name of another object"] = true
				}
			})
			mu.Lock()
			tried += count
			mu.Unlock()
			if all := slices.Sorted(maps.Keys(missed)); len(all) != 0 {
				t.Errorf("%d not said:\n  %s", len(all), strings.Join(all[:min(len(all), 12)], "\n  "))
			}
		})
	}
}

func TestNamesWithADigestAreComparedWhole(t *testing.T) {
	pod := func(config, secret string) string {
		return "apiVersion: v1\nkind: Pod\nmetadata: {name: web, namespace: shop}\nspec: {containers: [{name: web, image: nginx, envFrom: [{configMapRef: {name: " + config + "}}, {secretRef: {name: " + secret + "}}]}]}\n"
	}
	files := func(more, config string) map[string]string {
		return map[string]string{"kustomization.yaml": "namespace: shop\nresources: [web.yaml, login.yaml]\n" + more, "web.yaml": strings.Replace(pod(config, "login-bcdfgh2456"), ", namespace: shop", "", 1),
			"login.yaml": "apiVersion: v1\nkind: Secret\nmetadata: {name: login-bcdfgh2456}\n"}
	}
	made := files("configMapGenerator:\n- {name: cfg, literals: [a=b]}\n", "cfg")
	from := &fakeCluster{objects: map[string]string{}}
	live(t, made, from, map[string]any{})
	var full string
	for _, key := range from.asked {
		if name, ok := strings.CutPrefix(key, "ConfigMap/shop/"); ok {
			full = name
		}
	}
	const config, secret = "spec.containers[web].envFrom[0].configMapRef.name", "spec.containers[web].envFrom[1].secretRef.name"
	for name, c := range map[string]struct {
		files                map[string]string
		config, secret, want string
	}{
		"the same":                      {made, full, "login-bcdfgh2456", ""},
		"without a digest":              {made, "cfg", "login-bcdfgh2456", "differs " + config + ":cfg-<digest>>cfg"},
		"an earlier one":                {made, "cfg-2456789bcd", "login-bcdfgh2456", "differs renamed"},
		"another name":                  {made, "other", "login-bcdfgh2456", "differs " + config + ":cfg-<digest>>other"},
		"a generator that is gone":      {files("", "cfg"), "cfg-2456789bcd", "login-bcdfgh2456", "differs " + config + ":cfg>cfg-<other digest>"},
		"another digest of a person":    {made, full, "login-2456789bcd", "differs renamed"},
		"the name of the Secret itself": {made, full, "login", "differs " + secret + ":login-<digest>>login"},
	} {
		from := &fakeCluster{objects: map[string]string{"Pod/shop/web": pod(c.config, c.secret)}}
		out, text := live(t, c.files, from, map[string]any{})
		got := ""
		for _, one := range out.Live.Objects {
			if one.Kind != "Pod" {
				continue
			}
			if got = string(one.State); one.Renamed {
				got += " renamed"
			}
			for _, field := range one.Fields {
				f := field.(map[string]any)
				got += fmt.Sprintf(" %s:%v>%v", f["path"], f["from"], f["to"])
			}
		}
		if got != c.want {
			t.Errorf("%s: %s", name, got)
		}
		if strings.Contains(text, "2456789bcd") || strings.Contains(text, "bcdfgh2456") || strings.Contains(text, strings.TrimPrefix(full, "cfg-")) {
			t.Errorf("%s tells a digest: %s", name, text)
		}
		_, before := live(t, c.files, &fakeCluster{objects: map[string]string{"Pod/shop/web": pod(full, "login-bcdfgh2456")}}, map[string]any{"apiVersion": "v1", "kind": "Pod", "namespace": "shop", "name": "web"})
		_, after := live(t, c.files, from, map[string]any{"apiVersion": "v1", "kind": "Pod", "namespace": "shop", "name": "web"})
		if (c.want == "") != (before == after) && name != "a generator that is gone" {
			t.Errorf("%s: the YAML says something else", name)
		}
	}
}

// Two objects of the files can have one name before its digest: in two namespaces, or a ConfigMap and a Secret.
func TestTheContentOfAnotherObjectIsAnotherName(t *testing.T) {
	web := "apiVersion: v1\nkind: Pod\nmetadata: {name: web}\nspec: {containers: [{name: web, image: 'reg/cfg-2456789bcd:1', envFrom: [{configMapRef: {name: cfg}}, {secretRef: {name: cfg}}]}]}\n"
	files := map[string]string{"kustomization.yaml": "namespace: shop\nresources: [web.yaml]\nconfigMapGenerator:\n- {name: cfg, literals: [a=b]}\nsecretGenerator:\n- {name: cfg, literals: [c=d]}\n", "web.yaml": strings.Replace(web, "2456789bcd", "x", 1)}
	from := &fakeCluster{objects: map[string]string{}}
	live(t, files, from, map[string]any{})
	full := map[string]string{}
	for _, key := range from.asked {
		if kind, name, ok := strings.Cut(key, "/shop/"); ok {
			full[kind] = name
		}
	}
	pod := func(config, secret string) string {
		return strings.NewReplacer("configMapRef: {name: cfg}", "configMapRef: {name: "+config+"}", "secretRef: {name: cfg}", "secretRef: {name: "+secret+"}", "name: web}\nspec", "name: web, namespace: shop}\nspec").Replace(web)
	}
	from.objects["Pod/shop/web"] = pod(full["Secret"], full["Secret"])
	out, text := live(t, files, from, map[string]any{})
	if got := fmt.Sprint(out.Live.Objects); !strings.Contains(got, "to:cfg-<digest 2>") || !strings.Contains(got, "from:cfg-<digest 1>") {
		t.Error(got)
	}
	for _, name := range []string{"2456789bcd", strings.TrimPrefix(full["Secret"], "cfg-"), strings.TrimPrefix(full["ConfigMap"], "cfg-")} {
		if strings.Contains(text, name) {
			t.Errorf("tells a digest: %s", text)
		}
	}
}

// exchanged calls visit for each text that is one of these names, with every other one in its place.
func exchanged(value any, place string, names []string, visit func(string, any)) {
	switch v := value.(type) {
	case map[string]any:
		for name := range v {
			if place+name == "metadata" {
				continue // It says which object it is.
			}
			exchanged(v[name], place+name+".", names, func(at string, inner any) {
				out := maps.Clone(v)
				out[name] = inner
				visit(at, out)
			})
		}
	case []any:
		for i := range v {
			exchanged(v[i], place, names, func(at string, inner any) {
				out := slices.Clone(v)
				out[i] = inner
				visit(at, out)
			})
		}
	case string:
		for _, name := range names {
			if name != v && slices.Contains(names, v) {
				visit(place, name)
			}
		}
	}
}

func TestADigestInsideATextIsShortenedAsAnotherOne(t *testing.T) {
	c := newCutter([]built{{Full: "cfg-kmtkmtkmtk", Fields: map[string]any{"a": "reg/cfg-bcdfgh2456:1"}}})
	for text, want := range map[string]string{
		"reg/cfg-2456789bcd:1": "reg/cfg-<other digest>:1", "cfg-2456789bcd.shop.svc/x:1": "cfg-<other digest>.shop.svc/x:1", "reg/cfg-2456789bcd.v1:1": "reg/cfg-<other digest>.v1:1",
		"reg/my-cfg-2456789bcd:1": "reg/my-cfg-<other digest>:1", "reg/cfg-2456789bcd-x:1": "reg/cfg-<other digest>-x:1", "cfg-2456789bcd,cfg-2456789bcd": "cfg-<other digest>,cfg-<other digest>",
		"reg/cfg-kmtkmtkmtk:1": "reg/cfg-<digest>:1", "cfg-2456789bcd": "cfg-<digest>",
		// A longer word is no digest, that of another name is about none of these objects, and the last one is what the files say.
		"reg/cfg-2456789bcdx:1": "reg/cfg-2456789bcdx:1", "reg/web-2456789bcd:1": "reg/web-2456789bcd:1", "reg/cfg-bcdfgh2456:1": "reg/cfg-bcdfgh2456:1",
	} {
		if got, _ := c.cut(map[string]any{"a": text}, false); got["a"] != want {
			t.Errorf("%s: %s", text, got["a"])
		}
	}
}
