package operate

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	chart "helm.sh/helm/v4/pkg/chart/v2"
	"helm.sh/helm/v4/pkg/release/common"
	release "helm.sh/helm/v4/pkg/release/v1"
	"helm.sh/helm/v4/pkg/storage/driver"
	v1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	core "k8s.io/client-go/kubernetes/typed/core/v1"
	"k8s.io/client-go/metadata"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/releases"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/way"
)

const (
	recordPrefix = "sh.helm.release.v1."

	inSecrets    = "secret"
	inConfigMaps = "configmap"
)

// store is where Helm keeps the records of a release: Secrets, or ConfigMaps. It reads them, and asks whether one could
// be written.
type store struct {
	kind, namespace string
	core            core.CoreV1Interface
	metadata        metadata.Interface
}

func (s store) resource() string { return s.kind + "s" }

// ledger is the store of a run, and writes the records. Its transport has no gate but the end of the run: a record tells
// the outcome also after a stop.
type ledger struct {
	store
	writes core.CoreV1Interface
}

func newLedger(ends context.Context, from way.Changing, of store) (ledger, error) {
	to := newGetter(from.Config(), &gate{base: from.Transport(), ends: ends}, of.namespace)
	writes, err := core.NewForConfigAndClient(to.config, to.client)
	return ledger{of, writes}, err
}

// newStores answers both stores of a namespace.
func newStores(g *getter) ([]store, error) {
	objects, err := core.NewForConfigAndClient(g.config, g.client)
	if err != nil {
		return nil, err
	}
	names, err := metadata.NewForConfigAndClient(metadata.ConfigFor(g.config), &http.Client{Transport: g.client.Transport})
	if err != nil {
		return nil, err
	}
	return []store{{inSecrets, g.namespace, objects, names}, {inConfigMaps, g.namespace, objects, names}}, nil
}

// mark is one stored revision as its labels say.
type mark struct {
	revision     int
	name, status string
	uid, version string
	// writer is the name that the last client gave itself, and written when it wrote.
	writer  string
	written time.Time
	// made is when the cluster stored the record, by its own clock.
	made time.Time
}

func (m mark) is(other mark) bool {
	return m.name == other.name && m.uid == other.uid && m.version == other.version
}

// marks answers the stored revisions of a release, the newest first.
func (s store) marks(ctx context.Context, release string) ([]mark, error) {
	options := metav1.ListOptions{LabelSelector: "name=" + release + ",owner=helm", Limit: 500}
	var out []mark
	for {
		page, err := s.metadata.Resource(schema.GroupVersionResource{Version: "v1", Resource: s.resource()}).Namespace(s.namespace).List(ctx, options)
		if err != nil {
			return nil, err
		}
		for _, item := range page.Items {
			text, ok := strings.CutPrefix(item.Name, recordPrefix+release+".v")
			revision, err := strconv.Atoi(text)
			if !ok || err != nil || revision < 1 {
				continue
			}
			m := mark{revision: revision, name: item.Name, status: item.Labels["status"], uid: string(item.UID), version: item.ResourceVersion, written: item.CreationTimestamp.Time, made: item.CreationTimestamp.Time}
			for _, field := range item.ManagedFields {
				if field.Time != nil && !field.Time.Time.Before(m.written) {
					m.written, m.writer = field.Time.Time, field.Manager
				}
			}
			out = append(out, m)
		}
		if options.Continue = page.Continue; options.Continue == "" {
			break
		}
	}
	slices.SortFunc(out, func(a, b mark) int { return cmp.Compare(b.revision, a.revision) })
	return out, nil
}

var errUnreadable = errors.New("the record cannot be read")

// newest says whether a record is the newest one of its release, as it was written: it has that version, and there is
// none with the next number, which every client gives to what it stores. It costs two small reads, however many records
// the namespace holds.
func (s store) newest(ctx context.Context, m mark) (bool, error) {
	records := s.metadata.Resource(schema.GroupVersionResource{Version: "v1", Resource: s.resource()}).Namespace(s.namespace)
	next := strings.TrimSuffix(m.name, strconv.Itoa(m.revision)) + strconv.Itoa(m.revision+1)
	var held *metav1.PartialObjectMetadata
	var first, second error
	var both sync.WaitGroup
	both.Go(func() { held, first = records.Get(ctx, m.name, metav1.GetOptions{}) })
	_, second = records.Get(ctx, next, metav1.GetOptions{})
	both.Wait()
	switch {
	case second == nil, apierrors.IsNotFound(first):
		return false, nil
	case !apierrors.IsNotFound(second):
		return false, second
	case first != nil:
		return false, first
	}
	return string(held.UID) == m.uid && held.ResourceVersion == m.version, nil
}

// raw answers what is stored of a revision.
func (s store) raw(ctx context.Context, name string) ([]byte, metav1.ObjectMeta, error) {
	if s.kind == inSecrets {
		held, err := s.core.Secrets(s.namespace).Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			return nil, metav1.ObjectMeta{}, err
		}
		return held.Data["release"], held.ObjectMeta, nil
	}
	held, err := s.core.ConfigMaps(s.namespace).Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		return nil, metav1.ObjectMeta{}, err
	}
	return []byte(held.Data["release"]), held.ObjectMeta, nil
}

// opened answers a release out of what is stored of it.
func opened(data []byte) (*release.Release, error) {
	body, err := releases.Expand(data)
	if err != nil {
		return nil, errUnreadable
	}
	out := &release.Release{}
	if json.Unmarshal(body, out) != nil || out.Info == nil || out.Chart == nil || out.Chart.Metadata == nil || slices.Contains(out.Hooks, nil) || slices.Contains(out.Chart.Files, nil) {
		return nil, errUnreadable
	}
	return out, nil
}

// read answers a stored revision, if it still is the one of the mark.
func (s store) read(ctx context.Context, m mark) (*release.Release, error) {
	data, found, err := s.raw(ctx, m.name)
	if err != nil {
		return nil, err
	}
	if string(found.UID) != m.uid || found.ResourceVersion != m.version {
		return nil, apierrors.NewConflict(schema.GroupResource{Resource: s.resource()}, m.name, errors.New("it changed while it was read"))
	}
	out, err := opened(data)
	if err != nil || out.Version != m.revision {
		return nil, errUnreadable
	}
	out.Labels = found.Labels
	return out, nil
}

// revisions keeps the version of each record that was seen, and lets nobody write over another one: Helm writes a
// record without looking whether it is still its own. When the answer to a write is lost, the record tells it.
type revisions struct {
	seen map[string]string
	// lost is told that another client changed the record.
	lost func(name string)
	// patient has a write whose fate is not known be looked for, for settleFor in all since the last answer.
	patient bool
	since   time.Time
	// ends is when nothing is looked for any more.
	ends context.Context
	// sent are the digests of what was sent for each record. A record that holds one of them is still ours.
	sent map[string][][sha256.Size]byte
	uids map[string]types.UID
	// halted says that nothing new may be stored.
	halted func() bool
	// may is asked before each try to write over a record, and says why it must not be written now.
	may func() error
}

// errUnsure says that nobody could find out whether a record was written.
var errUnsure = errors.New("nobody knows whether the record was stored")

// errOtherRecord says, beside errUnsure, that the record was read and holds something else than what was sent.
var errOtherRecord = errors.New("the record under this name holds something else")

func (r *revisions) saw(m metav1.Object) {
	if _, known := r.seen[m.GetName()]; !known {
		r.seen[m.GetName()] = m.GetResourceVersion()
	}
}

func (r *revisions) wrote(m metav1.Object) {
	r.seen[m.GetName()], r.since = m.GetResourceVersion(), time.Time{}
	if r.uids == nil {
		r.uids = make(map[string]types.UID)
	}
	r.uids[m.GetName()] = m.GetUID()
}

func (r *revisions) sends(name string, body []byte) [sha256.Size]byte {
	sum := sha256.Sum256(body)
	if r.sent == nil {
		r.sent = make(map[string][][sha256.Size]byte)
	}
	r.sent[name] = append(r.sent[name], sum)
	return sum
}

// ours says that a record holds something that was sent from here.
func (r *revisions) ours(name string, body []byte) bool {
	return slices.Contains(r.sent[name], sha256.Sum256(body))
}

// pause waits before the next look, and answers false when that was long enough.
func (r *revisions) pause(n int) bool {
	if r.since.IsZero() {
		r.since = time.Now()
	}
	wait := min(time.Duration(n)*250*time.Millisecond, 5*time.Second)
	if !r.patient || time.Since(r.since)+wait > settleFor {
		return false
	}
	return sleep(r.ends, wait)
}

// sleep waits, and answers false when ctx ended before.
func sleep(ctx context.Context, d time.Duration) bool {
	select {
	case <-ctx.Done():
		return false
	case <-time.After(d):
		return true
	}
}

// recordAPI is what Secrets and ConfigMaps have in common.
type recordAPI[T metav1.Object] interface {
	Get(context.Context, string, metav1.GetOptions) (T, error)
	Create(context.Context, T, metav1.CreateOptions) (T, error)
	Update(context.Context, T, metav1.UpdateOptions) (T, error)
}

// decided says that the API server refused a write, which then was not done and will not be.
func decided(err error) bool {
	var status apierrors.APIStatus
	if !errors.As(err, &status) {
		return false
	}
	switch code := status.Status().Code; code {
	case http.StatusRequestTimeout, http.StatusTooManyRequests, http.StatusConflict, http.StatusNotFound:
		return false
	default:
		return code >= 400 && code < 500
	}
}

// clientError says that the API server answered a write with a client error, so that nothing was written by that try.
func clientError(err error) bool {
	var status apierrors.APIStatus
	if !errors.As(err, &status) {
		return false
	}
	code := status.Status().Code
	return code >= 400 && code < 500 && code != http.StatusRequestTimeout
}

// refusedAfter is the refusal of a try of a write. Once an earlier try ended without an answer, it does not say whether
// the record was written; its class is left out, so that nobody reads one from it.
func refusedAfter(unanswered bool, err error) error {
	if !unanswered {
		return err
	}
	return fmt.Errorf("%w: %s", errUnsure, err)
}

// createRecord stores a new record. The same name is given once only, so sending it again is safe.
func createRecord[T metav1.Object](ctx context.Context, r *revisions, api recordAPI[T], object T, body func(T) []byte) (T, error) {
	var none T
	name := object.GetName()
	sum := r.sends(name, body(object))
	var out T
	var err error
	unanswered := false
	for n := 1; ; n++ {
		if n == 1 || r.halted == nil || !r.halted() { // After a stop it is only looked for.
			out, err = api.Create(ctx, object, metav1.CreateOptions{})
		}
		if err == nil {
			r.wrote(out)
			return out, nil
		}
		if decided(err) || !r.patient {
			return none, refusedAfter(unanswered, err)
		}
		unanswered = unanswered || !clientError(err)
		held, failed := look(ctx, api, name)
		if failed == nil {
			if sha256.Sum256(body(held)) == sum {
				r.wrote(held)
				return held, nil
			}
			if unanswered {
				return none, fmt.Errorf("%w: %w", errUnsure, errOtherRecord)
			}
			return none, apierrors.NewAlreadyExists(schema.GroupResource{}, name)
		}
		if !r.pause(n) {
			return none, fmt.Errorf("%w: %w", errUnsure, err)
		}
	}
}

// updateRecord writes a record over the version that was seen, and over no other one.
func updateRecord[T metav1.Object](ctx context.Context, r *revisions, api recordAPI[T], object T, body func(T) []byte) (T, error) {
	var none T
	name := object.GetName()
	sum := r.sends(name, body(object))
	unanswered := false
	for n := 1; ; n++ {
		object.SetResourceVersion(r.seen[name])
		var err error
		if r.may != nil {
			err = r.may()
		}
		switch {
		case err == nil:
			var out T
			if out, err = api.Update(ctx, object, metav1.UpdateOptions{}); err == nil {
				r.wrote(out)
				return out, nil
			}
			if decided(err) {
				return none, refusedAfter(unanswered, err)
			}
			unanswered = unanswered || !clientError(err)
		case !unanswered:
			return none, err
		} // Else the write that was lost is still looked for.
		held, failed := look(ctx, api, name)
		switch {
		case failed == nil && sha256.Sum256(body(held)) == sum:
			r.wrote(held)
			return held, nil
		case failed == nil && held.GetResourceVersion() != r.seen[name] && !r.ours(name, body(held)), apierrors.IsNotFound(failed):
			if r.lost != nil {
				r.lost(name)
			}
			return none, refusedAfter(unanswered, apierrors.NewConflict(schema.GroupResource{}, name, errors.New("another client changed it")))
		case failed == nil: // It is ours, and this write is not there yet.
			r.seen[name] = held.GetResourceVersion()
			// A lost try may still land: the last refusal does not say that nothing was written.
			err = refusedAfter(unanswered, fmt.Errorf("the record is not written: %w", err))
		default:
			err = fmt.Errorf("%w: %w", errUnsure, err)
		}
		if !r.pause(n) {
			return none, err
		}
	}
}

// What a record holds includes its labels: another client can change its status there alone.
func labelled(labels map[string]string, body []byte) []byte {
	out, _ := json.Marshal(labels) // Its names are sorted.
	return append(out, body...)
}

func look[T metav1.Object](ctx context.Context, api recordAPI[T], name string) (T, error) {
	ctx, cancel := context.WithTimeout(ctx, readFor)
	defer cancel()
	return api.Get(ctx, name, metav1.GetOptions{})
}

func secretBody(s *v1.Secret) []byte       { return labelled(s.Labels, s.Data["release"]) }
func configMapBody(c *v1.ConfigMap) []byte { return labelled(c.Labels, []byte(c.Data["release"])) }

type heldSecrets struct {
	core.SecretInterface
	*revisions
}

func (h heldSecrets) Get(ctx context.Context, name string, options metav1.GetOptions) (*v1.Secret, error) {
	out, err := h.SecretInterface.Get(ctx, name, options)
	if err == nil {
		h.saw(out)
	}
	return out, err
}

func (h heldSecrets) List(ctx context.Context, options metav1.ListOptions) (*v1.SecretList, error) {
	out, err := h.SecretInterface.List(ctx, options)
	if err == nil {
		for i := range out.Items {
			h.saw(&out.Items[i])
		}
	}
	return out, err
}

func (h heldSecrets) Create(ctx context.Context, object *v1.Secret, _ metav1.CreateOptions) (*v1.Secret, error) {
	return createRecord(ctx, h.revisions, h.SecretInterface, object, secretBody)
}

func (h heldSecrets) Update(ctx context.Context, object *v1.Secret, _ metav1.UpdateOptions) (*v1.Secret, error) {
	return updateRecord(ctx, h.revisions, h.SecretInterface, object, secretBody)
}

type heldConfigMaps struct {
	core.ConfigMapInterface
	*revisions
}

func (h heldConfigMaps) Get(ctx context.Context, name string, options metav1.GetOptions) (*v1.ConfigMap, error) {
	out, err := h.ConfigMapInterface.Get(ctx, name, options)
	if err == nil {
		h.saw(out)
	}
	return out, err
}

func (h heldConfigMaps) List(ctx context.Context, options metav1.ListOptions) (*v1.ConfigMapList, error) {
	out, err := h.ConfigMapInterface.List(ctx, options)
	if err == nil {
		for i := range out.Items {
			h.saw(&out.Items[i])
		}
	}
	return out, err
}

func (h heldConfigMaps) Create(ctx context.Context, object *v1.ConfigMap, _ metav1.CreateOptions) (*v1.ConfigMap, error) {
	return createRecord(ctx, h.revisions, h.ConfigMapInterface, object, configMapBody)
}

func (h heldConfigMaps) Update(ctx context.Context, object *v1.ConfigMap, _ metav1.UpdateOptions) (*v1.ConfigMap, error) {
	return updateRecord(ctx, h.revisions, h.ConfigMapInterface, object, configMapBody)
}

// driver is Helm's own driver of the store, which writes a record only over the one that was seen.
func (l ledger) driver(seen *revisions) driver.Driver {
	if l.kind == inSecrets {
		return secretDriver(l.writes.Secrets(l.namespace), seen)
	}
	return configMapDriver(l.writes.ConfigMaps(l.namespace), seen)
}

// tries is the same driver, whose every write is a dry run.
func (s store) tries(seen *revisions) driver.Driver {
	if s.kind == inSecrets {
		return secretDriver(drySecrets{s.core.Secrets(s.namespace)}, seen)
	}
	return configMapDriver(dryConfigMaps{s.core.ConfigMaps(s.namespace)}, seen)
}

func secretDriver(api core.SecretInterface, seen *revisions) driver.Driver {
	out := driver.NewSecrets(heldSecrets{api, seen})
	out.SetLogger(silent)
	return out
}

func configMapDriver(api core.ConfigMapInterface, seen *revisions) driver.Driver {
	out := driver.NewConfigMaps(heldConfigMaps{api, seen})
	out.SetLogger(silent)
	return out
}

type drySecrets struct{ core.SecretInterface }

func (d drySecrets) Create(ctx context.Context, object *v1.Secret, _ metav1.CreateOptions) (*v1.Secret, error) {
	return d.SecretInterface.Create(ctx, object, metav1.CreateOptions{DryRun: []string{metav1.DryRunAll}})
}

func (d drySecrets) Update(ctx context.Context, object *v1.Secret, _ metav1.UpdateOptions) (*v1.Secret, error) {
	return d.SecretInterface.Update(ctx, object, metav1.UpdateOptions{DryRun: []string{metav1.DryRunAll}})
}

type dryConfigMaps struct{ core.ConfigMapInterface }

func (d dryConfigMaps) Create(ctx context.Context, object *v1.ConfigMap, _ metav1.CreateOptions) (*v1.ConfigMap, error) {
	return d.ConfigMapInterface.Create(ctx, object, metav1.CreateOptions{DryRun: []string{metav1.DryRunAll}})
}

func (d dryConfigMaps) Update(ctx context.Context, object *v1.ConfigMap, _ metav1.UpdateOptions) (*v1.ConfigMap, error) {
	return d.ConfigMapInterface.Update(ctx, object, metav1.UpdateOptions{DryRun: []string{metav1.DryRunAll}})
}

func keyOf(name string, revision int) string {
	return fmt.Sprintf("%s%s.v%d", recordPrefix, name, revision)
}

// content is what a rollback copies of a revision. Two with the same bytes apply the same. A record does not tell a list
// without entries from none.
func content(r *release.Release) ([]byte, error) {
	type hook struct {
		Name, Kind, Path, Manifest string
		Events                     []release.HookEvent
		Weight                     int
		Policies                   []release.HookDeletePolicy
	}
	hooks := make([]hook, len(r.Hooks))
	for i, h := range r.Hooks {
		hooks[i] = hook{h.Name, h.Kind, h.Path, h.Manifest, append([]release.HookEvent{}, h.Events...), h.Weight, append([]release.HookDeletePolicy{}, h.DeletePolicies...)}
	}
	return json.Marshal(struct {
		Name, Namespace, Manifest string
		Hooks                     []hook
		Config                    map[string]any
		Chart                     *chart.Chart
	}{r.Name, r.Namespace, r.Manifest, hooks, r.Config, r.Chart})
}

func pending(status string) bool {
	return common.Status(status).IsPending() || status == common.StatusUninstalling.String()
}
