package helmreleases

import (
	"context"
	"crypto/rand"
	"errors"
	"slices"
	"sync"
	"time"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"go.opentelemetry.io/otel/trace"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/releases"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/limit"
)

const (
	lendAction   = "helm.release.lend"
	besideAction = "helm.release.compare-with"

	lentFor = 10 * time.Minute
	// maxLent is for each connection that lends, so that none takes the tickets of another one.
	maxLent = 8
	// together is how many comparisons hold their two records at a time, in the whole plugin.
	together = 2
)

// loan lets one release of one connection read one stored revision through another connection. It holds no content.
type loan struct {
	ticket string
	what   releases.One
	owner  *Client
	// from is the connection that lends.
	from string
	// to is the one release, in the one connection, that may use it. Without a release it is for a new one there.
	to      borrower
	expires limit.Limit
}

type borrower struct {
	connection string
	key        releases.Key
}

// Loans are what the connections of the plugin lend each other. An action reaches one connection, so the page asks the first
// for a ticket and hands it to the second. Whoever has a ticket was let into the first one. They live in memory alone.
type Loans struct {
	clock limit.Clock
	mu    sync.Mutex
	held  []*loan
	slots chan struct{}
}

func NewLoans() *Loans { return &Loans{slots: make(chan struct{}, together)} }

func (l *Loans) lend(what releases.One, owner *Client, from string, to borrower) string {
	it := &loan{ticket: rand.Text(), what: what, owner: owner, from: from, to: to, expires: l.clock.For(lentFor)}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.held = slices.DeleteFunc(l.held, func(other *loan) bool { return other.expires.Over() })
	mine, oldest := 0, -1
	for i, other := range l.held {
		if other.from == from {
			if mine++; oldest < 0 {
				oldest = i
			}
		}
	}
	if mine == maxLent {
		l.held = slices.Delete(l.held, oldest, oldest+1)
	}
	l.held = append(l.held, it)
	return it.ticket
}

func (l *Loans) of(ticket string, to borrower) (*loan, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, it := range l.held {
		if it.ticket == ticket && it.to == to && !it.expires.Over() {
			return it, nil
		}
	}
	// It does not say which: a wrong ticket and an old one are the same to whoever asks.
	return nil, errLoan
}

var errLoan = resource.NewError("CONFLICT", "The other release was read too long ago, or its connection was closed. Compare again.")

// Forget ends what a client lent, and what was lent to its connection: the next opening can have another login.
func (l *Loans) Forget(c *Client, connection string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.held = slices.DeleteFunc(l.held, func(it *loan) bool { return it.owner == c || it.to.connection == connection })
}

func besideDescriptors() []sdkaction.Descriptor {
	never := false
	text := func(description string) sdkaction.SchemaProperty {
		return sdkaction.SchemaProperty{Type: sdkaction.SchemaString, Description: description}
	}
	read := func(id string, order int32, label, description string, required []string, properties map[string]sdkaction.SchemaProperty) sdkaction.Descriptor {
		return sdkaction.Descriptor{
			ID: id, Group: "inspection", Order: order, Label: label, Description: description,
			Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectRead, DeadlineSeconds: 60,
			Presentation: &sdkaction.Presentation{Agent: &never, Palette: &never},
			ParamsSchema: sdkaction.Schema{Properties: properties, Required: required, AdditionalProperties: &never}.Ptr(),
		}
	}
	return []sdkaction.Descriptor{
		read(lendAction, 190, "Lend a revision", "Let one other release be compared with the deployed revision of this one, or a new one be made after it, for ten minutes. Answers a ticket and nothing of the release.",
			[]string{"connection"}, map[string]sdkaction.SchemaProperty{
				"connection": text("The connection of the other release."), "namespace": text("Its namespace. Left out for a new release."), "name": text("Its name. Left out for a new release."),
			}),
		read(besideAction, 200, "Compare with another release", "Compare the deployed revision with that of another release, field by field. Values that can be secret are hidden.",
			[]string{"ticket"}, map[string]sdkaction.SchemaProperty{"ticket": text("What the other release answered when it was asked to lend.")}),
	}
}

func (c *Client) lend(ctx context.Context, connection string, k releases.Key, input map[string]resource.Value) (map[string]any, error) {
	to := borrower{input["connection"].String, releases.Key{Namespace: input["namespace"].String, Name: input["name"].String}}
	// Without a release the ticket is for a new one, which has no name yet: see copyOf.
	if to.connection == "" || (to.key.Namespace == "") != (to.key.Name == "") {
		return nil, resource.NewError("INVALID_INPUT", "Choose the other release.")
	}
	what, err := c.reader.Running(ctx, k)
	if err != nil {
		return nil, err
	}
	return map[string]any{"ticket": c.loans.lend(what, c, connection, to)}, nil
}

func (c *Client) compareWith(ctx context.Context, connection string, k releases.Key, ticket string) (map[string]any, error) {
	var found releases.Comparison
	it, err := c.borrow(ctx, borrower{connection, k}, ticket, func(theirs, own context.Context, one releases.One) error {
		running, err := c.reader.Running(own, k)
		if err == nil {
			found, err = releases.Beside(theirs, own, one, running)
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	answer := found.Object()
	delete(answer, "notesDiffer") // Notes name the release and its hosts.
	answer["ownNames"] = found.Own.Answer()
	answer["with"] = map[string]any{"namespace": it.what.Key.Namespace, "name": it.what.Key.Name}
	return answer, nil
}

// borrow reads through the connection that lent a revision, and holds it until the answer is made. theirs is the context of that
// connection, and own that of this one. Both end when either is closed.
func (c *Client) borrow(ctx context.Context, to borrower, ticket string, read func(theirs, own context.Context, one releases.One) error) (*loan, error) {
	it, err := c.loans.of(ticket, to)
	if err != nil {
		return nil, err
	}
	select {
	case c.loans.slots <- struct{}{}:
		defer func() { <-c.loans.slots }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	// The context of an action belongs to its own connection, and the other one takes none that does.
	theirs, cancel := context.WithCancel(trace.ContextWithSpan(context.Background(), trace.SpanFromContext(ctx)))
	defer cancel()
	defer context.AfterFunc(ctx, cancel)()
	own, end := context.WithCancel(ctx)
	defer end()
	var ours error
	err = it.owner.from.Lease(theirs, func(theirs context.Context) error {
		defer context.AfterFunc(theirs, end)()
		err := read(theirs, own, it.what)
		if theirs.Err() == nil {
			ours = err
		}
		return err
	})
	var other *releases.OtherError
	switch {
	case err == nil:
		return it, nil
	case ctx.Err() != nil:
		return nil, ctx.Err()
	case errors.As(ours, &other):
		return nil, ofOther(it.what.Key, other.Err)
	case ours != nil:
		return nil, ours
	}
	return nil, errLoan // The connection ended, or it is another one now.
}

// ofOther says why the first release was not read. The action is one of the second connection, so a refusal of the first one must
// not look like its own.
func ofOther(k releases.Key, err error) error {
	why := "could not be read"
	switch code := resource.ErrorCode(classify(err)); code {
	case "FORBIDDEN":
		why = "may not be read with the login of its cluster"
	case "UNAUTHORIZED":
		why = "was not read: its cluster needs a new login"
	case "NOT_FOUND":
		return resource.NewError("CONFLICT", "Release "+k.Name+" in "+k.Namespace+" or its revision is not stored any more. Compare again.")
	case "CANCELLED", "RESET_REQUIRED":
		return errLoan
	}
	if errors.Is(err, context.Canceled) {
		return errLoan
	}
	return resource.NewError("UNAVAILABLE", "Release "+k.Name+" in "+k.Namespace+" "+why+".")
}
