package kustomize

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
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
	always     error
	// slow are the objects that never answer.
	slow map[string]bool
	// schemas are the fields that a kind has, as paths with [] for the items of a list. Without one the schema cannot be read.
	schemas map[string][]string
	mu      sync.Mutex
	asked   []string
}

func (f *fakeCluster) Resolve(_ context.Context, apiVersion, kind string) (cluster.Served, error) {
	if kind == "Gadget" {
		return cluster.Served{}, cluster.ErrNotServed
	}
	group, _, ok := strings.Cut(apiVersion, "/")
	if !ok {
		group = ""
	}
	return cluster.Served{Kind: cluster.Kind{Group: group, Resource: kind}, Namespaced: kind != "ClusterRole" && kind != "Zone"}, nil
}

func (f *fakeCluster) Body(ctx context.Context, _ string, ref cluster.Ref) (*unstructured.Unstructured, error) {
	key := ref.Resource + "/" + ref.Namespace + "/" + ref.Name
	f.mu.Lock()
	f.asked = append(f.asked, key)
	f.mu.Unlock()
	if err := cmpErr(ctx.Err(), f.errs[key], f.always); err != nil {
		return nil, err
	}
	if f.slow[key] {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	text, known := f.objects[key]
	if !known {
		return nil, apierrors.NewNotFound(schema.GroupResource{Group: ref.Group, Resource: ref.Resource}, ref.Name)
	}
	out := &unstructured.Unstructured{}
	return out, kubeyaml.Unmarshal([]byte(text), &out.Object)
}

func cmpErr(errs ...error) error {
	for _, err := range errs {
		if err != nil {
			return err
		}
	}
	return nil
}

func (f *fakeCluster) Schema(_ context.Context, _, kind string) (KindSchema, error) {
	known, ok := f.schemas[kind]
	if !ok {
		return nil, errors.New("no schema")
	}
	return namedFields(known), nil
}

// namedFields are those that a kind has.
type namedFields []string

func (n namedFields) Lacks(path []string) bool { return !slices.Contains(n, strings.Join(path, ".")) }
func (namedFields) Fills([]string, any) bool   { return false }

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
			if field["change"] != "changed" {
				line += "=" + field["change"].(string)
			}
			if by, ok := field["by"].(string); ok {
				line += "@" + by
			}
			if field["hidden"] == true {
				line += "=hidden"
			}
			if field["unsure"] == true {
				line += "=unsure"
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
spec: {replicas: 3, progressDeadlineSeconds: 600, template: {spec: {dnsPolicy: ClusterFirst, containers: [{name: web, image: "nginx:1", imagePullPolicy: IfNotPresent, resources: {limits: {cpu: "1"}}}]}}}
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
Secret/same differs data.more=onlyLive=hidden=unsure
Service/gone absent
Service/login noLogin
Service/mute unread
Service/shut denied`
	if got := statesOf(out.Live); got != want || out.Live.Matches != 1 {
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

func TestWhatOnlyTheClusterHasIsSaid(t *testing.T) {
	const managed = "managedFields: [{manager: kubectl-edit, time: '2026-01-02T03:04:05Z', fieldsV1: {'f:spec': {'f:containers': {'k:{\"name\":\"miner\"}': {}}}}}]"
	files := map[string]string{"kustomization.yaml": "resources: [all.yaml]\nnamespace: shop\n", "all.yaml": `
apiVersion: v1
kind: Pod
metadata: {name: web, labels: {app: web}}
spec: {containers: [{name: web, image: "nginx:1", env: [{name: A, value: a}], ports: [{containerPort: 80}]}]}
---
apiVersion: v1
kind: Service
metadata: {name: web}
spec: {selector: {app: web}, ports: [{port: 80}]}
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: all}
spec: {podSelector: {}}
---
apiVersion: x.test/v1
kind: Thing
metadata: {name: it}
spec: {size: 1}
---
apiVersion: v1
kind: ConfigMap
metadata: {name: plain}
data: {a: b}
`}
	from := &fakeCluster{objects: map[string]string{
		"Pod/shop/web": `
apiVersion: v1
kind: Pod
metadata: {name: web, namespace: shop, labels: {app: web, team: x}, ` + managed + `}
spec:
  hostNetwork: true
  dnsPolicy: ClusterFirst
  restartPolicy: Always
  schedulerName: default-scheduler
  serviceAccountName: default
  serviceAccount: default
  nodeName: node-1
  securityContext: {}
  terminationGracePeriodSeconds: 30
  enableServiceLinks: true
  priority: 0
  preemptionPolicy: PreemptLowerPriority
  tolerations: [{key: node.kubernetes.io/not-ready, operator: Exists, effect: NoExecute, tolerationSeconds: 300}, {key: node.kubernetes.io/unreachable, operator: Exists, effect: NoExecute, tolerationSeconds: 300}]
  volumes: [{name: kube-api-access-x7k2p, projected: {defaultMode: 420, sources: [{serviceAccountToken: {path: token, expirationSeconds: 3607}}]}}, {name: extra, emptyDir: {}}]
  containers:
  - {name: web, image: "nginx:1", imagePullPolicy: IfNotPresent, terminationMessagePath: /dev/termination-log, terminationMessagePolicy: File, resources: {}, env: [{name: A, value: a}, {name: B, value: SECRETTEXT}], ports: [{containerPort: 80, protocol: TCP}, {containerPort: 81, protocol: TCP}], volumeMounts: [{name: kube-api-access-x7k2p, mountPath: /var/run/secrets/kubernetes.io/serviceaccount, readOnly: true}]}
  - {name: miner, image: "evil:1"}
`,
		"Service/shop/web":       "apiVersion: v1\nkind: Service\nmetadata: {name: web, namespace: shop}\nspec: {selector: {app: web, track: canary}, ports: [{port: 80, protocol: TCP, targetPort: 80}], type: ClusterIP, clusterIP: 10.0.0.1, clusterIPs: [10.0.0.1], ipFamilies: [IPv4], ipFamilyPolicy: SingleStack, sessionAffinity: None, internalTrafficPolicy: Cluster}\n",
		"NetworkPolicy/shop/all": "apiVersion: networking.k8s.io/v1\nkind: NetworkPolicy\nmetadata: {name: all, namespace: shop}\nspec: {podSelector: {matchLabels: {a: b}}, policyTypes: [Ingress]}\n",
		"Thing/shop/it":          "apiVersion: x.test/v1\nkind: Thing\nmetadata: {name: it, namespace: shop}\nspec: {size: 1, color: red, apiKey: SECRETTEXT}\n",
		"ConfigMap/shop/plain":   "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: plain, namespace: shop}\ndata: {a: b}\n",
	}}
	out, text := live(t, files, from, map[string]any{})
	want := `NetworkPolicy/all differs spec.podSelector.matchLabels.a=onlyLive=hidden=unsure
Pod/web differs metadata.labels.team=onlyLive=unsure spec.containers[web].env[B]=onlyLive=hidden=unsure spec.containers[web].ports[81/TCP]=onlyLive=hidden=unsure spec.containers[miner]=onlyLive@kubectl-edit=hidden=unsure spec.hostNetwork=onlyLive=unsure spec.volumes[extra]=onlyLive=hidden=unsure
Service/web differs spec.selector.track=onlyLive=unsure
Thing/it differs spec.apiKey=onlyLive=hidden=unsure spec.color=onlyLive=hidden=unsure`
	if got := statesOf(out.Live); got != want || out.Live.Matches != 1 {
		t.Errorf("%d match\n%s", out.Live.Matches, got)
	}
	if strings.Contains(text, "SECRETTEXT") {
		t.Error(text)
	}
}

func TestOnlyTheAPIServerSaysThatAnObjectIsNotThere(t *testing.T) {
	files := map[string]string{"kustomization.yaml": "namespace: shop\nresources: [a.yaml]\nsecretGenerator:\n- {name: login, literals: [a=b]}\n", "a.yaml": "apiVersion: v1\nkind: Service\nmetadata: {name: web}\n"}
	// What a proxy answers that does not know the cluster.
	proxy := &apierrors.StatusError{ErrStatus: metav1.Status{Code: 404, Reason: metav1.StatusReasonNotFound, Message: "no such cluster"}}
	out, _ := live(t, files, &fakeCluster{always: proxy}, map[string]any{})
	if got := statesOf(out.Live); got != "Secret/login unread\nService/web unread" {
		t.Error(got)
	}
}

func TestNoDigestOfAFormerNameIsTold(t *testing.T) {
	pod := func(secret, mine string) string {
		return "apiVersion: v1\nkind: Pod\nmetadata: {name: web, namespace: shop}\nspec: {containers: [{name: web, image: nginx, envFrom: [{secretRef: {name: " + secret + "}}, {configMapRef: {name: " + mine + "}}]}]}\n"
	}
	// The second one is a name that a person wrote, in the files as in the cluster.
	files := map[string]string{"kustomization.yaml": "namespace: shop\nresources: [web.yaml]\n", "web.yaml": strings.Replace(pod("new", "mine-2456789bcd"), ", namespace: shop", "", 1)}
	from := &fakeCluster{objects: map[string]string{"Pod/shop/web": pod("old-bcdfgh2456", "mine-2456789bcd")}}
	out, text := live(t, files, from, map[string]any{})
	if got := statesOf(out.Live); got != "Pod/web differs spec.containers[web].envFrom[0].secretRef.name=hidden" || strings.Contains(text, "bcdfgh2456") {
		t.Errorf("%s\n%s", got, text)
	}
	if _, text = live(t, files, from, map[string]any{"apiVersion": "v1", "kind": "Pod", "namespace": "shop", "name": "web"}); strings.Contains(text, "bcdfgh2456") {
		t.Error(text)
	}
}

func TestAKindOfTheWholeClusterHasNoNamespace(t *testing.T) {
	files := map[string]string{"kustomization.yaml": "namespace: shop\nresources: [zone.yaml]\n", "zone.yaml": "apiVersion: x.test/v1\nkind: Zone\nmetadata: {name: eu}\nspec: {a: 1}\n"}
	from := &fakeCluster{objects: map[string]string{"Zone//eu": "apiVersion: x.test/v1\nkind: Zone\nmetadata: {name: eu}\nspec: {a: 1}\n"}}
	if out, text := live(t, files, from, map[string]any{}); out.Live.Matches != 1 {
		t.Error(text)
	}
}

func TestWhatWasTakenOutOfTheFilesIsRemovedByApply(t *testing.T) {
	files := map[string]string{"kustomization.yaml": "namespace: shop\nresources: [all.yaml]\n", "all.yaml": "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: a}\ndata: {keep: x}\n---\napiVersion: v1\nkind: ConfigMap\nmetadata: {name: b}\ndata: {keep: x}\n---\napiVersion: v1\nkind: Secret\nmetadata: {name: c}\ndata: {keep: eA==}\n---\napiVersion: v1\nkind: ConfigMap\nmetadata: {name: d}\ndata: {keep: x}\n"}
	from := &fakeCluster{objects: map[string]string{
		// One key was applied, and somebody added the other one by hand.
		"ConfigMap/shop/a": `{apiVersion: v1, kind: ConfigMap, metadata: {name: a, namespace: shop, annotations: {kubectl.kubernetes.io/last-applied-configuration: '{"apiVersion":"v1","kind":"ConfigMap","metadata":{"name":"a","namespace":"shop"},"data":{"keep":"x","old":"y"}}'}}, data: {keep: x, old: y, hand: z}}`,
		// Applied by the server, which keeps whose a field is.
		"ConfigMap/shop/b": `{apiVersion: v1, kind: ConfigMap, metadata: {name: b, namespace: shop, managedFields: [{manager: kubectl, operation: Apply, fieldsV1: {"f:data": {"f:keep": {}, "f:old": {}}}}, {manager: kubectl-edit, operation: Update, fieldsV1: {"f:data": {"f:hand": {}}}}]}, data: {keep: x, old: y, hand: z}}`,
		"Secret/shop/c":    `{apiVersion: v1, kind: Secret, type: Opaque, metadata: {name: c, namespace: shop, annotations: {kubectl.kubernetes.io/last-applied-configuration: '{"apiVersion":"v1","kind":"Secret","metadata":{"name":"c"},"data":{"old":"U0VDUkVU"}}'}}, data: {keep: eA==, old: U0VDUkVU}}`,
		// Nobody says how this one came there.
		"ConfigMap/shop/d": `{apiVersion: v1, kind: ConfigMap, metadata: {name: d, namespace: shop}, data: {keep: x, old: y}}`,
	}}
	out, text := live(t, files, from, map[string]any{})
	want := `ConfigMap/a differs data.hand=onlyLive=hidden data.old=goes=hidden
ConfigMap/b differs data.hand=onlyLive@kubectl-edit=hidden data.old=goes@kubectl=hidden
ConfigMap/d differs data.old=onlyLive=hidden=unsure
Secret/c differs data.old=goes=hidden`
	if got := statesOf(out.Live); got != want || out.Live.Matches != 0 {
		t.Errorf("%s", got)
	}
	if strings.Contains(text, "U0VDUkVU") || strings.Contains(text, "last-applied") {
		t.Error(text)
	}
}

func TestLateAnswersTakeNoOtherOnes(t *testing.T) {
	was := liveWithin
	liveWithin = 300 * time.Millisecond
	t.Cleanup(func() { liveWithin = was })
	files := map[string]string{"kustomization.yaml": "namespace: shop\nresources: [all.yaml]\n", "all.yaml": deployments("a", "b", "c")}
	from := &fakeCluster{objects: map[string]string{}, slow: map[string]bool{"Deployment/shop/b": true}}
	out, _ := live(t, files, from, map[string]any{})
	if got := statesOf(out.Live); got != "Deployment/a absent\nDeployment/b unread\nDeployment/c absent" {
		t.Error(got)
	}
}

func TestAFieldThatTheKindDoesNotKnowIsNoMatch(t *testing.T) {
	files := map[string]string{"kustomization.yaml": "namespace: shop\nresources: [all.yaml]\n", "all.yaml": `
apiVersion: apps/v1
kind: Deployment
metadata: {name: web}
spec: {replica: 3, paused: false, template: {spec: {containers: [{name: web, image: nginx, imagePullPolcy: Always}]}}}
---
apiVersion: v1
kind: ConfigMap
metadata: {name: a}
dta: {a: SECRETTEXT}
---
apiVersion: v1
kind: Secret
metadata: {name: s}
stringData: {a: x}
`}
	from := &fakeCluster{objects: map[string]string{
		"Deployment/shop/web": "{apiVersion: apps/v1, kind: Deployment, metadata: {name: web, namespace: shop}, spec: {replicas: 1, template: {spec: {containers: [{name: web, image: nginx, imagePullPolicy: Always}]}}}}",
		"ConfigMap/shop/a":    "{apiVersion: v1, kind: ConfigMap, metadata: {name: a, namespace: shop}}",
		"Secret/shop/s":       "{apiVersion: v1, kind: Secret, type: Opaque, metadata: {name: s, namespace: shop}, data: {a: eA==}}",
	}, schemas: map[string][]string{"Deployment": {"spec.paused", "spec.template.spec.containers"}}}
	out, text := live(t, files, from, map[string]any{})
	// The schema of the second one cannot be read, so nobody knows, and that is no match either.
	want := "ConfigMap/a unchecked\nDeployment/web differs spec.replica=unknown=hidden spec.template.spec.containers[web].imagePullPolcy=unknown=hidden"
	if got := statesOf(out.Live); got != want || out.Live.Matches != 1 || strings.Contains(text, "SECRETTEXT") {
		t.Errorf("%d\n%s\n%s", out.Live.Matches, got, text)
	}
}

func TestAnApplyTakesOnlyWhatNobodyElseOwns(t *testing.T) {
	const name = "cm"
	files := map[string]string{"kustomization.yaml": "namespace: shop\nresources: [a.yaml]\n", "a.yaml": "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: cm}\ndata: {keep: x}\n"}
	owner := func(manager, operation string) string {
		return `{manager: ` + manager + `, operation: ` + operation + `, fieldsV1: {"f:data": {"f:old": {}}}}`
	}
	const applied = `annotations: {kubectl.kubernetes.io/last-applied-configuration: '{"apiVersion":"v1","kind":"ConfigMap","metadata":{"name":"cm"},"data":{"old":"y"}}'}, `
	for label, c := range map[string]struct{ metadata, want string }{
		"kubectl alone":              {"managedFields: [" + owner("kubectl", "Apply") + "]", "differs data.old=goes@kubectl=hidden"},
		"and an operator":            {"managedFields: [" + owner("kubectl", "Apply") + ", " + owner("operator", "Apply") + "]", "differs data.old=onlyLive=hidden"},
		"and an edit":                {"managedFields: [" + owner("kubectl", "Apply") + ", " + owner("kubectl-edit", "Update") + "]", "differs data.old=onlyLive=hidden"},
		"Flux alone":                 {"managedFields: [" + owner("kustomize-controller", "Apply") + "]", "differs data.old=kept@flux=hidden"},
		"Argo CD alone":              {"managedFields: [" + owner("argocd-controller", "Apply") + "]", "differs data.old=kept@argocd=hidden"},
		"kubectl of the client, too": {applied + "managedFields: [" + owner("operator", "Update") + "]", "differs data.old=goes@operator=hidden"},
	} {
		from := &fakeCluster{objects: map[string]string{"ConfigMap/shop/cm": "{apiVersion: v1, kind: ConfigMap, metadata: {name: " + name + ", namespace: shop, " + c.metadata + "}, data: {keep: x, old: y}}"}}
		if out, _ := live(t, files, from, map[string]any{}); statesOf(out.Live) != "ConfigMap/cm "+c.want {
			t.Errorf("%s: %s", label, statesOf(out.Live))
		}
	}
}

func TestLabelsOfAReleaseAreHiddenInTheTableToo(t *testing.T) {
	files := map[string]string{"kustomization.yaml": "namespace: shop\nresources: [a.yaml]\n", "a.yaml": "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: a, labels: {team: mine}}\n"}
	// Flux installs charts as well, and its mark comes first.
	from := &fakeCluster{objects: map[string]string{"ConfigMap/shop/a": "{apiVersion: v1, kind: ConfigMap, metadata: {name: a, namespace: shop, labels: {motto: hunter, team: other, helm.toolkit.fluxcd.io/name: rel}, annotations: {meta.helm.sh/release-name: rel}}}"}}
	if out, text := live(t, files, from, map[string]any{}); strings.Contains(text, "hunter") || strings.Contains(text, "other") || len(out.Live.Objects) != 1 {
		t.Error(text)
	}
	if _, text := live(t, files, from, map[string]any{"apiVersion": "v1", "kind": "ConfigMap", "namespace": "shop", "name": "a"}); strings.Contains(text, "hunter") {
		t.Error(text)
	}
}

// What the list leaves out as a default is no change in the YAML beside it either.
func TestTheYamlOfTheClusterLeavesOutWhatTheListDoes(t *testing.T) {
	const pod = "{name: web, image: 'nginx:1', ports: [{containerPort: 80}]}"
	files := map[string]string{"kustomization.yaml": "namespace: shop\nresources: [a.yaml]\n", "a.yaml": "apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: web}\nspec: {template: {spec: {containers: [" + pod + "]}}}\n---\napiVersion: v1\nkind: Pod\nmetadata: {name: one}\nspec: {containers: [" + pod + "]}\n"}
	const live_ = "{name: web, image: 'nginx:1', imagePullPolicy: IfNotPresent, resources: {}, terminationMessagePath: /dev/termination-log, ports: [{containerPort: 80, protocol: TCP}]"
	from := &fakeCluster{objects: map[string]string{
		"Deployment/shop/web": "{apiVersion: apps/v1, kind: Deployment, metadata: {name: web, namespace: shop, annotations: {}}, spec: {replicas: 1, progressDeadlineSeconds: 600, paused: true, template: {spec: {dnsPolicy: ClusterFirst, serviceAccountName: x, serviceAccount: x, containers: [" + live_ + "}]}}}}",
		"Pod/shop/one":        "{apiVersion: v1, kind: Pod, metadata: {name: one, namespace: shop}, spec: {volumes: [{name: kube-api-access-abcde, projected: {sources: [{serviceAccountToken: {path: token}}]}}], containers: [" + live_ + ", volumeMounts: [{name: kube-api-access-abcde, mountPath: /var/run/secrets/kubernetes.io/serviceaccount, readOnly: true}]}]}}",
	}}
	text := func(kind, version, name string) string {
		out, _ := live(t, files, from, map[string]any{"apiVersion": version, "kind": kind, "namespace": "shop", "name": name})
		if out.Object == nil || out.Object.Defaults == 0 {
			t.Fatalf("%s: %+v", kind, out)
		}
		return out.Object.Text
	}
	want := `apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  namespace: shop
spec:
  paused: true
  template:
    spec:
      containers:
      - image: nginx:1
        name: web
        ports:
        - containerPort: 80
      serviceAccountName: x
`
	if got := text("Deployment", "apps/v1", "web"); got != want {
		t.Error(got)
	}
	if got := text("Pod", "v1", "one"); !strings.Contains(got, "kube-api-access") || strings.Contains(got, "protocol") {
		t.Error(got)
	}
}

// What somebody added to a list without names was in neither of the two comparisons.
func TestAnItemThatSomebodyAddedToAListIsNoMatch(t *testing.T) {
	one := map[string]string{
		"NetworkPolicy": "apiVersion: networking.k8s.io/v1\nkind: NetworkPolicy\nmetadata: {name: x}\nspec: {podSelector: {}, ingress: [{from: [{podSelector: {}}]}]%s}\n",
		"Role":          "apiVersion: rbac.authorization.k8s.io/v1\nkind: Role\nmetadata: {name: x}\nrules: [{apiGroups: [''], resources: [pods], verbs: [get]}%s]\n",
		"Thing":         "apiVersion: x.test/v1\nkind: Thing\nmetadata: {name: x}\nspec: {parts: [{size: 1}%s], names: [a%s]}\n",
		"Deployment":    "apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: x}\nspec: {template: {spec: {containers: [{name: a, image: b, command: [a%s]}], topologySpreadConstraints: [{maxSkew: 1}%s]}}}\n",
	}
	more := map[string][]string{
		"NetworkPolicy": {", egress: [{}]", ", egress: [{to: [{podSelector: {}}]}]"},
		"Role":          {", {apiGroups: ['*'], resources: ['*'], verbs: ['*']}"},
		"Thing":         {", {size: 2}", ", {}"},
		"Deployment":    {", b"},
	}
	for kind, text := range one {
		for _, added := range more[kind] {
			for place := range strings.Count(text, "%s") {
				was, is := strings.ReplaceAll(text, "%s", ""), text
				for n := range strings.Count(text, "%s") {
					put := ""
					if n == place {
						put = added
					}
					is = strings.Replace(is, "%s", put, 1)
				}
				files := map[string]string{"kustomization.yaml": "namespace: shop\nresources: [a.yaml]\n", "a.yaml": was}
				out, _ := live(t, files, &fakeCluster{objects: map[string]string{kind + "/shop/x": strings.Replace(is, "{name: x}", "{name: x, namespace: shop}", 1)}}, map[string]any{})
				if out.Live == nil || out.Live.Matches != 0 || len(out.Live.Objects) != 1 {
					t.Errorf("%s with %q at %d: %+v", kind, added, place, out.Live)
				} else if fields := len(out.Live.Objects[0].Fields); fields == 0 || fields > 4 {
					t.Errorf("%s with %q at %d: %d fields", kind, added, place, fields)
				}
			}
		}
	}
}
