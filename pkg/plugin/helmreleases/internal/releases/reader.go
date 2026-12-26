// Package releases reads what Helm's Kubernetes drivers store, in Secrets and in ConfigMaps. Storage objects and
// chart contents never form part of a resource returned to the host, except for
// the masked answers of Compare and Manifest.
package releases

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/validation"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
)

const (
	storageType    = "helm.sh/release.v1"
	storagePrefix  = "sh.helm.release.v1."
	maxExpanded    = 16 << 20
	maxDescription = 512
	// Reads of payloads at the same time for one connection. A record can expand to maxExpanded.
	maxReads = 8
	// Reads at the same time that hold whole manifests.
	maxActions = 2
	// Revisions that one read may keep track of, about 100 bytes each.
	maxStored = 200_000
	// Names that a label selector lists. More of them are picked out here instead.
	maxSelected = 50

	statusUnreadable = "unreadable"
	statusUnknown    = "unknown" // The word of Helm for a state it does not know.

	problemDamaged  = "The stored record could not be decoded."
	problemTooLarge = "The stored record is larger than 16 MiB, so it was not read."
	problemIdentity = "The stored record names another release or revision."
	problemLabels   = "The labels of the stored record do not match its name."
	problemFailed   = "The stored record could not be read. It is tried again."
	problemDenied   = "Reading the stored record is not permitted."
	problemLogin    = "The login was not accepted when the stored record was read."
	problemSkipped  = "The stored record was not read, because the cluster stopped answering."
)

var (
	resource = schema.GroupResource{Group: "helm", Resource: "releases"}

	// ErrTooMany says that a scope holds more revisions than one read may track.
	ErrTooMany = errors.New("too many stored Helm revisions for one read")
	// ErrUnavailable is a read that failed for a reason that is no fact about permissions.
	ErrUnavailable = errors.New("could not list the storage of Helm")
)

// Payload says what is known of the record behind a row. Name, namespace, revision and the
// status come from the labels that Helm writes; everything else is in the record.
type Payload string

const (
	PayloadRead       Payload = "read"
	PayloadPending    Payload = "pending"         // nobody read it yet, and somebody will
	PayloadSkipped    Payload = "skipped"         // this read does not ask for it
	PayloadFailed     Payload = "failed"          // no usable answer
	PayloadDenied     Payload = "denied"          // refused by permission
	PayloadLogin      Payload = "unauthenticated" // refused by login
	PayloadUnreadable Payload = "unreadable"      // read, and not a record that anybody can decode
)

// Release is an allowlist, not a copy of Helm's release or its Secret.
type Release struct {
	Name, Namespace, Status, Chart, ChartVersion, AppVersion, Updated string
	// FirstDeployed is when this installation began. Another one under the same name has another time.
	FirstDeployed string
	// Description is Helm's own sentence about this revision, without what others put into it.
	Description string
	// Note is what a person gave this revision in Omniview.
	Note string
	// InstalledIn is the namespace that the release was installed into, when it is not the one that holds its
	// records: Flux keeps those beside its own object.
	InstalledIn string
	// Problem says why the payload is not known.
	Problem  string
	Revision int
	Payload  Payload
	// By is the name that the client gave itself which stored this revision first. It is a claim of that client.
	By string
	// Storage is where Helm keeps it, as an answer says it.
	Storage string
	// From is the source of its chart, when Omniview deployed this revision.
	From host.Home
	// Also is another release of the same name and namespace, in the other storage. Helm sees only one of them at a time.
	Also Twin
}

// Twin is the newest revision of a release that another storage holds under the same name.
type Twin struct {
	Storage, Status string
	Revision        int
}

// Object leaves out what was not read. An empty text means that the record says nothing.
func (r Release) Object() map[string]any {
	out := map[string]any{
		"metadata": map[string]any{"name": r.Name, "namespace": r.Namespace},
		"revision": r.Revision, "status": r.Status, "problem": r.Problem, "storage": r.Storage, "payload": string(r.Payload),
	}
	if r.Also != (Twin{}) {
		out["also"] = map[string]any{"storage": r.Also.Storage, "status": r.Also.Status, "revision": r.Also.Revision}
	}
	if r.Payload == PayloadRead {
		out["chart"], out["chartVersion"], out["appVersion"] = r.Chart, r.ChartVersion, r.AppVersion
		out["updated"], out["firstDeployed"], out["description"] = r.Updated, r.FirstDeployed, r.Description
		if r.From.ID != "" {
			out["from"] = map[string]any{"source": r.From.ID, "mark": r.From.Mark}
		}
		if r.By != "" {
			out["by"] = r.By
		}
		if r.Note != "" {
			out["note"] = r.Note
		}
		if r.InstalledIn != "" {
			out["installedIn"] = r.InstalledIn
		}
	}
	return out
}

// Row is a release with what else is known of its newest record. Nothing of it but the Release is told as it is.
type Row struct {
	Release
	// UID is the identity of the object that holds the newest revision.
	UID string
	// Plan is nil until the record is read.
	Plan *Plan
	// Kept is what the facts of the release are derived from.
	Kept any
}

// SourceRevision names what an action was prepared against: a revision, and the object that holds it. Helm can
// use a number again after an uninstall, and never the object.
func SourceRevision(revision int, uid string) *string {
	if revision < 1 || uid == "" {
		return nil
	}
	digest := sha256.Sum256([]byte(strconv.Itoa(revision) + "\x00uid:" + uid))
	text := hex.EncodeToString(digest[:])
	return &text
}

func (r Row) SourceRevision() *string { return SourceRevision(r.Revision, r.UID) }

// Key names one release of a connection.
type Key = manifests.Key

// Scope is one read of storage: a namespace, or every one, and the named releases, or every one.
type Scope struct {
	Namespace string
	Names     []string
}

func (s Scope) has(k Key) bool {
	return (s.Namespace == "" || s.Namespace == k.Namespace) && (len(s.Names) == 0 || slices.Contains(s.Names, k.Name))
}

func (s Scope) covers(other Scope) bool {
	if s.Namespace != "" && s.Namespace != other.Namespace {
		return false
	}
	return len(s.Names) == 0 || len(other.Names) != 0 && !slices.ContainsFunc(other.Names, func(n string) bool { return !slices.Contains(s.Names, n) })
}

func (s Scope) check() error {
	if s.Namespace != "" && len(validation.IsDNS1123Label(s.Namespace)) != 0 {
		return errors.New("invalid namespace")
	}
	for _, name := range s.Names {
		if len(validation.IsDNS1123Subdomain(name)) != 0 {
			return errors.New("invalid release name")
		}
	}
	return nil
}

// mark is one state of one stored revision. A record is decoded once for each mark.
type mark struct {
	uid     types.UID
	version string
	// status is the one that Helm wrote on the object.
	status string
	// mislabeled is an object whose labels contradict its name, so its record is not trusted.
	mislabeled bool
	// note binds the text of the record to a person who wrote it here.
	note string
}

// marks is what the metadata says is stored: every revision of every release in a scope.
type marks map[Key]map[int]mark

func (m marks) set(k Key, revision int, at mark) {
	stored := m[k]
	if stored == nil {
		stored = make(map[int]mark, 1)
		m[k] = stored
	}
	stored[revision] = at
}

func (m marks) drop(k Key, revision int) {
	delete(m[k], revision)
	if len(m[k]) == 0 {
		delete(m, k)
	}
}

func (m marks) sorted() []Key {
	return slices.SortedFunc(maps.Keys(m), manifests.Key.Compare)
}

func newestOf(stored map[int]mark) int {
	newest := 0
	for revision := range stored {
		newest = max(newest, revision)
	}
	return newest
}

type decoded struct {
	revision int
	mark     mark
	row      Release
	plan     *Plan
	kept     any
	// at is when it was read, and quick how many reads of the release followed each other closely.
	at    time.Time
	quick int
}

// Reader is the index of the releases in one storage of one connection. It lists storage as metadata and decodes
// only the newest revision of a release, once for each change of it. See fill.go for when.
type Reader struct {
	from  host.Connection
	store *storage
	// whole answers the detail that a live state is about: of this storage, unless Stores looks into both.
	whole func(ctx context.Context, namespace, name string) (Detail, error)

	mu      sync.Mutex
	rows    map[Key]decoded
	failed  map[Key]failure
	fresh   map[Key]time.Time // changed while somebody waits for the payload
	due     map[Key]struct{}  // not fresh any more, and its read is not claimed yet
	filling *filler
	follows map[*follow]struct{}
	loading map[Key]chan struct{}
	details []described
	opening map[Key]chan struct{}
	// sessions are the open live states, and recent their releases, the one that was opened last at the end.
	sessions []*Session
	recent   []Key
	// overviews are the open lists that tell the health.
	overviews map[*Overview]struct{}
	hold      outage

	reads, paging, actions chan struct{}
	pause                  func(int) time.Duration
}

func New(from host.Connection, store *storage) *Reader {
	r := &Reader{
		from: from, store: store, pause: pauseBefore,
		reads: make(chan struct{}, maxReads), paging: make(chan struct{}, 1), actions: make(chan struct{}, maxActions),
		failed: make(map[Key]failure), fresh: make(map[Key]time.Time), due: make(map[Key]struct{}),
		rows: make(map[Key]decoded), follows: make(map[*follow]struct{}), loading: make(map[Key]chan struct{}), opening: make(map[Key]chan struct{}),
	}
	r.whole = r.Describe
	return r
}

// stamped says of a row where it is stored.
func (r *Reader) stamped(row Row) Row {
	row.Storage = r.store.word
	return row
}

// List answers the latest revision of each release in a scope, by namespace and name. A record that
// could not be read is a row that says so.
func (r *Reader) List(ctx context.Context, scope Scope) ([]Row, error) {
	if err := scope.check(); err != nil {
		return nil, err
	}
	stored, err := r.stored(ctx, scope)
	if err != nil {
		return nil, err
	}
	if err := r.load(ctx, scope, stored); err != nil {
		return nil, err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	keys := stored.sorted()
	rows := make([]Row, len(keys))
	for i, k := range keys {
		rows[i] = r.shown(k, stored[k])
		if rows[i].Payload == PayloadPending { // Nothing reads it after this answer.
			rows[i].Payload, rows[i].Problem = PayloadSkipped, problemSkipped
		}
	}
	return rows, nil
}

// Index answers the same rows from the labels alone. It never reads a payload.
func (r *Reader) Index(ctx context.Context, scope Scope) ([]Row, error) {
	if err := scope.check(); err != nil {
		return nil, err
	}
	stored, err := r.stored(ctx, scope)
	if err != nil {
		return nil, err
	}
	return r.labels(stored), nil
}

func (r *Reader) labels(m marks) []Row {
	keys := m.sorted()
	rows := make([]Row, len(keys))
	for i, k := range keys {
		revision := newestOf(m[k])
		rows[i] = r.stamped(labeled(k, revision, m[k][revision], PayloadSkipped, ""))
	}
	return rows
}

func labeled(k Key, revision int, at mark, payload Payload, problem string) Row {
	return Row{Release: Release{Name: k.Name, Namespace: k.Namespace, Revision: revision, Status: at.status, Payload: payload, Problem: problem}, UID: string(at.uid)}
}

func (r *Reader) Get(ctx context.Context, namespace, name string) (Row, error) {
	if namespace == "" || name == "" {
		return Row{}, errors.New("a namespace and valid release name are required")
	}
	rows, err := r.List(ctx, Scope{namespace, []string{name}})
	if err != nil {
		return Row{}, err
	}
	if len(rows) == 0 {
		return Row{}, apierrors.NewNotFound(resource, name)
	}
	return rows[0], nil
}

// stored answers from an open watch that covers the scope, else with one metadata read.
func (r *Reader) stored(ctx context.Context, scope Scope) (marks, error) {
	if held, ok := r.held(scope); ok {
		return held, nil
	}
	found, _, err := r.scan(ctx, scope)
	if err != nil {
		return nil, err
	}
	r.forget(scope, found)
	return found, nil
}

// forget drops the decoded rows of releases that are gone.
func (r *Reader) forget(scope Scope, found marks) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for k := range r.rows {
		if _, ok := found[k]; !ok && scope.has(k) {
			delete(r.rows, k)
		}
	}
	for k := range r.failed {
		if _, ok := found[k]; !ok && scope.has(k) {
			delete(r.failed, k)
		}
	}
}

// scan lists the metadata of a scope. No payload leaves the API server.
func (r *Reader) scan(ctx context.Context, scope Scope) (marks, string, error) {
	found := make(marks)
	options := r.store.options(scope)
	options.Limit = 500
	total := 0
	for {
		// This client has no limit of its own, and a cluster can take a connection and never answer.
		one, cancel := context.WithTimeout(ctx, maxOpening)
		page, err := r.from.Metadata().Resource(r.store.resource).Namespace(scope.Namespace).List(one, options)
		cancel()
		if err != nil {
			return nil, "", r.store.failure(ctx, err)
		}
		for i := range page.Items {
			if k, revision, at, ok := markOf(&page.Items[i], scope); ok {
				found.set(k, revision, at)
			}
		}
		if total += len(page.Items); total > maxStored {
			return nil, "", ErrTooMany
		}
		if page.Continue == "" {
			return found, page.ResourceVersion, nil
		}
		options.Continue = page.Continue
	}
}

// markOf answers false for an object that is not a revision Helm could have written.
func markOf(s *metav1.PartialObjectMetadata, scope Scope) (Key, int, mark, bool) {
	name, version, ok := cutLast(strings.TrimPrefix(s.Name, storagePrefix), ".v")
	revision, err := strconv.Atoi(version)
	k := Key{Namespace: s.Namespace, Name: name}
	if !ok || !strings.HasPrefix(s.Name, storagePrefix) || err != nil || revision < 1 || strconv.Itoa(revision) != version || name == "" ||
		// Helm finds the revisions of a release by this label, so without it the object is none of them.
		s.Labels["owner"] != "helm" || s.Labels["name"] != name || !scope.has(k) {
		return Key{}, 0, mark{}, false
	}
	status := manifests.Clip(s.Labels["status"], manifests.MaxText)
	if status == "" {
		status = statusUnknown
	}
	return k, revision, mark{s.UID, s.ResourceVersion, status, s.Labels["version"] != version, manifests.Clip(s.Labels[NoteLabel], manifests.MaxText)}, true
}

func cutLast(text, separator string) (before, after string, ok bool) {
	i := strings.LastIndex(text, separator)
	if i < 0 {
		return text, "", false
	}
	return text[:i], text[i+len(separator):], true
}

// shares says that another reader holds the storage objects of a scope, so that no record of it is asked for.
func (r *Reader) shares(scope Scope) bool {
	return r.from.Holds(cluster.Query{Kind: r.store.kind, Namespace: scope.Namespace})
}

// shared answers a stored revision from the objects that another reader holds. That watch can be behind
// or before the one of the index, so only the state that is asked for counts; the zero mark takes any.
func (r *Reader) shared(k Key, revision int, at mark) (entry, bool) {
	held := r.from.Held(cluster.Ref{Kind: r.store.kind, Namespace: k.Namespace, Name: storagePrefix + k.Name + ".v" + strconv.Itoa(revision)})
	if held == nil {
		return entry{}, false
	}
	s, ok := r.store.read(held)
	return s, ok && s.of(Scope{k.Namespace, []string{k.Name}}) && (at == mark{} || s.mark == at)
}

// record reads one stored revision with its payload. It is a list of one name, not a get:
// it needs no permission beyond the one for the index, and the API server checks the type.
func (r *Reader) record(ctx context.Context, k Key, revision int, at mark) (entry, bool, error) {
	if s, ok := r.shared(k, revision, at); ok {
		return s, true, nil
	}
	options := metav1.ListOptions{
		LabelSelector: "owner=helm",
		FieldSelector: r.store.named(storagePrefix + k.Name + ".v" + strconv.Itoa(revision)),
	}
	if err := r.enter(ctx); err != nil {
		return entry{}, false, err
	}
	defer r.leave()
	page, _, err := r.store.list(ctx, r.from, k.Namespace, options)
	if err != nil {
		return entry{}, false, r.store.failure(ctx, err)
	}
	for s := range page {
		if s.of(Scope{k.Namespace, []string{k.Name}}) && s.revision == revision {
			return s, true, nil
		}
	}
	return entry{}, false, nil
}

// stamp tolerates the empty string Helm writes for a time that never happened.
type stamp struct{ time.Time }

func (s *stamp) UnmarshalJSON(data []byte) error {
	if json.Unmarshal(data, &s.Time) != nil {
		s.Time = time.Time{}
	}
	return nil
}

func (s stamp) String() string {
	if s.IsZero() {
		return ""
	}
	return s.UTC().Format(time.RFC3339)
}

// summary holds the members of a stored record that a list row needs. Values,
// templates and rendered bodies are not members, so decoding never copies them.
type summary struct {
	Name, Namespace string
	Version         int
	Info            struct {
		Status, Description string
		FirstDeployed       stamp `json:"first_deployed"`
		LastDeployed        stamp `json:"last_deployed"`
	}
	Chart struct {
		Metadata struct{ Name, Version, AppVersion string }
	}
}

func (r *summary) names(s entry) bool {
	return r.Name == s.key.Name && r.Version == s.revision
}

// elsewhere answers the namespace of the release when it is another one. A record that names no namespace is one
// of the namespace that holds it.
func (r *summary) elsewhere(storage string) string {
	if r.Namespace == storage || len(validation.IsDNS1123Label(r.Namespace)) != 0 {
		return ""
	}
	return r.Namespace
}

func (r *summary) release(storage, mark string) Release {
	chart := r.Chart.Metadata
	note, described := noteIn(r.Info.Description, mark, r.Name)
	return Release{
		Name: r.Name, Namespace: storage, InstalledIn: r.elsewhere(storage), Revision: r.Version, Status: manifests.Clip(r.Info.Status, manifests.MaxText), Payload: PayloadRead,
		Chart: manifests.Clip(chart.Name, manifests.MaxText), ChartVersion: manifests.Clip(chart.Version, manifests.MaxText), AppVersion: manifests.Clip(chart.AppVersion, manifests.MaxText),
		Updated: r.Info.LastDeployed.String(), FirstDeployed: r.Info.FirstDeployed.String(), Description: described, Note: note,
	}
}

func unreadable(k Key, revision int, problem string) Release {
	return Release{Name: k.Name, Namespace: k.Namespace, Revision: revision, Status: statusUnreadable, Payload: PayloadUnreadable, Problem: problem}
}

// project answers an unreadable row, never an error, and the bytes it expanded.
func project(s entry, limit int) (Release, []byte) {
	if s.mark.mislabeled {
		return unreadable(s.key, s.revision, problemLabels), nil
	}
	body, err := expand(s.data, limit)
	if err != nil {
		problem := problemDamaged
		if errors.Is(err, errOversized) {
			problem = problemTooLarge
		}
		return unreadable(s.key, s.revision, problem), body
	}
	var record summary
	switch {
	case json.Unmarshal(body, &record) != nil:
		return unreadable(s.key, s.revision, problemDamaged), body
	case !record.names(s):
		return unreadable(s.key, s.revision, problemIdentity), body
	case record.Info.Status == "" || record.Chart.Metadata.Name == "":
		return unreadable(s.key, s.revision, problemDamaged), body
	}
	out := record.release(s.key.Namespace, s.mark.note)
	out.By = s.by
	return out, body
}

// decode reads what a list needs of a record: its row, what its manifest runs, and what its facts need.
func (r *Reader) decode(s entry) decoded {
	row, body := project(s, maxExpanded)
	out := decoded{revision: s.revision, mark: s.mark, row: row}
	if row.Payload == PayloadRead {
		out.plan, out.kept = r.read(body, manifests.NewDocuments())
	}
	return out
}

var errOversized = errors.New("oversized release")

// expand undoes Helm's base64 and gzip. No more than limit bytes are ever held.
func expand(data []byte, limit int) ([]byte, error) {
	stream := base64.NewDecoder(base64.StdEncoding, bytes.NewReader(data))
	// Older Helm storage predates gzip. Its JSON is still base64 encoded.
	var prefix [2]byte
	if _, err := io.ReadFull(stream, prefix[:]); err != nil {
		return nil, err
	}
	stream = io.MultiReader(bytes.NewReader(prefix[:]), stream)
	if prefix == [2]byte{0x1f, 0x8b} {
		gz, err := gzip.NewReader(stream)
		if err != nil {
			return nil, err
		}
		defer func() { _ = gz.Close() }() // It holds nothing, and its reads told every error.
		stream = gz
	}
	body, err := io.ReadAll(io.LimitReader(stream, int64(limit)+1))
	if err == nil && len(body) > limit {
		err = errOversized
	}
	return body, err
}

// Expand answers the JSON of a stored record, and no more than any other read of it may hold.
func Expand(data []byte) ([]byte, error) { return expand(data, maxExpanded) }
