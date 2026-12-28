package operate

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/util/strategicpatch"
	"k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/rest"

	jsonpatch "gopkg.in/evanphx/json-patch.v4"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/writeoutcome"
)

// api is an API server that stores what it is sent. It does so little of what the real one does that a test of what
// Kubernetes decides belongs on a real cluster; here a test decides at which request something goes wrong.
type api struct {
	host.Connection
	t      *testing.T
	access host.Access

	mu       sync.Mutex
	version  int
	objects  map[string]map[string]any
	watchers map[chan event]string
	writes   []string // what changed something
	asked    []string // every request that would, with the dry runs
	// on is asked before a request is served. It answers true when it served it itself.
	on func(w http.ResponseWriter, r *http.Request, call call) bool
	// lose has the answer of a request that was served get lost.
	lose func(call) bool
	// deny refuses a permission.
	deny func(verb, resource, name string) bool

	// reviewed is told what is asked about a permission. It answers true when it answered itself.
	reviewed func(w http.ResponseWriter, body string) bool

	// login is who the API server takes the person for.
	login string
	// tape is every request that came, as the API server judges it.
	tape []taped
	// careless takes no notice of the version that a patch names.
	careless bool
	// blind has it fail for what begins with this path.
	blind string
	// mirror has it serve every object of the core group by a second group as well, as Kubernetes does with events.
	mirror bool
	// loggedOut has the program that makes a login fail for a request, which is not sent then.
	loggedOut func(*http.Request) bool
	// homes has it refuse an object whose namespace does not exist.
	homes bool

	// sees is the shared watches, for a test about Pods.
	sees cluster.Connection
	// charts is the source of charts.
	charts func(host.ChartRef) (host.Package, error)
	// kept are the sources that were kept, and unkept has that fail.
	kept   []string
	unkept error
	// origins are the sources of revisions, by their number and the uid of their record.
	origins map[string]host.Home

	closed context.Context
	close  context.CancelFunc
}

type event struct {
	Type   string         `json:"type"`
	Object map[string]any `json:"object"`
}

// call is a request in words: "patch deployments web".
type call struct {
	verb, resource, name string
	dry                  bool
}

func (c call) String() string { return strings.TrimSpace(c.verb + " " + c.resource + " " + c.name) }

var served = map[string][]string{ // group version: kind resource
	"v1":             {"ConfigMap configmaps", "Secret secrets", "Pod pods", "Service services", "PersistentVolumeClaim persistentvolumeclaims", "PersistentVolume persistentvolumes", "Namespace namespaces", "ServiceAccount serviceaccounts", "Node nodes"},
	"apps/v1":        {"Deployment deployments", "DaemonSet daemonsets", "ReplicaSet replicasets", "StatefulSet statefulsets"},
	"batch/v1":       {"Job jobs", "CronJob cronjobs"},
	"db.test/v1":     {"Database databases", "Database databases/status", "Plain plains"},
	"autoscaling/v2": {"HorizontalPodAutoscaler horizontalpodautoscalers"},

	"admissionregistration.k8s.io/v1": {"ValidatingWebhookConfiguration validatingwebhookconfigurations"},

	"storage.k8s.io/v1":    {"StorageClass storageclasses"},
	"networking.k8s.io/v1": {"IngressClass ingressclasses", "Ingress ingresses", "NetworkPolicy networkpolicies"},

	"apiextensions.k8s.io/v1":      {"CustomResourceDefinition customresourcedefinitions"},
	"rbac.authorization.k8s.io/v1": {"ClusterRole clusterroles", "ClusterRoleBinding clusterrolebindings", "Role roles", "RoleBinding rolebindings"},
}

const definitionsAt = "/apis/apiextensions.k8s.io/v1/customresourcedefinitions/"

// kinds are those that every cluster of these tests serves, and those of the definitions that were made.
func (a *api) kinds() map[string][]string {
	a.mu.Lock()
	defer a.mu.Unlock()
	out := maps.Clone(served)
	if a.mirror {
		out[mirrored] = served["v1"]
	}
	for path, object := range a.objects {
		if strings.HasPrefix(path, definitionsAt) {
			of, kind := kindOf(object)
			for _, version := range kind.served {
				gv := of.Group + "/" + version
				out[gv] = append(slices.Clone(out[gv]), of.Kind+" "+kind.plural)
			}
		}
	}
	return out
}

func inNoNamespace(kind string) bool {
	return kind == "Namespace" || kind == "PersistentVolume" || kind == definition || strings.HasPrefix(kind, "Cluster") || kind == "Node" || kind == "StorageClass" || kind == "IngressClass" || strings.HasSuffix(kind, "WebhookConfiguration")
}

// seen counts what is sent for the run of an action, as the client of a connection does.
type seen struct {
	base http.RoundTripper
	from *api
}

func (s seen) RoundTrip(req *http.Request) (*http.Response, error) {
	if out := s.from.loggedOut; out != nil && out(req) {
		return nil, errors.New("getting credentials: exec: executable PRIVATE failed with exit code 1")
	}
	harmless, err := writeoutcome.Harmless(req)
	if err == nil && !harmless {
		_, err = writeoutcome.Sending(req.Context())
	}
	if err != nil {
		return nil, err
	}
	return s.base.RoundTrip(req)
}

func newAPI(t *testing.T) *api {
	a := &api{t: t, objects: make(map[string]map[string]any), watchers: make(map[chan event]string)}
	a.closed, a.close = context.WithCancel(context.Background())
	config := kubetest.Local(t, a)
	config.ContentConfig = rest.ContentConfig{ContentType: "application/json", AcceptContentTypes: "application/json"}
	t.Cleanup(a.close) // Before the server, which waits for its connections.
	client, err := rest.HTTPClientFor(config)
	if err != nil {
		t.Fatal(err)
	}
	client.Transport = seen{client.Transport, a}
	a.access = host.Access{Config: config, Client: client}
	a.objects["/api/v1/namespaces/shop"] = map[string]any{"apiVersion": "v1", "kind": "Namespace", "metadata": map[string]any{"name": "shop", "uid": "home", "resourceVersion": "1"}}
	return a
}

// The shared watches of the connection. Most tests have none, so the run finds no Pods.
func (a *api) Resolve(ctx context.Context, apiVersion, kind string) (cluster.Served, error) {
	if a.sees == nil {
		return cluster.Served{}, cluster.ErrNotServed
	}
	return a.sees.Resolve(ctx, apiVersion, kind)
}

func (a *api) Changed() <-chan struct{} {
	if a.sees == nil {
		return nil
	}
	return a.sees.Changed()
}

func (a *api) List(ctx context.Context, query cluster.Query, visit func(*unstructured.Unstructured) error) error {
	return a.sees.List(ctx, query, visit)
}

func (a *api) Follow(ctx context.Context, query cluster.Query, emit func(cluster.Event) error) error {
	if a.sees == nil {
		return cluster.ErrNotServed
	}
	return a.sees.Follow(ctx, query, emit)
}

func (a *api) Holds(query cluster.Query) bool { return a.sees != nil && a.sees.Holds(query) }

func (a *api) Join(ctx context.Context, query cluster.Query, emit func(cluster.Event) error) error {
	return a.sees.Join(ctx, query, emit)
}

func (a *api) Get(ctx context.Context, ref cluster.Ref) (*unstructured.Unstructured, error) {
	return a.sees.Get(ctx, ref)
}

// Look lets the first source through, as the plugin lets through what holds no login.
func (*api) Look(icon string, sources []string) (string, []string) {
	return icon, sources[:min(1, len(sources))]
}

func (a *api) Chart(ctx context.Context, ref host.ChartRef) (host.Package, error) {
	if a.charts == nil {
		return host.Package{}, errors.New("no charts")
	}
	return a.charts(ref)
}

func (a *api) KeepSource(name, address, chart, version string) (string, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.kept = append(a.kept, name+" "+address+" "+chart+" "+version)
	return "repo:" + name, a.unkept
}

func (a *api) Home(ref host.ChartRef, kept string) host.Home {
	if kept == "" && ref.Repository == "" { // No source has it.
		return host.Home{}
	}
	return host.Home{ID: cmp.Or(kept, "repo:"+ref.Repository), Mark: "m"}
}

func (a *api) TookFrom(revision int, uid string, home host.Home) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.origins == nil {
		a.origins = make(map[string]host.Home)
	}
	a.origins[strconv.Itoa(revision)+" "+uid] = home
}

func (a *api) Origin(revision int, uid string) host.Home {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.origins[strconv.Itoa(revision)+" "+uid]
}

func (a *api) Operate(ctx context.Context, work func(context.Context, host.Access)) error {
	leased, cancel := context.WithCancel(context.WithoutCancel(ctx))
	defer cancel()
	defer context.AfterFunc(a.closed, cancel)()
	work(leased, a.access)
	return nil
}

func answer(w http.ResponseWriter, code int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(body)
}

func problem(code int, reason, message string, causes ...any) map[string]any {
	return map[string]any{"kind": "Status", "apiVersion": "v1", "status": "Failure", "code": code, "reason": reason, "message": message, "details": map[string]any{"causes": causes}}
}

func (a *api) discover(w http.ResponseWriter, path string) bool {
	served := a.kinds()
	switch path {
	case "version":
		answer(w, 200, map[string]any{"major": "1", "minor": "34", "gitVersion": "v1.34.0"})
	case "api":
		answer(w, 200, map[string]any{"kind": "APIVersions", "versions": []string{"v1"}})
	case "apis":
		var groups []any
		for gv := range served {
			if group, version, ok := strings.Cut(gv, "/"); ok {
				it := map[string]any{"groupVersion": gv, "version": version}
				groups = append(groups, map[string]any{"name": group, "versions": []any{it}, "preferredVersion": it})
			}
		}
		answer(w, 200, map[string]any{"kind": "APIGroupList", "apiVersion": "v1", "groups": groups})
	case "openapi/v2":
		w.WriteHeader(200) // A schema that says nothing. The client asks for it to look at a List.
	case "openapi/v3":
		paths := map[string]any{}
		for gv := range served {
			at := "apis/" + gv
			if gv == "v1" {
				at = "api/v1"
			}
			paths[at] = map[string]any{"serverRelativeURL": "/openapi/v3/" + at}
		}
		answer(w, 200, map[string]any{"paths": paths})
	default:
		if at, ok := strings.CutPrefix(path, "openapi/v3/"); ok {
			gv := strings.TrimPrefix(strings.TrimPrefix(at, "apis/"), "api/")
			group, version, _ := strings.Cut(gv, "/")
			if version == "" {
				group, version = "", group
			}
			paths := map[string]any{}
			for _, kind := range served[gv] {
				name, resource, _ := strings.Cut(kind, " ")
				paths["/"+at+"/"+resource+"/{name}"] = map[string]any{"patch": map[string]any{
					"x-kubernetes-group-version-kind": map[string]any{"group": group, "version": version, "kind": name},
					"parameters":                      []any{map[string]any{"name": "fieldValidation", "in": "query"}},
				}}
			}
			answer(w, 200, map[string]any{"openapi": "3.0.0", "paths": paths})
			return true
		}
		gv, ok := served[strings.TrimPrefix(strings.TrimPrefix(path, "apis/"), "api/")]
		if !ok && strings.HasPrefix(path, "apis/") && strings.Count(path, "/") == 2 {
			answer(w, 404, problem(404, "NotFound", "the server could not find the requested resource"))
			return true
		}
		if !ok {
			return false
		}
		var kinds []any
		for _, kind := range gv {
			name, resource, _ := strings.Cut(kind, " ")
			kinds = append(kinds, map[string]any{"name": resource, "kind": name, "namespaced": !inNoNamespace(name), "verbs": []string{"get", "list", "watch", "create", "patch", "update", "delete"}})
		}
		answer(w, 200, map[string]any{"kind": "APIResourceList", "groupVersion": strings.TrimPrefix(strings.TrimPrefix(path, "apis/"), "api/"), "resources": kinds})
	}
	return true
}

type taped struct {
	what   string
	writes bool
	accept string
	body   []byte
}

// changes says that a real API server would keep what a request does. It shares no code with what sends them.
func changes(r *http.Request, body []byte) bool {
	question := strings.HasSuffix(r.URL.Path, "/selfsubjectaccessreviews") || strings.HasSuffix(r.URL.Path, "/selfsubjectreviews")
	switch {
	case r.Method == http.MethodGet, r.Method == http.MethodPost && question:
		return false
	case r.Method == http.MethodDelete && len(body) != 0:
		var options struct{ DryRun []string }
		return json.Unmarshal(body, &options) != nil || !slices.Equal(options.DryRun, []string{"All"})
	}
	return !slices.Equal(r.URL.Query()["dryRun"], []string{"All"})
}

const mirrored = "mirror.test/v1"

// mirroring names the second group in every object of an answer.
type mirroring struct{ http.ResponseWriter }

func (m mirroring) Write(p []byte) (int, error) {
	_, err := m.ResponseWriter.Write(bytes.ReplaceAll(p, []byte(`"apiVersion":"v1"`), []byte(`"apiVersion":"`+mirrored+`"`)))
	return len(p), err
}

func (m mirroring) Flush() { m.ResponseWriter.(http.Flusher).Flush() }

func (a *api) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// Go sends a read again by itself when its connection was used before, and the loss of its answer is not seen. Which
	// connection a request gets depends on the load, so each has one of its own.
	w.Header().Set("Connection", "close")
	path := strings.Trim(r.URL.Path, "/")
	if at, ok := strings.CutPrefix(path, "apis/"+mirrored+"/"); ok && a.mirror {
		body, _ := io.ReadAll(r.Body)
		body = bytes.ReplaceAll(body, []byte(mirrored), []byte("v1"))
		to := r.Clone(r.Context())
		to.URL.Path, to.Body, to.ContentLength = "/api/v1/"+at, io.NopCloser(bytes.NewReader(body)), int64(len(body))
		if r.Method == http.MethodGet && !strings.Contains(strings.TrimPrefix(at, "namespaces/"+strings.Split(at+"//", "/")[1]+"/"), "/") {
			a.ServeHTTP(mirroring{w}, to) // A list or a watch.
			return
		}
		recorder := httptest.NewRecorder()
		a.ServeHTTP(recorder, to)
		answered := recorder.Body.Bytes()
		if recorder.Code < 300 {
			var object map[string]any
			if json.Unmarshal(answered, &object) == nil && object["kind"] != "Status" {
				object["apiVersion"] = mirrored
				answered, _ = json.Marshal(object)
			}
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(recorder.Code)
		_, _ = w.Write(answered)
		return
	}
	sent, _ := io.ReadAll(r.Body)
	r.Body = io.NopCloser(bytes.NewReader(sent))
	a.mu.Lock()
	a.tape = append(a.tape, taped{r.Method + " " + r.URL.RequestURI(), changes(r, sent), r.Header.Get("Accept"), sent})
	a.mu.Unlock()
	if a.blind != "" && strings.HasPrefix(path, a.blind) {
		answer(w, 500, problem(500, "InternalError", "PRIVATE"))
		return
	}
	if a.discover(w, path) {
		return
	}
	if strings.HasSuffix(path, "selfsubjectreviews") {
		a.mu.Lock()
		login := a.login
		a.mu.Unlock()
		answer(w, 201, map[string]any{"kind": "SelfSubjectReview", "apiVersion": "authentication.k8s.io/v1", "status": map[string]any{"userInfo": map[string]any{"username": login}}})
		return
	}
	if strings.HasSuffix(path, "selfsubjectaccessreviews") {
		if a.reviewed != nil && a.reviewed(w, string(sent)) {
			return
		}
		var review struct {
			Spec struct {
				ResourceAttributes struct{ Verb, Resource, Name string }
			}
		}
		_ = json.NewDecoder(r.Body).Decode(&review)
		at := review.Spec.ResourceAttributes
		answer(w, 201, map[string]any{"kind": "SelfSubjectAccessReview", "apiVersion": "authorization.k8s.io/v1", "status": map[string]any{"allowed": a.deny == nil || !a.deny(at.Verb, at.Resource, at.Name)}})
		return
	}
	parts := strings.Split(path, "/")
	rest := parts[2:]
	if parts[0] == "apis" {
		rest = parts[3:]
	}
	if len(rest) > 2 && rest[0] == "namespaces" {
		rest = rest[2:]
	}
	it := call{resource: rest[0], dry: slices.Contains(r.URL.Query()["dryRun"], "All")}
	if len(rest) > 1 {
		it.name = rest[1]
	}
	body, _ := io.ReadAll(r.Body)
	if r.Method == http.MethodDelete && len(body) != 0 { // The options of a deletion are in its body, and those of its address do not count then.
		var options struct{ DryRun []string }
		_ = json.Unmarshal(body, &options)
		it.dry = slices.Contains(options.DryRun, "All")
	}
	it.verb = map[string]string{"GET": "get", "POST": "create", "PUT": "update", "PATCH": "patch", "DELETE": "delete"}[r.Method]
	if it.verb == "get" && it.name == "" {
		if it.verb = "list"; r.URL.Query().Get("watch") != "" {
			it.verb = "watch"
		}
	}
	if it.verb == "create" {
		var made struct{ Metadata struct{ Name string } }
		_ = json.Unmarshal(body, &made)
		it.name = made.Metadata.Name
	}
	if a.on != nil && a.on(w, r, it) {
		return
	}
	if a.deny != nil && a.deny(it.verb, it.resource, it.name) {
		answer(w, 403, problem(403, "Forbidden", fmt.Sprintf(`%s %q is forbidden: User "x" cannot %s resource %q: PRIVATE`, it.resource, it.name, it.verb, it.resource)))
		return
	}
	recorder := httptest.NewRecorder()
	if it.verb == "watch" {
		a.watch(w, r, "/"+path)
		return
	}
	a.serve(recorder, r, it, "/"+path, body)
	if a.lose != nil && a.lose(it) {
		panic(http.ErrAbortHandler)
	}
	maps.Copy(w.Header(), recorder.Header())
	w.WriteHeader(recorder.Code)
	_, _ = w.Write(recorder.Body.Bytes())
}

func clone(object map[string]any) map[string]any {
	body, _ := json.Marshal(object)
	var out map[string]any
	_ = json.Unmarshal(body, &out)
	return out
}

func metadataOf(object map[string]any) map[string]any {
	m, _ := object["metadata"].(map[string]any)
	if m == nil {
		m = map[string]any{}
		object["metadata"] = m
	}
	return m
}

func (a *api) serve(w http.ResponseWriter, r *http.Request, it call, path string, body []byte) {
	a.mu.Lock()
	defer a.mu.Unlock()
	collection := path
	if it.verb == "create" {
		path += "/" + it.name
	} else if it.name != "" {
		collection = path[:strings.LastIndex(path, "/")]
	}
	held := a.objects[path]
	switch it.verb {
	case "get":
		if held == nil {
			answer(w, 404, problem(404, "NotFound", "not found"))
			return
		}
		if strings.Contains(r.Header.Get("Accept"), "PartialObjectMetadata") {
			held = map[string]any{"kind": "PartialObjectMetadata", "apiVersion": "meta.k8s.io/v1", "metadata": held["metadata"]}
		}
		answer(w, 200, held)
	case "list":
		a.list(w, r, path)
	case "delete":
		if held == nil {
			answer(w, 404, problem(404, "NotFound", "not found"))
			return
		}
		var options struct {
			Preconditions map[string]any `json:"preconditions"`
		}
		_ = json.Unmarshal(body, &options)
		if !holds(held, options.Preconditions) {
			answer(w, 409, problem(409, "Conflict", "Precondition failed"))
			return
		}
		if !it.dry {
			a.writes = append(a.writes, it.String())
			delete(a.objects, path)
			a.tell("DELETED", collection, held)
		}
		answer(w, 200, map[string]any{"kind": "Status", "status": "Success"})
	default:
		if _, rest, ok := strings.Cut(collection, "/namespaces/"); ok && a.homes {
			if home, _, _ := strings.Cut(rest, "/"); a.objects["/api/v1/namespaces/"+home] == nil {
				gone := problem(404, "NotFound", "namespaces not found")
				gone["details"] = map[string]any{"kind": "namespaces", "name": home}
				answer(w, 404, gone)
				return
			}
		}
		next, code, refused := a.next(r, it, held, body)
		if refused != nil {
			answer(w, code, refused)
			return
		}
		a.asked = append(a.asked, it.String())
		metadata := metadataOf(next)
		if held == nil {
			metadata["uid"], metadata["creationTimestamp"] = a.uid(), "2026-01-01T00:00:00Z"
			if _, rest, ok := strings.Cut(collection, "/namespaces/"); ok {
				metadata["namespace"], _, _ = strings.Cut(rest, "/")
			}
		}
		defaults(next)
		before := clone(held)
		if held != nil && reflect.DeepEqual(clone(next), before) || it.dry {
			answer(w, 200, next)
			return
		}
		a.store(collection, path, next, held != nil)
		a.writes = append(a.writes, it.String())
		answer(w, code, next)
	}
}

// defaults is what a cluster adds to an object.
func defaults(object map[string]any) {
	if object["kind"] == definition {
		object["status"] = map[string]any{"conditions": []any{map[string]any{"type": "Established", "status": "True"}}}
	}
	if object["kind"] == "Secret" && object["type"] == nil {
		object["type"] = "Opaque"
	}
	if object["kind"] == "Deployment" {
		if spec, _ := object["spec"].(map[string]any); spec != nil && spec["progressDeadlineSeconds"] == nil {
			spec["progressDeadlineSeconds"] = 600
		}
		if limits := limitsOf(object); limits["cpu"] == "1000m" {
			limits["cpu"] = "1"
		}
	}
}

func limitsOf(deployment map[string]any) map[string]any {
	spec, _ := deployment["spec"].(map[string]any)
	template, _ := spec["template"].(map[string]any)
	pod, _ := template["spec"].(map[string]any)
	containers, _ := pod["containers"].([]any)
	if len(containers) == 0 {
		return nil
	}
	resources, _ := containers[0].(map[string]any)["resources"].(map[string]any)
	limits, _ := resources["limits"].(map[string]any)
	return limits
}

func (a *api) store(collection, path string, next map[string]any, known bool) {
	a.version++
	metadataOf(next)["resourceVersion"] = strconv.Itoa(a.version)
	a.objects[path] = next
	kind := "ADDED"
	if known {
		kind = "MODIFIED"
	}
	a.tell(kind, collection, next)
}

func (a *api) next(r *http.Request, it call, held map[string]any, body []byte) (next map[string]any, code int, refused map[string]any) {
	kind := r.Header.Get("Content-Type")
	switch {
	case it.verb == "create" && held != nil:
		return nil, 409, problem(409, "AlreadyExists", "already exists")
	case it.verb == "create":
		_ = json.Unmarshal(body, &next)
		return next, 201, nil
	case held == nil && !strings.Contains(kind, "apply-patch"):
		return nil, 404, problem(404, "NotFound", "not found")
	case it.verb == "update":
		_ = json.Unmarshal(body, &next)
		if version, _ := metadataOf(next)["resourceVersion"].(string); version != "" && version != metadataOf(held)["resourceVersion"] {
			return nil, 409, problem(409, "Conflict", "the object has been modified")
		}
		metadataOf(next)["uid"] = metadataOf(held)["uid"]
		return next, 200, nil
	}
	var asks struct {
		Metadata map[string]any `json:"metadata"`
	}
	_ = json.Unmarshal(body, &asks)
	if !a.careless && !holds(held, asks.Metadata) {
		return nil, 409, problem(409, "Conflict", "the object has been modified")
	}
	before, _ := json.Marshal(held)
	if held == nil {
		before = []byte("{}")
	}
	var after []byte
	var err error
	switch {
	case strings.Contains(kind, "strategic"):
		gvk := schema.FromAPIVersionAndKind(held["apiVersion"].(string), held["kind"].(string))
		typed, _ := scheme.Scheme.New(gvk)
		after, err = strategicpatch.StrategicMergePatch(before, body, typed)
	case strings.Contains(kind, "apply-patch"), strings.Contains(kind, "merge-patch"):
		after, err = jsonpatch.MergePatch(before, body)
	default:
		after = before // Only the owners of fields.
	}
	if err != nil {
		a.t.Error(err)
	}
	_ = json.Unmarshal(after, &next)
	if held != nil {
		metadataOf(next)["resourceVersion"] = metadataOf(held)["resourceVersion"]
	}
	was, _ := held["spec"].(map[string]any)
	will, _ := next["spec"].(map[string]any)
	if held != nil && held["kind"] == "Deployment" && !reflect.DeepEqual(was["selector"], will["selector"]) {
		return nil, 422, problem(422, "Invalid", "PRIVATE: field is immutable", map[string]any{"reason": "FieldValueInvalid", "message": "Invalid value: PRIVATE: field is immutable", "field": "spec.selector"})
	}
	if held == nil {
		return next, 201, nil // An apply tells a creation from a change.
	}
	return next, 200, nil
}

// holds says whether an object is the one and the version that a request asks for, if it does.
func holds(object, asked map[string]any) bool {
	if object == nil {
		return true // It is made, whatever version is asked for.
	}
	for _, name := range []string{"uid", "resourceVersion"} {
		if want, _ := asked[name].(string); want != "" && want != metadataOf(object)[name] {
			return false
		}
	}
	return true
}

func (a *api) list(w http.ResponseWriter, r *http.Request, path string) {
	items := []any{}
	for _, at := range slices.Sorted(maps.Keys(a.objects)) {
		if rest, ok := strings.CutPrefix(at, path+"/"); ok && !strings.Contains(rest, "/") && chosen(r, a.objects[at]) {
			items = append(items, a.objects[at])
		}
	}
	kind := "List"
	for _, kinds := range served {
		for _, it := range kinds {
			if name, resource, _ := strings.Cut(it, " "); strings.HasSuffix(path, "/"+resource) {
				kind = name + "List"
			}
		}
	}
	version := "v1"
	if parts := strings.Split(strings.Trim(path, "/"), "/"); parts[0] == "apis" {
		version = parts[1] + "/" + parts[2]
	}
	out := map[string]any{"kind": kind, "apiVersion": version, "metadata": map[string]any{"resourceVersion": strconv.Itoa(a.version)}, "items": items}
	if strings.Contains(r.Header.Get("Accept"), "PartialObjectMetadataList") {
		out["kind"], out["apiVersion"] = "PartialObjectMetadataList", "meta.k8s.io/v1"
	}
	answer(w, 200, out)
}

func chosen(r *http.Request, object map[string]any) bool {
	byLabel, _ := labels.Parse(r.URL.Query().Get("labelSelector"))
	byField, _ := fields.ParseSelector(r.URL.Query().Get("fieldSelector"))
	metadata := metadataOf(object)
	set := labels.Set{}
	given, _ := metadata["labels"].(map[string]any)
	for name, value := range given {
		set[name], _ = value.(string)
	}
	name, _ := metadata["name"].(string)
	kind, _ := object["type"].(string)
	return byLabel.Matches(set) && byField.Matches(fields.Set{"metadata.name": name, "type": kind})
}

func (a *api) tell(kind, collection string, object map[string]any) {
	for c, at := range a.watchers {
		if at == collection {
			c <- event{kind, clone(object)}
		}
	}
}

func (a *api) watch(w http.ResponseWriter, r *http.Request, path string) {
	if r.URL.Query().Get("sendInitialEvents") != "" {
		answer(w, 422, problem(422, "Invalid", "no streamed lists"))
		return
	}
	since, _ := strconv.Atoi(r.URL.Query().Get("resourceVersion"))
	events := make(chan event, 1000)
	a.mu.Lock()
	for _, at := range slices.Sorted(maps.Keys(a.objects)) {
		version, _ := strconv.Atoi(metadataOf(a.objects[at])["resourceVersion"].(string))
		if rest, ok := strings.CutPrefix(at, path+"/"); ok && !strings.Contains(rest, "/") && version > since {
			events <- event{"MODIFIED", clone(a.objects[at])}
		}
	}
	a.watchers[events] = path
	a.mu.Unlock()
	defer func() {
		a.mu.Lock()
		delete(a.watchers, events)
		a.mu.Unlock()
	}()
	w.Header().Set("Content-Type", "application/json")
	w.(http.Flusher).Flush()
	for {
		select {
		case <-r.Context().Done():
			return
		case e := <-events:
			if chosen(r, e.Object) {
				_ = json.NewEncoder(w).Encode(e)
				w.(http.Flusher).Flush()
			}
		}
	}
}

// put stores an object as if it had always been there.
func (a *api) put(path string, change func(map[string]any)) {
	a.mu.Lock()
	defer a.mu.Unlock()
	next := clone(a.objects[path])
	known := next != nil
	if next == nil {
		next = map[string]any{}
	}
	change(next)
	if metadataOf(next)["uid"] == nil {
		metadataOf(next)["uid"] = a.uid()
	}
	a.store(path[:strings.LastIndex(path, "/")], path, next, known)
}

func (a *api) get(path string) map[string]any {
	a.mu.Lock()
	defer a.mu.Unlock()
	return clone(a.objects[path])
}

func (a *api) wrote() []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return slices.Clone(a.writes)
}

var uids atomic.Int64

// uid is one that no other server of this process gives: runs know the records of each other by them.
func (a *api) uid() string { return "uid-" + strconv.FormatInt(uids.Add(1), 10) }
