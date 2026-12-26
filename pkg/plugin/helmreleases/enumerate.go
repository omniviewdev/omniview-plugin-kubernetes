package helmreleases

import (
	"cmp"
	"context"
	"crypto/rand"
	"strconv"
	"strings"
	"sync"
	"time"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/util/validation"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/releases"
)

func enumerateReleases(ctx context.Context, c *Client, req resource.EnumerateRequest) (resource.SourcePage, error) {
	// Normalize duplicate and reordered selections before doing any reads.
	target, key, err := resource.CanonicalReadTarget(req.Target)
	if err != nil {
		return resource.SourcePage{}, err
	}
	if opened(target.Representation) {
		return enumerateOpened(ctx, c, target)
	}
	if target.Representation == healthFormat.ID {
		c.reader.LookAgain()
	}
	var batch pendingPage
	if req.Cursor != nil {
		batch, err = c.pages.take(*req.Cursor, key)
	} else {
		// A page of one release asks how many there are. The labels say that, and one record is enough.
		batch.unread = req.PageSize == 1 && target.Representation != indexFormat.ID
		batch.rows, batch.denied, err = selectedReleases(ctx, c.reader, target, batch.unread)
		batch.target = key
		batch.total = strconv.Itoa(len(batch.rows))
	}
	if err != nil {
		return resource.SourcePage{}, err
	}
	limit := int(req.PageSize)
	if limit == 0 {
		limit = resource.MaxPageRecords
	}
	n := min(len(batch.rows), limit)
	total := batch.total
	page := resource.SourcePage{
		Records:     make([]resource.Record, n),
		Count:       resource.Count{Kind: "exact", Value: &total},
		Coverage:    resource.Coverage{Kind: "complete"},
		Consistency: resource.ConsistencyBestEffort,
	}
	if batch.denied != "" {
		page.Coverage = resource.Coverage{Kind: "partial", Reason: batch.denied}
	}
	from := origin{target.Provider, target.Authority, target.Type}
	room, err := newRoom(page)
	if err != nil {
		return resource.SourcePage{}, err
	}
	for i := range n {
		if err := ctx.Err(); err != nil {
			return resource.SourcePage{}, err
		}
		if batch.unread {
			read, err := c.reader.Get(ctx, batch.rows[i].Namespace, batch.rows[i].Name)
			switch {
			case err == nil:
				batch.rows[i] = read
			case !apierrors.IsNotFound(err): // One that went away meanwhile was there when they were counted.
				return resource.SourcePage{}, err
			}
		}
		record, err := c.row(batch.rows[i], target.Representation, unfollowed, from)
		if err != nil {
			return resource.SourcePage{}, err
		}
		fits, err := room.take(record)
		if err != nil {
			return resource.SourcePage{}, err
		}
		if !fits && i != 0 { // The facts of a release can be large. The next page starts with it.
			n, page.Records = i, page.Records[:i]
			break
		}
		page.Records[i] = record
	}
	if n < len(batch.rows) {
		clear(batch.rows[:n])
		batch.rows = batch.rows[n:]
		cursor := c.pages.save(batch)
		page.NextCursor = &cursor
	}
	return page, nil
}

// room is what one page can still carry to the host.
type room struct{ bytes, nodes, fields int }

func newRoom(page resource.SourcePage) (room, error) {
	page.Records = nil
	cursor := string(make([]byte, 64))
	page.NextCursor = &cursor
	bytes, nodes, fields, err := resource.SourcePageWireCost(page)
	return room{bytes, nodes, fields}, err
}

func (r *room) take(record resource.Record) (bool, error) {
	bytes, nodes, fields, err := resource.SourceRecordWireCost(record)
	if err != nil {
		return false, err
	}
	r.bytes, r.nodes, r.fields = r.bytes+bytes, r.nodes+nodes, r.fields+fields
	return resource.SourcePageResponseWireSize(r.bytes) <= resource.MaxMessageBytes && r.nodes <= resource.MaxValueNodes && r.fields <= resource.MaxWireFields, nil
}

// The formats of one release read a whole history or live objects, so they are never a way to list releases.
func enumerateOpened(ctx context.Context, c *Client, target resource.ReadTarget) (resource.SourcePage, error) {
	scopes, err := scopesOf(target.Scope)
	if err != nil {
		return resource.SourcePage{}, err
	}
	k, err := oneRelease(scopes)
	if err != nil {
		return resource.SourcePage{}, err
	}
	c.reader.Touch(k.Namespace, k.Name, interestIn(target.Representation))
	page := resource.SourcePage{
		Records:     []resource.Record{},
		Coverage:    resource.Coverage{Kind: "complete"},
		Consistency: resource.ConsistencyBestEffort,
	}
	record, err := openRelease(ctx, c, target.Representation, k.Namespace, k.Name, origin{target.Provider, target.Authority, target.Type})
	switch {
	case err == nil:
		page.Records = append(page.Records, record)
	case !apierrors.IsNotFound(err): // No match in a query, not a failed point read.
		return resource.SourcePage{}, err
	}
	total := strconv.Itoa(len(page.Records))
	page.Count = resource.Count{Kind: "exact", Value: &total}
	return page, nil
}

func oneRelease(scopes []releases.Scope) (releases.Key, error) {
	if len(scopes) != 1 || scopes[0].Namespace == "" || len(scopes[0].Names) != 1 {
		return releases.Key{}, resource.NewError("INVALID_REQUEST", "Choose one namespace and one release.")
	}
	return releases.Key{Namespace: scopes[0].Namespace, Name: scopes[0].Names[0]}, nil
}

// scopesOf answers one read of storage for each namespace, and none for an empty selection:
// an empty oneOf must not become an all-namespace read.
func scopesOf(scope resource.QueryScope) ([]releases.Scope, error) {
	var namespaces, names []string
	for _, constraint := range scope {
		if constraint.Match == resource.ScopeAny {
			continue
		}
		values := *constraint.Values
		if len(values) == 0 {
			return nil, nil
		}
		switch constraint.Dimension {
		case "namespace":
			namespaces = values
		case "name":
			names = values
		}
	}
	for _, namespace := range namespaces {
		if len(validation.IsDNS1123Label(namespace)) != 0 {
			return nil, resource.NewError("INVALID_REQUEST", "Choose a valid namespace.")
		}
	}
	for _, name := range names {
		if len(validation.IsDNS1123Subdomain(name)) != 0 {
			return nil, resource.NewError("INVALID_REQUEST", "Choose a valid release name.")
		}
	}
	if len(namespaces) == 0 {
		return []releases.Scope{{Names: names}}, nil // Every namespace, in one read.
	}
	scopes := make([]releases.Scope, len(namespaces))
	for i, namespace := range namespaces {
		scopes[i] = releases.Scope{Namespace: namespace, Names: names}
	}
	return scopes, nil
}

// selectedReleases also says what could not be read: namespaces that refused when others answered, or one of the
// two storages.
func selectedReleases(ctx context.Context, reader *releases.Stores, target resource.ReadTarget, unread bool) (rows []releases.Row, denied string, err error) {
	scopes, err := scopesOf(target.Scope)
	if err != nil {
		return nil, "", err
	}
	list := reader.List
	if unread || target.Representation == indexFormat.ID {
		list = reader.Index
	}
	var refused []string
	var missed string
	for _, scope := range scopes {
		items, unseen, err := list(ctx, scope)
		if apierrors.IsForbidden(err) && len(refused) < len(scopes)-1 {
			refused = append(refused, scope.Namespace)
			continue
		}
		if err != nil {
			return nil, "", err
		}
		rows, missed = append(rows, items...), cmp.Or(missed, unseen)
	}
	if len(refused) != 0 {
		denied = reader.Refused(refused, len(scopes))
	}
	return rows, strings.TrimSpace(denied + " " + missed), nil
}

// Keep only the unserved projections, never a stored record. One-use cursors belong
// to a single client generation and exact target, including host authority.
// This avoids listing the storage again for each SDK page.
type pendingPage struct {
	target, total, denied string
	rows                  []releases.Row
	expires               time.Time
	// unread says that the rows come from labels, and that each is read when its page is asked for.
	unread bool
}

type continuations struct {
	mu      sync.Mutex
	pending map[string]pendingPage
}

func (c *continuations) take(cursor, target string) (pendingPage, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	page, ok := c.pending[cursor]
	if !ok || page.target != target || time.Now().After(page.expires) {
		return pendingPage{}, resource.NewError("CONTINUATION_EXPIRED", "Refresh the Helm release list.")
	}
	delete(c.pending, cursor)
	return page, nil
}

func (c *continuations) save(page pendingPage) string {
	const maxPending = 8
	cursor := rand.Text()
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.pending == nil {
		c.pending = make(map[string]pendingPage)
	}
	now := time.Now()
	var oldest string
	for key, p := range c.pending {
		if now.After(p.expires) {
			delete(c.pending, key)
		} else if oldest == "" || p.expires.Before(c.pending[oldest].expires) {
			oldest = key
		}
	}
	if len(c.pending) >= maxPending {
		delete(c.pending, oldest)
	}
	page.expires = now.Add(time.Minute)
	c.pending[cursor] = page
	return cursor
}
