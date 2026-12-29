package helmreleases

import (
	"context"
	"errors"
	"maps"
	"reflect"
	"slices"
	"sync/atomic"
	"time"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	apierrors "k8s.io/apimachinery/pkg/api/errors"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/operate"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/releases"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

const (
	// Rows sent together.
	frameRows = 64
	// The longest time between two tries of a release page that got no answer.
	maxRetry = 30 * time.Second
	// Changes that a release page follows at once. One upgrade has three.
	quickReads = 6
	// The longest rest after more of them. A page is behind the cluster by no more than this.
	quickRest = 5 * time.Second
	// What the answers about one open release may cost: a large one waits longer before the next. A change after a
	// rest is told at once, and what comes in between is told together.
	liveBytes = 128 << 10 // for each second
	liveRest  = 5 * time.Second
)

// followReleases answers a snapshot and then what changes. It holds a share of one watch of Helm's
// records while the reader is there. The rows of a list come from labels at once, and each comes again
// when its stored record was read.
func followReleases(ctx context.Context, c *Client, req resource.SourceRequest, emit resource.SourceEmitter) error {
	target, _, err := resource.CanonicalReadTarget(req.Target)
	if err != nil {
		return err
	}
	scopes, err := scopesOf(target.Scope)
	if err != nil {
		return err
	}
	f := &following{
		client: c, format: target.Representation, from: origin{target.Provider, target.Authority, target.Type}, emit: emit, scopes: len(scopes),
		sent: make(map[releases.Key]releases.Release), open: make(map[releases.Key]releases.Release),
	}
	var one releases.Key
	if opened(f.format) {
		if one, err = oneRelease(scopes); err != nil {
			return err
		}
	}
	f.watch, err = c.reader.Follow(ctx, scopes, f.format == releaseFormat.ID || f.format == healthFormat.ID)
	if err != nil {
		return err
	}
	defer f.watch.Close()
	switch f.format {
	case liveFormat.ID:
		f.session = c.reader.OpenSession(ctx, one.Namespace, one.Name, f.watch.Poke)
		defer f.session.Close()
	case healthFormat.ID:
		f.overview = c.reader.OpenOverview(ctx, scopes, f.watch.Poke)
		defer f.overview.Close()
	}
	ctx, stop := context.WithCancel(ctx)
	defer stop()
	go f.kindsChange(ctx)
	if f.lists() {
		changed, leave := c.operations.Watch()
		defer leave()
		go f.runsEnd(ctx, changed)
	}
	for keys := range slices.Chunk(f.watch.Stored(), frameRows) {
		changes, err := f.changes(ctx, keys, true)
		if err != nil {
			return err
		}
		observations := make([]resource.SourceObservation, 0, len(changes))
		for _, change := range changes {
			if change.Observation != nil { // The others went away since they were listed.
				observations = append(observations, *change.Observation)
			}
		}
		if err := emit.Snapshot(ctx, observations); err != nil {
			return err
		}
	}
	f.stale, f.missed = f.watch.Stale(), f.watch.Missed()
	if err := emit.EndSnapshot(ctx, f.coverage(), resource.ContinuityBestEffort); err != nil {
		return err
	}
	f.started = true
	return f.follow(ctx)
}

type following struct {
	client   *Client
	format   string
	from     origin
	emit     resource.SourceEmitter
	watch    *releases.View
	session  *releases.Session  // of the live format
	overview *releases.Overview // of the health format
	scopes   int
	sent     map[releases.Key]releases.Release
	// open are the rows that were told again because their run ended without a result.
	open map[releases.Key]releases.Release
	// body is the live state as it was last sent.
	body map[string]any
	// due is when the live state may be sent again.
	due   time.Time
	stale time.Time
	// missed is what the last coverage said of the second storage.
	missed string
	// last is a row that was sent and is still there. A changed coverage takes it along.
	last    *resource.SourceObservation
	lastKey releases.Key
	// marked is the row that says since when it is stale, as it was before that.
	marked    *resource.SourceObservation
	markedKey releases.Key
	// rested says that stale is the time since when the live state is not followed any more.
	rested bool
	kinds  atomic.Bool
	// later holds releases that changed while the snapshot was sent, which names each of them once.
	later   []releases.Key
	started bool
}

// kindsChange has the links of the releases answered again when the cluster serves other kinds: a chart can
// install a definition and an object of it at once.
func (f *following) kindsChange(ctx context.Context) {
	for {
		changed := f.client.from.Changed()
		select {
		case <-changed:
			f.kinds.Store(true)
			f.watch.Poke()
		case <-ctx.Done():
			return
		}
	}
}

// lists says that the rows tell of runs that ended without a result.
func (f *following) lists() bool { return !opened(f.format) && f.client.operations != nil }

// runsEnd has the rows looked at again when a run ends: one that stored no result leaves its record as it was.
func (f *following) runsEnd(ctx context.Context, changed <-chan struct{}) {
	for {
		select {
		case <-changed:
			if slices.ContainsFunc(f.client.operations.Runs(), (*operate.Run).Unsure) {
				f.watch.Poke()
			}
		case <-ctx.Done():
			return
		}
	}
}

func (f *following) follow(ctx context.Context) error {
	var again []releases.Key
	pause := time.Second
	var failed, last time.Time
	quick := 0
	end := func() {}
	for {
		end()
		keys, err := f.next(ctx, again, pause)
		if err != nil {
			return err
		}
		if f.session != nil {
			end = f.session.Turn()
		}
		// The state is read after the rest, so the last one is always told.
		if rest := time.Until(f.due); rest > 0 {
			select {
			case <-time.After(rest):
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		if opened(f.format) && len(keys) != 0 {
			// Each change reads records and objects. A release that changes all the time is read once in each quickRest.
			if quick++; time.Since(last) > maxRetry {
				quick = 0
			}
			if rest := time.Until(last.Add(min(time.Second<<min(max(0, quick-quickReads), 3), quickRest))); quick > quickReads && rest > 0 {
				select {
				case <-time.After(rest):
				case <-ctx.Done():
					return ctx.Err()
				}
			}
			last = time.Now()
		}
		again = nil
		// The last frame waits for the coverage: a host can tell a window of a changed coverage only beside a row.
		var frame []resource.SourceChange
		send := func(keys []releases.Key, record bool) error {
			for some := range slices.Chunk(keys, frameRows) {
				changes, err := f.changes(ctx, some, record)
				if errors.Is(err, releases.ErrUnavailable) {
					// The page keeps what it has and says since when. It is asked for again.
					again = append(again, some...)
					if pause = min(2*pause, maxRetry); failed.IsZero() {
						failed, pause = time.Now(), time.Second
					}
					continue
				}
				if err != nil {
					return err
				}
				failed = time.Time{}
				if len(changes) == 0 {
					continue
				}
				if len(frame) != 0 {
					if err := f.emit.Changes(ctx, f.stamped(frame), nil); err != nil {
						return err
					}
				}
				frame = changes
			}
			return nil
		}
		if err := send(keys, true); err != nil {
			return err
		}
		// Nothing changed in the records of these, and yet they say something else.
		if err := send(f.others(ctx, keys), false); err != nil {
			return err
		}
		stale := f.watch.Stale()
		if stale.IsZero() {
			stale = failed
		}
		rested := false
		if f.session != nil {
			if since := f.session.Rested(); !since.IsZero() {
				stale, rested = since, true
			}
		}
		var coverage *resource.SourceCoverage
		if missed := f.watch.Missed(); !stale.Equal(f.stale) || rested != f.rested || missed != f.missed {
			f.stale, f.rested, f.missed = stale, rested, missed
			coverage = new(f.coverage())
			if frame, err = f.beside(ctx, frame); err != nil {
				return err
			}
		}
		if len(frame) != 0 || coverage != nil {
			if err := f.emit.Changes(ctx, f.stamped(frame), coverage); err != nil {
				return err
			}
		}
	}
}

// beside answers a frame with a row for a coverage that changed. A host drops a row that is what it was, so the row
// says itself since when it is stale, and comes again without that afterwards.
func (f *following) beside(ctx context.Context, frame []resource.SourceChange) ([]resource.SourceChange, error) {
	if f.marked == nil {
		if f.last == nil {
			for k := range f.sent { // Of a list alone, whose rows cost no read.
				if _, err := f.changes(ctx, []releases.Key{k}, false); err != nil {
					return nil, err
				}
				break
			}
		}
		if f.last == nil {
			return frame, nil
		}
		f.marked, f.markedKey = f.last, f.lastKey
	}
	row := f.marked
	if f.stale.IsZero() {
		f.marked = nil
	}
	frame = slices.DeleteFunc(frame, func(c resource.SourceChange) bool { return c.Observation == row })
	return append(frame, resource.SourceChange{Kind: resource.SourceChangeUpsert, Observation: row}), nil
}

// stamped answers a frame whose marked row says since when it is stale.
func (f *following) stamped(frame []resource.SourceChange) []resource.SourceChange {
	if f.stale.IsZero() || f.marked == nil {
		return frame
	}
	out := slices.Clone(frame)
	for i := range out {
		if out[i].Observation == f.marked {
			row := *f.marked
			row.Record.Body.Map = maps.Clone(row.Record.Body.Map)
			row.Record.Body.Map["stale"] = resource.Value{Kind: "string", String: f.stale.UTC().Format(time.RFC3339)}
			out[i].Observation = &row
		}
	}
	return out
}

// others answers the releases beside these that have to be told again: their workloads changed, or their links.
func (f *following) others(ctx context.Context, done []releases.Key) []releases.Key {
	out := f.later
	f.later = nil
	if f.lists() {
		for _, run := range f.client.operations.Runs() {
			sent := f.sent[run.Key]
			if sent != (releases.Release{}) && f.open[run.Key] != sent && f.client.operations.LeftOpen(run.Key, sent.Revision, sent.Status, sent.Updated) {
				f.open[run.Key] = sent
				out = append(out, run.Key)
			}
		}
	}
	switch {
	case f.kinds.Swap(false) && f.format != indexFormat.ID:
		if f.overview != nil {
			f.overview.Observe(ctx, nil, nil)
		}
		for k := range f.sent {
			out = append(out, k)
		}
		f.body = nil
	case f.overview != nil:
		out = append(out, f.overview.Observe(ctx, nil, nil)...)
	case f.session != nil && len(done) == 0:
		for k := range f.sent {
			out = append(out, k)
		}
	}
	return slices.DeleteFunc(out, func(k releases.Key) bool { return slices.Contains(done, k) && f.overview == nil })
}

// next waits for changes, or no longer than pause when something has to be read again.
func (f *following) next(ctx context.Context, again []releases.Key, pause time.Duration) ([]releases.Key, error) {
	if len(again) == 0 {
		return f.watch.Next(ctx)
	}
	waiting, cancel := context.WithTimeout(ctx, pause)
	defer cancel()
	keys, err := f.watch.Next(waiting)
	if err != nil && ctx.Err() == nil && errors.Is(err, context.DeadlineExceeded) {
		err = nil
	}
	for _, k := range again {
		if !slices.Contains(keys, k) {
			keys = append(keys, k)
		}
	}
	return keys, err
}

func (f *following) coverage() resource.SourceCoverage {
	out := resource.SourceCoverage{
		Enumeration: resource.EnumerationExhausted, Consistency: resource.ConsistencyBestEffort, Limitations: []string{whatIsListed},
	}
	if len(f.watch.Denied) != 0 {
		out.Enumeration = resource.EnumerationPartial
		out.Limitations = append(out.Limitations, f.client.reader.Refused(f.watch.Denied, f.scopes))
	}
	if missed := f.watch.Missed(); missed != "" {
		out.Enumeration = resource.EnumerationPartial
		out.Limitations = append(out.Limitations, missed)
	}
	if !f.stale.IsZero() {
		out.Enumeration = resource.EnumerationUnknown
		why := "the Kubernetes API does not answer."
		if f.rested {
			why = releases.OnlyLastOpened
		}
		out.Limitations = append(out.Limitations, "Stale since "+f.stale.UTC().Format(time.RFC3339)+": "+why)
	}
	return out
}

// changes answers what a reader does not have yet of these releases. record says that their stored records
// changed, and not only what runs of them. An older revision that changed is news for a detail alone.
func (f *following) changes(ctx context.Context, keys []releases.Key, record bool) ([]resource.SourceChange, error) {
	rows := f.watch.Rows(keys)
	stored := make(map[releases.Key]releases.Row, len(keys))
	for _, row := range rows {
		stored[releases.Key{Namespace: row.Namespace, Name: row.Name}] = row
	}
	again := make(map[releases.Key]bool) // told for its health alone
	if f.overview != nil && record {
		gone := slices.DeleteFunc(slices.Clone(keys), func(k releases.Key) bool { _, ok := stored[k]; return ok })
		sets := make([]manifests.Set, len(rows))
		for i, row := range rows {
			sets[i] = row.Set()
		}
		for _, k := range f.overview.Observe(ctx, sets, gone) {
			if slices.Contains(keys, k) {
				again[k] = true
				continue
			}
			if !f.started {
				f.later = append(f.later, k)
				continue
			}
			if f.sent[k] != (releases.Release{}) {
				keys, again[k] = append(keys[:len(keys):len(keys)], k), true
				for _, row := range f.watch.Rows([]releases.Key{k}) {
					stored[k] = row
				}
			}
		}
	}
	changes := make([]resource.SourceChange, 0, len(keys))
	for _, k := range keys {
		row, ok := stored[k]
		before, had := f.sent[k]
		if ok && had && row.Release == before && record && !again[k] && f.format != detailFormat.ID {
			continue
		}
		var answer resource.Record
		if ok {
			var err error
			// A record settles before Next names it, and Next answers at once for what runs of it. The row can be a new one
			// by then, and this reader is told of it only once.
			answer, err = f.answer(ctx, k, row, record || row.Release != before)
			if apierrors.IsNotFound(err) {
				ok, err = false, nil
			}
			if err != nil {
				return nil, err
			}
			if ok && answer.Body.Kind == "" {
				continue // The live state is what it was.
			}
		}
		switch {
		case ok:
			f.sent[k] = row.Release
			f.last, f.lastKey = &resource.SourceObservation{Record: resource.CompactSourceRecord(answer), Derived: answer.Derived}, k
			if f.marked != nil && k == f.markedKey {
				f.marked = f.last
			}
			changes = append(changes, resource.SourceChange{Kind: resource.SourceChangeUpsert, Observation: f.last})
		case had:
			delete(f.sent, k)
			if k == f.lastKey {
				f.last = nil
			}
			if k == f.markedKey {
				f.marked = nil
			}
			reference := f.from.reference(k)
			changes = append(changes, resource.SourceChange{Kind: resource.SourceChangeRemove, Reference: &reference})
		}
	}
	return changes, nil
}

func (f *following) answer(ctx context.Context, k releases.Key, row releases.Row, record bool) (resource.Record, error) {
	switch {
	case f.session != nil:
		live, err := f.session.Read(ctx, record)
		if errors.Is(err, releases.ErrResting) {
			return resource.Record{}, nil // The page keeps what it has, and hears since when.
		}
		if err != nil {
			return resource.Record{}, err
		}
		body := live.Object()
		if reflect.DeepEqual(body, f.body) {
			return resource.Record{}, nil
		}
		f.body, f.due = body, time.Now().Add(min(liveRest, time.Duration(sizeOf(body))*time.Second/liveBytes))
		return f.client.record(live.Row, body, liveFormat, f.from)
	case f.overview != nil:
		return f.client.row(row, f.format, f.overview.Health(k), f.from)
	case f.format == detailFormat.ID:
		return openRelease(ctx, f.client, f.format, k.Namespace, k.Name, f.from)
	}
	return f.client.row(row, f.format, nil, f.from)
}

// sizeOf is about how many bytes an answer is written with.
func sizeOf(value any) int {
	switch v := value.(type) {
	case string:
		return len(v) + 3
	case map[string]any:
		n := 2
		for name, item := range v {
			n += len(name) + 4 + sizeOf(item)
		}
		return n
	case []any:
		n := 2
		for _, item := range v {
			n += sizeOf(item) + 1
		}
		return n
	}
	return 5
}
