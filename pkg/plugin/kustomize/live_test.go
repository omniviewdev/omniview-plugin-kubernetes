package kustomize

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"sync"
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	kubeyaml "sigs.k8s.io/yaml"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
)

// fakeCluster has objects by kind/namespace/name, or an error in the place of one.
type fakeCluster struct {
	objects    map[string]string
	errs       map[string]error
	namespaces []string
	mu         sync.Mutex
	asked      []string
}

func (f *fakeCluster) Resolve(_ context.Context, apiVersion, kind string) (cluster.Served, error) {
	if kind == "Gadget" {
		return cluster.Served{}, cluster.ErrNotServed
	}
	group, _, ok := strings.Cut(apiVersion, "/")
	if !ok {
		group = ""
	}
	return cluster.Served{Kind: cluster.Kind{Group: group, Resource: kind}, Namespaced: kind != "ClusterRole"}, nil
}

func (f *fakeCluster) Body(ctx context.Context, _ string, ref cluster.Ref) (*unstructured.Unstructured, error) {
	key := ref.Resource + "/" + ref.Namespace + "/" + ref.Name
	f.mu.Lock()
	f.asked = append(f.asked, key)
	f.mu.Unlock()
	if err := cmpErr(ctx.Err(), f.errs[key]); err != nil {
		return nil, err
	}
	text, known := f.objects[key]
	if !known {
		return nil, apierrors.NewNotFound(schema.GroupResource{Resource: ref.Resource}, ref.Name)
	}
	out := &unstructured.Unstructured{}
	return out, kubeyaml.Unmarshal([]byte(text), &out.Object)
}

func cmpErr(errs ...error) error { return errors.Join(errs...) }

func (f *fakeCluster) Namespaces(context.Context) ([]string, error) {
	if f.namespaces == nil {
		return nil, apierrors.NewForbidden(schema.GroupResource{Resource: "namespaces"}, "", nil)
	}
	return f.namespaces, nil
}

func live(t *testing.T, files map[string]string, from *fakeCluster, input map[string]any) (made, string) {
	t.Helper()
	dir := folderOf(t, files)
	action := liveAction
	if input["kind"] != nil {
		action = liveObjectAction
	}
	input["folder"], input["path"] = placesOf([]string{dir})[0].id, "."
	value, err := resource.ValueFromNative(input)
	if err != nil {
		t.Fatal(err)
	}
	native, err := actLive(t.Context(), []string{dir}, from, resource.ActionRequest{Action: action, Input: value})
	if err != nil {
		t.Fatal(err)
	}
	body, _ := json.Marshal(native)
	var out made
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatal(err)
	}
	return out, string(body)
}

func statesOf(l *Live) string {
	var out []string
	for _, o := range l.Objects {
		line := o.Kind + "/" + o.Name + " " + string(o.State)
		for _, f := range o.Fields {
			field := f.(map[string]any)
			line += " " + field["path"].(string)
			if field["hidden"] == true {
				line += "=hidden"
			}
		}
		if o.Renamed {
			line += " renamed"
		}
		if o.Owner != "" {
			line += " (" + o.Owner + ")"
		}
		out = append(out, line)
	}
	slices.Sort(out)
	return strings.Join(out, "\n")
}

const (
	liveWeb = `
apiVersion: apps/v1
kind: Deployment
metadata: {name: web, namespace: shop, uid: x, managedFields: [{manager: kubectl}], annotations: {meta.helm.sh/release-name: shop, kubectl.kubernetes.io/last-applied-configuration: SECRETTEXT}}
spec: {replicas: 3, progressDeadlineSeconds: 600, template: {spec: {dnsPolicy: ClusterFirst, containers: [{name: web, image: "nginx:1", imagePullPolicy: Always, resources: {limits: {cpu: "1"}}}]}}}
status: {replicas: 3}
`
	fileWeb = `
apiVersion: apps/v1
kind: Deployment
metadata: {name: web}
spec: {replicas: %, template: {spec: {containers: [{name: web, image: "nginx:1", resources: {limits: {cpu: 1000m}}}]}}}
`
)

func TestTheClusterIsAskedForWhatTheFilesSay(t *testing.T) {
	files := map[string]string{
		"kustomization.yaml": "namespace: shop\nresources: [web.yaml, all.yaml]\n", "web.yaml": strings.ReplaceAll(fileWeb, "%", "5"),
		"all.yaml": "apiVersion: v1\nkind: Secret\nmetadata: {name: login}\nstringData: {password: new}\n---\n" +
			"apiVersion: v1\nkind: Secret\nmetadata: {name: same}\nstringData: {password: a}\n---\n" +
			"apiVersion: v1\nkind: Service\nmetadata: {name: gone}\n---\napiVersion: v1\nkind: Service\nmetadata: {name: shut}\n---\napiVersion: v1\nkind: Service\nmetadata: {name: mute}\n---\n" +
			"apiVersion: v1\nkind: Service\nmetadata: {name: login}\n---\napiVersion: x.test/v1\nkind: Gadget\nmetadata: {name: g}\n---\napiVersion: rbac.authorization.k8s.io/v1\nkind: ClusterRole\nmetadata: {name: reader}\n",
	}
	from := &fakeCluster{objects: map[string]string{
		"Deployment/shop/web": liveWeb,
		"Secret/shop/login":   "apiVersion: v1\nkind: Secret\nmetadata: {name: login, namespace: shop}\ndata: {password: b2xk}\n",
		"Secret/shop/same":    "apiVersion: v1\nkind: Secret\nmetadata: {name: same, namespace: shop}\ntype: Opaque\ndata: {password: YQ==, more: YQ==}\n",
		"ClusterRole//reader": "apiVersion: rbac.authorization.k8s.io/v1\nkind: ClusterRole\nmetadata: {name: reader}\n",
	}, errs: map[string]error{
		"Service/shop/shut":  apierrors.NewForbidden(schema.GroupResource{Resource: "services"}, "shut", nil),
		"Service/shop/mute":  errors.New("connection refused"),
		"Service/shop/login": apierrors.NewUnauthorized("no"),
	}}
	out, text := live(t, files, from, map[string]any{})
	if out.Live == nil {
		t.Fatal(text)
	}
	want := `Deployment/web differs spec.replicas (Helm shop)
Gadget/g unserved
Secret/login differs data.password=hidden
Service/gone absent
Service/login noLogin
Service/mute unread
Service/shut denied`
	if got := statesOf(out.Live); got != want || out.Live.Matches != 2 {
		t.Errorf("%d match\n%s", out.Live.Matches, got)
	}
	for _, secret := range []string{"bmV3", "b2xk", "SECRETTEXT", "refused"} {
		if strings.Contains(text, secret) {
			t.Errorf("%s is told: %s", secret, text)
		}
	}
	// The text of a live object is as secret as that of a rendered one.
	_, text = live(t, files, from, map[string]any{"apiVersion": "apps/v1", "kind": "Deployment", "namespace": "shop", "name": "web"})
	if !strings.Contains(text, "replicas: 3") || strings.Contains(text, "SECRETTEXT") || strings.Contains(text, "managedFields") {
		t.Error(text)
	}
	if _, text = live(t, files, from, map[string]any{"apiVersion": "v1", "kind": "Secret", "namespace": "shop", "name": "login"}); strings.Contains(text, "b2xk") || !strings.Contains(text, "password") {
		t.Error(text)
	}
	if out, _ := live(t, files, from, map[string]any{"apiVersion": "v1", "kind": "Service", "namespace": "shop", "name": "shut"}); out.Object != nil || out.Problems[0].Code != refusal(denied) {
		t.Errorf("%+v", out)
	}
}

func TestNoNamespaceIsGuessed(t *testing.T) {
	files := map[string]string{"kustomization.yaml": "resources: [web.yaml]\n", "web.yaml": strings.ReplaceAll(fileWeb, "%", "3")}
	from := &fakeCluster{objects: map[string]string{"Deployment/shop/web": liveWeb}, namespaces: []string{"shop", "app"}}
	out, _ := live(t, files, from, map[string]any{})
	if out.Live.Homeless != 1 || out.Live.Matches != 0 || !slices.Equal(out.Live.Namespaces, []string{"app", "shop"}) || len(from.asked) != 0 {
		t.Errorf("%+v %v", out.Live, from.asked)
	}
	if out, _ := live(t, files, from, map[string]any{"home": "shop"}); out.Live.Matches != 1 || out.Live.Homeless != 0 {
		t.Errorf("%+v", out.Live)
	}
	// Who may not list the namespaces is still told that one is missing.
	from.namespaces = nil
	if out, _ := live(t, files, from, map[string]any{}); out.Live.Homeless != 1 || out.Live.Namespaces != nil {
		t.Errorf("%+v", out.Live)
	}
}

func TestAGeneratedNameIsLookedUpWholeAndNeverTold(t *testing.T) {
	files := map[string]string{
		"kustomization.yaml": "namespace: shop\nresources: [web.yaml]\nsecretGenerator:\n- {name: login, literals: [a=b]}\n",
		"web.yaml":           "apiVersion: v1\nkind: Pod\nmetadata: {name: web}\nspec: {containers: [{name: web, image: nginx, envFrom: [{secretRef: {name: login}}]}]}\n",
	}
	pod := func(name string) string {
		return "apiVersion: v1\nkind: Pod\nmetadata: {name: web, namespace: shop}\nspec: {containers: [{name: web, image: nginx, envFrom: [{secretRef: {name: " + name + "}}]}]}\n"
	}
	from := &fakeCluster{objects: map[string]string{"Pod/shop/web": pod("login-2456789bcd")}}
	out, text := live(t, files, from, map[string]any{})
	if got := statesOf(out.Live); got != "Pod/web differs renamed\nSecret/login newName" {
		t.Error(got)
	}
	var full string
	for _, key := range from.asked {
		if name, ok := strings.CutPrefix(key, "Secret/shop/"); ok {
			full = name
		}
	}
	if !digested.MatchString(full) || strings.Contains(text, strings.TrimPrefix(full, "login-")) || strings.Contains(text, "2456789bcd") {
		t.Fatalf("%s %s", full, text)
	}
	from.objects["Pod/shop/web"] = pod(full)
	from.objects["Secret/shop/"+full] = "apiVersion: v1\nkind: Secret\nmetadata: {name: " + full + ", namespace: shop}\ntype: Opaque\ndata: {a: Yg==}\n"
	if out, text = live(t, files, from, map[string]any{}); out.Live.Matches != 2 || strings.Contains(text, full) {
		t.Error(text)
	}
}

func TestOneThatHasNoResultAsksNoCluster(t *testing.T) {
	from := &fakeCluster{}
	out, _ := live(t, map[string]string{"kustomization.yaml": "resources: [https://git.test/base]\n"}, from, map[string]any{})
	if out.Live != nil || out.Problems[0].Code != remote || len(from.asked) != 0 {
		t.Errorf("%+v %v", out, from.asked)
	}
}
