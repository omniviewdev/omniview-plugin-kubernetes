package signals

// A live session of events. It is of one generation of its connection, whose client it holds: a reader lists and
// watches, and a sender sends what the reader holds for it. What waits to be sent is held by the id of the event, the
// newest of each, so a host that takes slowly gets the latest of every event and not each of its changes.

import (
	"cmp"
	"context"
	"crypto/md5"
	"encoding/hex"
	"errors"
	"maps"
	"net/http"
	"slices"
	"sync"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/kubernetes"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/severity"
	sdk "github.com/omniviewdev/plugin-sdk/pkg/signals"
)

const (
	// maxPendingEvents is the most events that wait to be sent; past it the oldest are left out, and the next frame
	// says so.
	maxPendingEvents = 4096
	// eventBatch is the most events that one frame holds, and eventBatchBytes the most of their text: a frame leaves
	// out what is past its own bound, which is larger.
	eventBatch      = 256
	eventBatchBytes = 1 << 20
	// maxEventSubjects is the most objects that a session keeps in its table at once; past it the ones that were named
	// longest ago are retired.
	maxEventSubjects = 1024
	// maxEventKinds is the most versions of the API whose kinds a session keeps.
	maxEventKinds = 64

	// stateID is the id of the row that says that a session no longer follows, or follows again: its message is
	// `stopped` or `following`. A host tells a page nothing of the state of a session's source, so a row does, which
	// the page reads and does not list.
	stateID = "stream-state"

	firstRetry = time.Second
	lastRetry  = 30 * time.Second
)

// waiting is an event that is to be sent: the row, and the object that it is about.
type waiting struct {
	sdk.Event
	regarding objectKey
	// asked is how often what the object is served as was asked for it, and failed.
	asked int
}

// lookups is how often the kind of an event's object is asked before the event is left out, and lookupTimeout how long
// one asking may take: it is made while the events behind it wait.
const (
	lookups       = 6
	lookupTimeout = 10 * time.Second
	// lookupHold is how long a failed lookup of a version stands for the next ones, and askAgain how often a version
	// that lacks a kind is asked for it: a kind may be installed while a session runs.
	lookupHold = 5 * time.Second
	askAgain   = time.Minute
)

// objectKey names the object that an event is about.
type objectKey struct{ apiVersion, kind, namespace, name, uid string }

type eventSession struct {
	// signalID is the id of the signal that the session is of: the events, or the warnings.
	signalID string
	request  sdk.OpenRequest
	sink     sdk.Sink
	cancel   context.CancelFunc
	done     chan struct{}

	mu      sync.Mutex
	pending map[string]waiting
	// sent is the version of each event that was taken, so that a list that is read again sends what has changed.
	sent map[string]sdk.Event
	// listed is true once the events that the cluster held when the session opened are all pending, or sent.
	listed, dropped bool
	// broken is true while the events can not be listed or watched and are asked for again.
	broken bool
	// changed holds a signal while the sender has something to look at.
	changed chan struct{}
}

// stateKey is the subject of the row of a session's state: the session's own.
var stateKey = objectKey{kind: stateID}

// openEvents opens a live session of events.
func (p *provider) openEvents(ctx context.Context, request sdk.OpenRequest, sink sdk.Sink) (sdk.Session, error) {
	origin := request.Origin
	id := request.Signals[0]
	if origin.PluginID != pluginID || origin.Subject.Part != nil ||
		id == signalWarnings && !warnable(origin.Subject.Reference) {
		return nil, sdk.Unsupported(nil)
	}
	sessionCtx, cancel := context.WithCancel(ctx)
	s := &eventSession{
		signalID: id,
		request:  request, sink: sink, cancel: cancel, done: make(chan struct{}), changed: make(chan struct{}, 1),
		pending: map[string]waiting{}, sent: map[string]sdk.Event{},
	}
	opened := make(chan struct{})
	go s.run(sessionCtx, p, opened)
	// The session is returned before anything is sent.
	defer close(opened)
	return s, nil
}

// warnable says whether warnings are read of what ref names: a connection, which it names nothing of, or a namespace.
func warnable(ref *resourcev2.ResourceReference) bool {
	return ref == nil || ref.Address.Type == resourceNamespaces && len(ref.Address.Scope) == 0 && pathPart(ref.Address.ID)
}

// run holds the client of the connection for as long as the session runs, and says how it ended where the host did not
// end it. The client is given back before the host is told, and Close ends the telling.
func (s *eventSession) run(ctx context.Context, p *provider, opened <-chan struct{}) {
	defer close(s.done)
	defer s.cancel()
	<-opened
	var end sdk.SessionEvent
	err := p.kube(ctx, s.request.Origin.Subject.Route, func(generation context.Context, client *kubernetes.Clientset) error {
		cause := s.serve(generation, client)
		if generation.Err() != nil && ctx.Err() == nil {
			end = sdk.SessionEvent{Kind: sdk.SessionEnded, Cause: sdk.EndConnectionLost, Message: "The connection was started again."}
			return nil
		}
		return cause
	})
	switch {
	case ctx.Err() != nil:
		return
	case end.Kind != "":
	case denied(err):
		// A frame says that it is a refusal, which the end of a session cannot.
		frame := sdk.NoData(sdk.KindEvents, sdk.StatusDenied, reasonEventsDenied)
		seq := s.sink.Next().Seq
		frame.Meta.Seq = &seq
		frame.Meta.Source = sdk.Source{PluginID: pluginID, ConnectionID: s.request.Connection, Native: true}
		_ = s.sink.Send(ctx, frame) // the end is told whether or not this arrives
		end = sdk.SessionEvent{Kind: sdk.SessionEnded, Cause: sdk.EndFailed, Message: reasonEventsDenied}
	case err != nil:
		end = sdk.SessionEvent{Kind: sdk.SessionEnded, Cause: sdk.EndFailed, Message: errEventsUnread.Error()}
	default:
		end = sdk.SessionEvent{Kind: sdk.SessionEnded, Cause: sdk.EndCompleted}
	}
	_ = s.sink.Report(ctx, end)
}

// serve reads and sends until ctx ends, or the session is over: nil for one that does not follow and has sent all.
func (s *eventSession) serve(ctx context.Context, client kubernetes.Interface) error {
	ctx, cancel := context.WithCancel(ctx)
	read := make(chan error, 1)
	go func() { read <- s.readScope(ctx, client) }()
	defer func() {
		cancel()
		if read != nil {
			<-read //nolint:errcheck // the session is over: what the reader says of ending has nobody to hear it
		}
	}()
	return s.send(ctx, client, &read)
}

// readScope finds which events are the session's, and reads them.
func (s *eventSession) readScope(ctx context.Context, client kubernetes.Interface) error {
	scope := eventScope{}
	ref := s.request.Origin.Subject.Reference
	if s.signalID == signalWarnings {
		scope.warnings, scope.selector = true, warningSelector
		if ref != nil {
			scope.namespace = ref.Address.ID
		}
	} else if ref != nil {
		asked := &served{client: client}
		retry := firstRetry
		for {
			found, there, err := asked.scopeOf(ctx, ref)
			if err == nil {
				if !there {
					s.caughtUp()
					return nil
				}
				scope = found
				break
			}
			var told *sdk.ProviderError
			if denied(err) || errors.As(err, &told) {
				return err
			}
			if !pause(ctx, &retry) {
				return nil
			}
		}
	}
	return s.read(ctx, client, scope)
}

// read lists the events and, where the session follows, watches them from there.
func (s *eventSession) read(ctx context.Context, client kubernetes.Interface, scope eventScope) error {
	retry := firstRetry
	for {
		version, more, err := listEvents(ctx, client, &scope, s.hold)
		switch {
		case ctx.Err() != nil:
			return nil
		case denied(err):
			return err
		case err != nil:
			s.setBroken(true)
			if !pause(ctx, &retry) {
				return nil
			}
			continue
		}
		if more {
			s.mu.Lock()
			s.dropped = true
			s.mu.Unlock()
		}
		if !s.request.Follow {
			s.caughtUp()
			return nil
		}
		healthy, err := s.watch(ctx, client, scope, version)
		if err != nil || ctx.Err() != nil {
			return err
		}
		if healthy {
			retry = firstRetry
		}
		// The watch can not go on from where it was: what is there now is listed.
		if !pause(ctx, &retry) {
			return nil
		}
	}
}

// watch follows the events from version, and returns nil when they must be listed again, and whether a watch said
// anything before that.
func (s *eventSession) watch(
	ctx context.Context, client kubernetes.Interface, scope eventScope, version string,
) (healthy bool, err error) {
	retry := firstRetry
	for ctx.Err() == nil {
		options := scope.options(version)
		options.AllowWatchBookmarks = true
		watcher, err := client.CoreV1().Events(scope.listedIn()).Watch(ctx, options)
		switch {
		case denied(err):
			return healthy, err
		case apierrors.IsResourceExpired(err) || apierrors.IsGone(err):
			return healthy, nil
		case err != nil:
			s.setBroken(true)
			pause(ctx, &retry)
			continue
		}
		s.setBroken(false)
		s.caughtUp()
		said, expired, err := s.follow(ctx, watcher, scope, &version)
		watcher.Stop()
		healthy = healthy || said
		switch {
		case err != nil:
			return healthy, err
		case expired:
			return healthy, nil
		case said:
			retry = firstRetry
		default:
			// A watch that ends without a word is opened again after a wait, and not at once over and over.
			pause(ctx, &retry)
		}
	}
	return healthy, nil
}

// follow takes what a watch says until it ends: whether it said anything, whether what it went on from is gone, and a
// refusal that it said.
func (s *eventSession) follow(
	ctx context.Context, watcher watch.Interface, scope eventScope, version *string,
) (said, expired bool, refused error) {
	for {
		select {
		case <-ctx.Done():
			return said, false, nil
		case change, open := <-watcher.ResultChan():
			if !open {
				return said, false, nil
			}
			if change.Type == watch.Error {
				status, ok := change.Object.(*metav1.Status)
				if failure := apierrors.FromObject(change.Object); denied(failure) {
					return said, false, failure
				}
				gone := ok && status.Code == http.StatusGone
				if !gone {
					s.setBroken(true)
				}
				return said, gone, nil
			}
			event, ok := change.Object.(*corev1.Event)
			if !ok {
				continue
			}
			said, *version = true, event.ResourceVersion
			if (change.Type == watch.Added || change.Type == watch.Modified) && scope.holds(event) {
				s.hold(event)
			}
		}
	}
}

// pause waits before something is asked again, longer each time, and says whether ctx still runs.
func pause(ctx context.Context, wait *time.Duration) bool {
	select {
	case <-time.After(*wait):
		*wait = min(2**wait, lastRetry)
		return true
	case <-ctx.Done():
		return false
	}
}

// hold keeps an event for the sender: the newest version of it.
func (s *eventSession) hold(event *corev1.Event) {
	e := row(event)
	if e.ID == "" || len(e.ID) > sdk.MaxStringBytes || happened(&e) < s.request.Since {
		return
	}
	about := event.InvolvedObject
	// A kubelet names a Node with no apiVersion, and by its name or nothing for a UID.
	if about.Kind == "Node" && about.APIVersion == "" {
		about.APIVersion = "v1"
	}
	if about.Kind == "Node" && string(about.UID) == about.Name {
		about.UID = ""
	}
	// And a static Pod by the hash of its configuration, which no object of the API has for a UID: the Pod that stands
	// for it there is found by its address.
	if about.Kind == "Pod" && about.APIVersion == "v1" && configHash(string(about.UID)) {
		about.UID = ""
	}
	regarding := objectKey{
		apiVersion: about.APIVersion, kind: about.Kind, namespace: about.Namespace, name: about.Name, uid: string(about.UID),
	}
	switch container := containerOf(about.FieldPath); {
	case s.signalID == signalWarnings:
		e.ID = warningID(e.ID, regarding)
	case container != "" && s.request.Origin.Subject.Reference != nil:
		e.ID += "\n" + container
	}
	if len(e.ID) > sdk.MaxStringBytes {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if last, ok := s.sent[e.ID]; ok && last == e {
		return
	}
	s.pending[e.ID] = waiting{Event: e, regarding: regarding}
	if len(s.pending) > maxPendingEvents {
		// The oldest go, a quarter at a time, so that the order is not made again for each event that comes.
		kept := slices.SortedFunc(maps.Keys(s.pending), func(a, b string) int {
			x, y := s.pending[a].Event, s.pending[b].Event
			return cmp.Compare(happened(&y), happened(&x))
		})
		for _, id := range kept[maxPendingEvents*3/4:] {
			delete(s.pending, id)
		}
		s.dropped = true
	}
	s.signal()
}

func (s *eventSession) caughtUp() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.listed = true
	s.signal()
}

// configHash reports whether uid is the MD5 of a static Pod's configuration, in hexadecimal.
func configHash(uid string) bool {
	_, err := hex.DecodeString(uid)
	return err == nil && len(uid) == 2*md5.Size
}

func (s *eventSession) setBroken(broken bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.broken != broken {
		s.broken = broken
		s.signal()
	}
}

// signal tells the sender that there is something to look at. The caller holds mu.
func (s *eventSession) signal() {
	select {
	case s.changed <- struct{}{}:
	default:
	}
}

// take takes what is pending, the oldest first, so that the newest is sent last.
func (s *eventSession) take() (batch []waiting, listed, dropped, broken bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	batch = slices.SortedFunc(maps.Values(s.pending), func(a, b waiting) int {
		return cmp.Or(cmp.Compare(happened(&a.Event), happened(&b.Event)), cmp.Compare(a.ID, b.ID))
	})
	clear(s.pending)
	if len(s.sent) > 2*maxPendingEvents {
		clear(s.sent)
	}
	for i := range batch {
		s.sent[batch[i].ID] = batch[i].Event
	}
	// broken is read with the batch: what follows an outage is sent before the source is said to stream again.
	listed, dropped, broken = s.listed, s.dropped, s.broken
	s.dropped = false
	return batch, listed, dropped, broken
}

// takes is how often the sender takes what is pending before it says that the session is ready, where events come
// faster than they are sent.
const takes = 3

// send sends what is pending until ctx ends or the reader is over and all is sent. It sets *read to nil once it has
// taken the reader's answer.
func (s *eventSession) send(ctx context.Context, client kubernetes.Interface, read *chan error) error {
	table := &eventTable{served: served{client: client}, subjects: map[objectKey]subjectEntry{}}
	ready, taken, over := false, 0, false
	told := false
	var again <-chan time.Time
	retry := firstRetry
	for {
		batch, listed, dropped, broken := s.take()
		// A loss is said also where there is nothing to say it with.
		if dropped && len(batch) == 0 {
			if err := s.sendFrame(ctx, table, nil, true); err != nil {
				return sending(ctx, err)
			}
		}
		for start := 0; start < len(batch); {
			end := frameEnd(batch, start)
			if err := s.sendFrame(ctx, table, batch[start:end], dropped); err != nil {
				return sending(ctx, err)
			}
			start, dropped = end, false
		}
		switch {
		case len(table.deferred) == 0:
			again, retry = nil, firstRetry
		case again == nil:
			again = time.After(retry)
			retry = min(2*retry, lastRetry)
		}
		if broken != told {
			// In a row too, which is all of it that a page hears.
			if err := s.sendFrame(ctx, table, []waiting{{Event: stateRow(broken), regarding: stateKey}}, false); err != nil {
				return sending(ctx, err)
			}
			state := sdk.StateStreaming
			if broken {
				state = sdk.StateReconnecting
			}
			source := sdk.SourceInfo{ID: s.signalID, Kind: signalEvents, Label: "Events", State: state, Selected: true}
			if err := s.sink.Report(ctx, sdk.SessionEvent{Kind: sdk.SessionSource, Source: source}); err != nil {
				return sending(ctx, err)
			}
			told = broken
		}
		// Not while events wait for their kind: a host that hears ready takes what it has not seen not to have happened.
		if listed && !ready && len(table.deferred) == 0 {
			s.mu.Lock()
			idle := len(s.pending) == 0
			s.mu.Unlock()
			if taken++; idle || taken >= takes {
				if err := s.sink.Report(ctx, sdk.SessionEvent{Kind: sdk.SessionReady}); err != nil {
					return sending(ctx, err)
				}
				ready = true
			} else {
				continue
			}
		}
		if over && len(batch) == 0 && len(table.deferred) == 0 {
			return nil
		}
		select {
		case <-ctx.Done():
			return nil
		case <-s.changed:
		case <-again:
			s.putBack(table.deferred)
			table.deferred, again = nil, nil
		case err := <-*read:
			*read = nil
			if err != nil {
				return err
			}
			// A reader that is over has held all that there is: it is taken once more.
			over = !s.request.Follow
		}
	}
}

// stateRow is the row that says whether the session follows, as of now.
func stateRow(broken bool) sdk.Event {
	message := "following"
	if broken {
		message = "stopped"
	}
	return sdk.Event{Time: time.Now().UnixMicro(), Severity: severity.Info, Reason: "Session", Message: message, ID: stateID}
}

// putBack has the events that could not be named wait to be sent again, where no newer version of one waits.
func (s *eventSession) putBack(events []waiting) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range events {
		id := events[i].ID
		if _, newer := s.pending[id]; newer || s.sent[id] != events[i].Event {
			continue
		}
		delete(s.sent, id)
		s.pending[id] = events[i]
	}
	s.signal()
}

// frameEnd is where the batch of one frame that begins at start ends.
func frameEnd(batch []waiting, start int) int {
	size := 0
	end := start
	for ; end < len(batch) && end-start < eventBatch; end++ {
		e := &batch[end].Event
		size += len(e.Message) + len(e.Reason) + len(e.Origin) + len(e.ID)
		if size > eventBatchBytes && end > start {
			break
		}
	}
	return end
}

// sending is why the sending of a session stops: nothing to tell where the session or its stream is over already.
func sending(ctx context.Context, err error) error {
	if ctx.Err() != nil || errors.Is(err, sdk.ErrSessionEnded) {
		return nil
	}
	return errEventsUnread
}

// eventTable is the objects that the session has named in its frames, by the number that each has.
type eventTable struct {
	served   served
	subjects map[objectKey]subjectEntry
	// deferred are the events whose object the server has not yet said what it serves as.
	deferred []waiting
	used     uint64
	// asked is when a version that lacked a kind was last asked again, and failed the versions whose lookup failed.
	asked  map[string]time.Time
	failed map[string]*lookupFailure
}

type lookupFailure struct {
	at  time.Time
	err error
	// gaveUp is true once an event of the version was left out: the ones after it do not wait for it again.
	gaveUp bool
}

// again says whether a version whose kinds are held may be asked for them once more.
func (t *eventTable) again(apiVersion string) bool {
	now := time.Now()
	if now.Sub(t.asked[apiVersion]) < askAgain {
		return false
	}
	if t.asked == nil || len(t.asked) >= maxEventKinds {
		t.asked = map[string]time.Time{}
	}
	t.asked[apiVersion] = now
	return true
}

// plurals are the resources of a version of the API by their kind, as far as kind asks: they are held, and asked for
// again where kind is not among them.
func (t *eventTable) plurals(ctx context.Context, apiVersion, kind string) (map[string]string, error) {
	held, ok := t.served.kinds[apiVersion]
	if ok && (held[kind] != "" || !t.again(apiVersion)) {
		return held, nil
	}
	failure := t.failed[apiVersion]
	if failure != nil && time.Since(failure.at) < lookupHold {
		return nil, failure.err
	}
	asking, cancel := context.WithTimeout(ctx, lookupTimeout)
	defer cancel()
	delete(t.served.kinds, apiVersion)
	kinds, err := t.served.plurals(asking, apiVersion)
	if err != nil {
		if ok {
			t.served.kinds[apiVersion] = held
			delete(t.asked, apiVersion) // the answer is still owed
		}
		if failure == nil {
			if t.failed == nil || len(t.failed) >= maxEventKinds {
				t.failed = map[string]*lookupFailure{}
			}
			failure = &lookupFailure{}
			t.failed[apiVersion] = failure
		}
		failure.at, failure.err = time.Now(), err
		return nil, err
	}
	delete(t.failed, apiVersion)
	return kinds, nil
}

// waits reports whether an event of the version that could not be named is to wait for another lookup.
func (t *eventTable) waits(apiVersion string, asked int) bool {
	failure := t.failed[apiVersion]
	if failure == nil {
		return asked < lookups
	}
	if asked >= lookups {
		failure.gaveUp = true
	}
	return !failure.gaveUp
}

type subjectEntry struct {
	n    uint32
	used uint64
}

// sendFrame sends the events of a batch in one frame, which introduces the objects that the session has not named yet.
func (s *eventSession) sendFrame(ctx context.Context, table *eventTable, batch []waiting, dropped bool) error {
	if err := s.retire(ctx, table, len(batch)); err != nil {
		return err
	}
	next := s.sink.Next()
	builder := sdk.NewEvents(sdk.EventsSpec{
		Source: sdk.Source{PluginID: pluginID, ConnectionID: s.request.Connection, Native: true},
		Stream: &next, Rows: len(batch),
	})
	table.used++
	added := map[objectKey]subjectEntry{}
	rows := 0
	unnamed := false
	for i := range batch {
		key := batch[i].regarding
		if s.request.Origin.Subject.Reference != nil && key != stateKey {
			key = objectKey{} // every event of a resource's session is about the resource
		}
		entry, known := table.subjects[key]
		if !known {
			entry, known = added[key]
		}
		if !known {
			subject, ok, err := s.subjectOf(ctx, table, key)
			if err != nil {
				later := batch[i]
				if later.asked++; table.waits(key.apiVersion, later.asked) && len(table.deferred) < maxPendingEvents {
					table.deferred = append(table.deferred, later)
				} else {
					unnamed = true
				}
				continue
			}
			var n uint32
			if ok {
				n, err = builder.AddSubject(pluginID, subject)
			}
			if !ok {
				continue // about nothing that the server serves: no event of an object is lost
			}
			if err != nil {
				unnamed = true // an object that no frame may name has its events left out, which is said
				continue
			}
			entry = subjectEntry{n: n}
		}
		entry.used = table.used
		if _, held := table.subjects[key]; held {
			table.subjects[key] = entry
		} else {
			added[key] = entry
		}
		event := batch[i].Event
		event.Subject = entry.n
		builder.Event(event)
		rows++
	}
	// A frame of no rows is sent where it has a loss to say.
	if rows == 0 && !dropped && !unnamed {
		return nil
	}
	frame, err := builder.Frame()
	if err != nil {
		return err
	}
	if dropped || unnamed {
		cutBy(&frame, sdk.CauseBudget)
	}
	if err := s.sink.Send(ctx, frame); err != nil {
		return err
	}
	maps.Copy(table.subjects, added)
	return nil
}

// retire makes room in the table for the objects that a frame of rows may name.
func (s *eventSession) retire(ctx context.Context, table *eventTable, rows int) error {
	if len(table.subjects)+rows <= maxEventSubjects {
		return nil
	}
	oldest := slices.SortedFunc(maps.Keys(table.subjects), func(a, b objectKey) int {
		return cmp.Compare(table.subjects[a].used, table.subjects[b].used)
	})
	gone := oldest[:min(len(oldest), len(table.subjects)+rows-maxEventSubjects*3/4)]
	numbers := make([]uint32, len(gone))
	for i, key := range gone {
		numbers[i] = table.subjects[key].n
		delete(table.subjects, key)
	}
	if len(numbers) == 0 {
		return nil
	}
	return s.sink.Report(ctx, sdk.SessionEvent{Kind: sdk.SessionRetired, Retired: sdk.Retirement{Subjects: numbers}})
}

// subjectOf is the subject that an event of the session is about, and whether it can be named. A session of a resource
// is about that resource; one of the connection names each object, by the type that the server serves its kind as.
func (s *eventSession) subjectOf(ctx context.Context, table *eventTable, key objectKey) (resourcev2.Subject, bool, error) {
	if s.request.Origin.Subject.Reference != nil || key == stateKey {
		return s.request.Origin.Subject, true, nil
	}
	plurals, err := table.plurals(ctx, key.apiVersion, key.kind)
	if err != nil {
		return resourcev2.Subject{}, false, err
	}
	plural := plurals[key.kind]
	gv, err := schema.ParseGroupVersion(key.apiVersion)
	if err != nil || plural == "" || key.name == "" {
		return resourcev2.Subject{}, false, nil
	}
	route := s.request.Origin.Subject.Route
	reference := &resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{
		// The plugin is not told the authority of a type: the connection stands for it.
		Provider: resourceProvider, Authority: route.Connection, Type: "k8s:" + gv.Group + "/" + plural, ID: key.name,
		Scope: []resourcev2.ScopeEntry{},
	}}
	if key.namespace != "" {
		reference.Address.Scope = []resourcev2.ScopeEntry{{Dimension: "namespace", Value: key.namespace}}
	}
	if key.uid != "" {
		reference.Incarnation = &key.uid
	}
	return resourcev2.Subject{Route: route, Reference: reference}, true, nil
}

// Update changes nothing: events have no sources to select.
func (*eventSession) Update(_ context.Context, selection sdk.Selection) (sdk.SelectionResult, error) {
	limit := selection.AppliedLimit(sdk.DefaultSourceLimit, sdk.MaxSourceLimitCeiling)
	return sdk.SelectionResult{Revision: 1, Limit: limit}, nil
}

func (*eventSession) ListSources(context.Context, sdk.SourcesRequest) (sdk.SourcePage, error) {
	return sdk.SourcePage{}, sdk.Unsupported(nil)
}

func (*eventSession) ListFacetValues(context.Context, sdk.FacetValuesRequest) (sdk.FacetValuePage, error) {
	return sdk.FacetValuePage{}, sdk.Unsupported(nil)
}

// Close stops the session and waits for it to stop, or for ctx to end.
func (s *eventSession) Close(ctx context.Context) error {
	s.cancel()
	select {
	case <-s.done:
		return nil
	case <-ctx.Done():
		return context.Cause(ctx)
	}
}
