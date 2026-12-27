// Package kubetest is a small API server for tests. It answers storage Secrets the way Kubernetes
// does, with selectors, pages, metadata-only bodies and watches, and it counts every request.
package kubetest

import (
	"encoding/json"
	"maps"
	"net/http"
	"net/http/httptest"
	"path"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	v1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/rest"
)

type Server struct {
	// URL is where New serves it, and Config how to reach what InMemory serves.
	URL    string
	Config *rest.Config
	// Deny refuses a request by the words that Requests counts it under. Set it before the first request.
	Deny func(request string) bool

	t        testing.TB
	mu       sync.Mutex
	version  int
	oldest   int
	secrets  map[string]*v1.Secret
	objects  map[string]map[string]any
	kinds    map[string][]metav1.APIResource
	watchers map[*watcher]struct{}
	counts   map[string]int
	bytes    int
	log      []event
}

type event struct {
	kind    string
	version int
	secret  *v1.Secret
	// Of any other object: where it is served, and its body.
	path string
	body map[string]any
}

type watcher struct {
	resource string // What is watched: the last part of the path, such as "secrets".
	events   chan event
	gone     chan struct{}
}

// InMemory needs no port of the machine, so every test that does not give the address to something else uses it.
func InMemory(t testing.TB) *Server {
	s := Unserved(t)
	s.Config = Local(t, s)
	t.Cleanup(s.CloseWatches) // Before the server, which waits for its connections.
	return s
}

// New serves on a real port, for a test that writes the address into a kubeconfig.
func New(t testing.TB) *Server {
	s := Unserved(t)
	server := httptest.NewServer(s)
	t.Cleanup(func() { s.CloseWatches(); server.Close() })
	s.URL = server.URL
	return s
}

// Unserved is a server without an address, for Local or for another handler.
func Unserved(t testing.TB) *Server {
	return &Server{
		t: t, version: 1, secrets: make(map[string]*v1.Secret), objects: make(map[string]map[string]any),
		kinds: make(map[string][]metav1.APIResource), watchers: make(map[*watcher]struct{}), counts: make(map[string]int),
	}
}

// Serve adds a kind to the discovery document of its API version.
func (s *Server) Serve(apiVersion, kind, resource string, namespaced bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.kinds[apiVersion] = append(s.kinds[apiVersion], metav1.APIResource{Name: resource, Kind: kind, Namespaced: namespaced, Verbs: metav1.Verbs{"get", "list", "watch"}})
}

// Withdraw removes an API version and all of its kinds.
func (s *Server) Withdraw(apiVersion string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.kinds, apiVersion)
}

// Object serves a body at a path of the API, and tells the watches of its kind. A nil body takes it away.
func (s *Server) Object(path string, body map[string]any) {
	s.mu.Lock()
	defer s.mu.Unlock()
	before := s.objects[path]
	if before == nil && body == nil {
		return
	}
	s.version++
	e := event{kind: "ADDED", version: s.version, path: path}
	if before != nil {
		e.kind = "MODIFIED"
	}
	if body == nil {
		delete(s.objects, path)
		e.kind, body = "DELETED", before
	}
	e.body = maps.Clone(body)
	metadata, _ := body["metadata"].(map[string]any)
	metadata = maps.Clone(metadata)
	if metadata == nil {
		metadata = make(map[string]any)
	}
	metadata["resourceVersion"] = strconv.Itoa(s.version)
	if _, namespace, ok := strings.Cut(path, "/namespaces/"); ok && metadata["namespace"] == nil && strings.Contains(namespace, "/") {
		metadata["namespace"], _, _ = strings.Cut(namespace, "/")
	}
	e.body["metadata"] = metadata
	if e.kind != "DELETED" {
		s.objects[path] = e.body
	}
	s.tell(e)
}

// within says that a path names an object of a collection, which can be of one namespace or of all.
func within(collection, path string) bool {
	if rest, ok := strings.CutPrefix(path, collection+"/"); ok {
		return !strings.Contains(rest, "/")
	}
	root, resource, _ := cutLast(collection, "/")
	rest, ok := strings.CutPrefix(path, root+"/namespaces/")
	parts := strings.Split(rest, "/")
	return ok && len(parts) == 3 && parts[1] == resource
}

func cutLast(text, separator string) (before, after string, ok bool) {
	i := strings.LastIndex(text, separator)
	if i < 0 {
		return text, "", false
	}
	return text[:i], text[i+len(separator):], true
}

// collection answers a list or a watch of any kind but Secrets.
func (s *Server) collection(w http.ResponseWriter, r *http.Request, watching bool) {
	path := strings.TrimSuffix(r.URL.Path, "/")
	byLabel, _ := labels.Parse(r.URL.Query().Get("labelSelector"))
	byField, _ := fields.ParseSelector(r.URL.Query().Get("fieldSelector"))
	metadataOnly := strings.Contains(r.Header.Get("Accept"), "as=PartialObjectMetadata")
	// answer is what this request gets of an object, and whether it selects it.
	answer := func(id string, body map[string]any) (any, bool) {
		if !within(path, id) {
			return nil, false
		}
		object := unstructured.Unstructured{Object: body}
		if !byLabel.Matches(labels.Set(object.GetLabels())) || !byField.Matches(fields.Set{"metadata.name": object.GetName(), "metadata.namespace": object.GetNamespace()}) {
			return nil, false
		}
		if metadataOnly {
			return map[string]any{"kind": "PartialObjectMetadata", "apiVersion": "meta.k8s.io/v1", "metadata": body["metadata"]}, true
		}
		return body, true
	}
	if watching {
		s.follow(w, r, func(e event) (any, bool) {
			if e.secret != nil {
				return nil, false
			}
			return answer(e.path, e.body)
		})
		return
	}
	s.mu.Lock()
	items := []any{}
	for _, id := range slices.Sorted(maps.Keys(s.objects)) {
		if item, ok := answer(id, s.objects[id]); ok {
			items = append(items, item)
		}
	}
	version := strconv.Itoa(s.version)
	s.mu.Unlock()
	from, _ := strconv.Atoi(r.URL.Query().Get("continue"))
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	metadata := map[string]any{"resourceVersion": version}
	if items = items[from:]; limit > 0 && len(items) > limit {
		items, metadata["continue"] = items[:limit], strconv.Itoa(from+limit)
	}
	apiVersion := strings.Join(strings.Split(strings.Trim(path, "/"), "/")[1:2], "/")
	if parts := strings.Split(strings.Trim(path, "/"), "/"); parts[0] == "apis" {
		apiVersion = parts[1] + "/" + parts[2]
	}
	kind := "List"
	if len(items) != 0 { // A typed client takes no other kind.
		if name, ok := items[0].(map[string]any)["kind"].(string); ok {
			kind = name + "List"
		}
	}
	if metadataOnly {
		kind, apiVersion = "PartialObjectMetadataList", "meta.k8s.io/v1"
	}
	s.send(w, map[string]any{"kind": kind, "apiVersion": apiVersion, "metadata": metadata, "items": items})
}

func (s *Server) Put(secrets ...v1.Secret) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range secrets {
		stored := secrets[i].DeepCopy()
		id := stored.Namespace + "/" + stored.Name
		s.version++
		stored.ResourceVersion = strconv.Itoa(s.version)
		kind := "ADDED"
		if before := s.secrets[id]; before != nil {
			kind, stored.UID = "MODIFIED", before.UID
		} else {
			stored.UID = types.UID("uid-" + stored.ResourceVersion)
		}
		s.secrets[id] = stored
		s.tell(event{kind: kind, version: s.version, secret: stored})
	}
}

func (s *Server) Delete(namespace, name string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	id := namespace + "/" + name
	if s.secrets[id] == nil {
		return
	}
	gone := s.secrets[id].DeepCopy()
	delete(s.secrets, id)
	s.version++
	gone.ResourceVersion = strconv.Itoa(s.version)
	s.tell(event{kind: "DELETED", version: s.version, secret: gone})
}

func (s *Server) tell(e event) {
	s.log = append(s.log, e)
	for w := range s.watchers {
		w.events <- e
	}
}

// CloseWatches ends every open watch, as the API server does from time to time.
func (s *Server) CloseWatches() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for w := range s.watchers {
		close(w.gone)
		delete(s.watchers, w)
	}
}

// Compact forgets old changes, so a watch from before must list again.
func (s *Server) Compact() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.version++
	s.oldest = s.version
}

// WatchesOf is how many watches of one resource are open. Watches counts every one, also those a connection keeps for itself and opens when it gets to it.
func (s *Server) WatchesOf(resource string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	open := 0
	for w := range s.watchers {
		if w.resource == resource {
			open++
		}
	}
	return open
}

func (s *Server) Watches() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.watchers)
}

// Requests answers the counts since the last call, such as "list secrets metadata", and the bytes sent.
func (s *Server) Requests() (map[string]int, int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	counts, sent := s.counts, s.bytes
	s.counts, s.bytes = make(map[string]int), 0
	return counts, sent
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if strings.Contains(r.URL.Path, "/selfsubject") { // What a login asks about itself.
		fail(w, http.StatusForbidden, "Forbidden")
		return
	}
	if r.Method != http.MethodGet {
		s.t.Errorf("a read-only plugin sent %s %s", r.Method, r.URL.Path)
	}
	w.Header().Set("Content-Type", "application/json")
	metadata := strings.Contains(r.Header.Get("Accept"), "as=PartialObjectMetadata")
	path := strings.Trim(r.URL.Path, "/")
	parts := strings.Split(path, "/")
	if s.index(w, path) {
		return
	}
	s.mu.Lock()
	served, discovery := s.kinds[strings.TrimPrefix(strings.TrimPrefix(path, "apis/"), "api/")]
	s.mu.Unlock()
	if discovery || len(parts) == 3 && parts[0] == "apis" || path == "api/v1" {
		s.count("discover")
		if !discovery {
			fail(w, http.StatusNotFound, "NotFound")
			return
		}
		s.send(w, metav1.APIResourceList{TypeMeta: metav1.TypeMeta{Kind: "APIResourceList", APIVersion: "v1"}, GroupVersion: strings.TrimPrefix(strings.TrimPrefix(path, "apis/"), "api/"), APIResources: served})
		return
	}
	rest, namespace := parts[2:], ""
	if parts[0] == "apis" {
		rest = parts[3:]
	}
	if len(rest) > 2 && rest[0] == "namespaces" {
		namespace, rest = rest[1], rest[2:]
	}
	verb, name, watching := "list", "", r.URL.Query().Get("watch") != ""
	if len(rest) > 1 {
		verb, name = "get", "/"+rest[1]
	}
	if watching {
		verb = "watch"
	}
	words := verb + " " + rest[0] + name
	if namespace != "" {
		words += " in " + namespace
	}
	if metadata {
		words += " metadata"
	}
	s.count(words)
	if s.Deny != nil && s.Deny(words) {
		fail(w, http.StatusForbidden, "Forbidden")
		return
	}
	switch {
	case verb == "get":
		s.object(w, "/"+path, metadata)
	case rest[0] != "secrets":
		s.collection(w, r, watching)
	case watching:
		s.watch(w, r, namespace, metadata)
	default:
		s.list(w, r, namespace, metadata)
	}
}

// index answers what a client of a whole cluster asks before any object.
func (s *Server) index(w http.ResponseWriter, path string) bool {
	switch path {
	case "version":
		s.send(w, map[string]any{"major": "1", "minor": "34", "gitVersion": "v1.34.0"})
	case "api":
		s.send(w, metav1.APIVersions{TypeMeta: metav1.TypeMeta{Kind: "APIVersions"}, Versions: []string{"v1"}})
	case "apis":
		list := metav1.APIGroupList{TypeMeta: metav1.TypeMeta{Kind: "APIGroupList", APIVersion: "v1"}}
		s.mu.Lock()
		for _, apiVersion := range slices.Sorted(maps.Keys(s.kinds)) {
			if group, version, ok := strings.Cut(apiVersion, "/"); ok {
				served := metav1.GroupVersionForDiscovery{GroupVersion: apiVersion, Version: version}
				list.Groups = append(list.Groups, metav1.APIGroup{Name: group, Versions: []metav1.GroupVersionForDiscovery{served}, PreferredVersion: served})
			}
		}
		s.mu.Unlock()
		s.send(w, list)
	default:
		return false
	}
	s.count("discover")
	return true
}

func (s *Server) count(words string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.counts[words]++
}

func (s *Server) send(w http.ResponseWriter, body any) {
	data, err := json.Marshal(body)
	if err != nil {
		s.t.Error(err)
	}
	s.mu.Lock()
	s.bytes += len(data)
	s.mu.Unlock()
	_, _ = w.Write(append(data, '\n'))
}

// The message must never reach a person: tests look for the word private.
func fail(w http.ResponseWriter, code int, reason string) {
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(metav1.Status{
		TypeMeta: metav1.TypeMeta{Kind: "Status", APIVersion: "v1"}, Status: "Failure", Code: int32(code), Reason: metav1.StatusReason(reason), Message: "private server response",
	})
}

func (s *Server) object(w http.ResponseWriter, path string, metadata bool) {
	s.mu.Lock()
	body := s.objects[path]
	id := strings.Replace(strings.TrimPrefix(path, "/api/v1/namespaces/"), "/secrets/", "/", 1)
	if secret := s.secrets[id]; secret != nil && !metadata {
		s.mu.Unlock()
		s.send(w, secret)
		return
	}
	s.mu.Unlock()
	if body == nil {
		fail(w, http.StatusNotFound, "NotFound")
		return
	}
	if metadata {
		body = map[string]any{"kind": "PartialObjectMetadata", "apiVersion": "meta.k8s.io/v1", "metadata": body["metadata"]}
	}
	s.send(w, body)
}

func selected(r *http.Request, namespace string) func(*v1.Secret) bool {
	byLabel, _ := labels.Parse(r.URL.Query().Get("labelSelector"))
	byField, _ := fields.ParseSelector(r.URL.Query().Get("fieldSelector"))
	return func(s *v1.Secret) bool {
		return (namespace == "" || namespace == s.Namespace) && byLabel.Matches(labels.Set(s.Labels)) &&
			byField.Matches(fields.Set{"metadata.name": s.Name, "metadata.namespace": s.Namespace, "type": string(s.Type)})
	}
}

func partial(s *v1.Secret) metav1.PartialObjectMetadata {
	return metav1.PartialObjectMetadata{TypeMeta: metav1.TypeMeta{Kind: "PartialObjectMetadata", APIVersion: "meta.k8s.io/v1"}, ObjectMeta: s.ObjectMeta}
}

func (s *Server) list(w http.ResponseWriter, r *http.Request, namespace string, metadata bool) {
	match := selected(r, namespace)
	s.mu.Lock()
	var found []*v1.Secret
	// A read of one name is one lookup, as it is in Kubernetes.
	if name, ok := one(r); ok && namespace != "" {
		if secret := s.secrets[namespace+"/"+name]; secret != nil && match(secret) {
			found = append(found, secret)
		}
		s.mu.Unlock()
		s.send(w, v1.SecretList{TypeMeta: metav1.TypeMeta{Kind: "SecretList", APIVersion: "v1"}, Items: values(found)})
		return
	}
	for _, id := range slices.Sorted(maps.Keys(s.secrets)) { // Names in order: v10 before v2.
		if match(s.secrets[id]) {
			found = append(found, s.secrets[id])
		}
	}
	list := metav1.ListMeta{ResourceVersion: strconv.Itoa(s.version)}
	s.mu.Unlock()
	from, _ := strconv.Atoi(r.URL.Query().Get("continue"))
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	found = found[from:]
	if limit > 0 && len(found) > limit {
		found = found[:limit]
		list.Continue = strconv.Itoa(from + limit)
	}
	if metadata {
		out := metav1.PartialObjectMetadataList{TypeMeta: metav1.TypeMeta{Kind: "PartialObjectMetadataList", APIVersion: "meta.k8s.io/v1"}, ListMeta: list}
		for _, item := range found {
			out.Items = append(out.Items, partial(item))
		}
		s.send(w, out)
		return
	}
	s.send(w, v1.SecretList{TypeMeta: metav1.TypeMeta{Kind: "SecretList", APIVersion: "v1"}, ListMeta: list, Items: values(found)})
}

func one(r *http.Request) (string, bool) {
	selector, err := fields.ParseSelector(r.URL.Query().Get("fieldSelector"))
	if err != nil {
		return "", false
	}
	return selector.RequiresExactMatch("metadata.name")
}

func values(found []*v1.Secret) []v1.Secret {
	out := make([]v1.Secret, len(found))
	for i, item := range found {
		out[i] = *item
	}
	return out
}

func (s *Server) watch(w http.ResponseWriter, r *http.Request, namespace string, metadata bool) {
	match := selected(r, namespace)
	s.follow(w, r, func(e event) (any, bool) {
		if e.secret == nil || !match(e.secret) {
			return nil, false
		}
		if !metadata {
			whole := *e.secret
			whole.TypeMeta = metav1.TypeMeta{Kind: "Secret", APIVersion: "v1"}
			return whole, true
		}
		return partial(e.secret), true
	})
}

// follow sends every event since the version that the request names, as its projection answers it.
func (s *Server) follow(w http.ResponseWriter, r *http.Request, project func(event) (any, bool)) {
	// A server without streamed lists says so, and its client lists.
	if r.URL.Query().Get("sendInitialEvents") != "" {
		fail(w, http.StatusUnprocessableEntity, "Invalid")
		return
	}
	since, _ := strconv.Atoi(r.URL.Query().Get("resourceVersion"))
	self := &watcher{resource: path.Base(r.URL.Path), events: make(chan event, 4096), gone: make(chan struct{})}
	s.mu.Lock()
	if since < s.oldest {
		s.mu.Unlock()
		fail(w, http.StatusGone, "Expired")
		return
	}
	for _, e := range s.log {
		if e.version > since {
			self.events <- e
		}
	}
	s.watchers[self] = struct{}{}
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.watchers, self)
		s.mu.Unlock()
	}()
	w.(http.Flusher).Flush()
	var over <-chan time.Time
	if seconds, _ := strconv.Atoi(r.URL.Query().Get("timeoutSeconds")); seconds > 0 {
		timer := time.NewTimer(time.Duration(seconds) * time.Second)
		defer timer.Stop()
		over = timer.C
	}
	for {
		select {
		case <-r.Context().Done():
			return
		case <-over:
			return
		case <-self.gone:
			return
		case e := <-self.events:
			if object, ok := project(e); ok {
				s.send(w, map[string]any{"type": e.kind, "object": object})
				w.(http.Flusher).Flush()
			}
		}
	}
}
