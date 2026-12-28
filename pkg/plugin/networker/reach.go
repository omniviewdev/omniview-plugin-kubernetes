package networker

import (
	"context"
	"sync"
	"time"
)

// reachPauses are the pauses between the looks for a cluster that does not answer: about five minutes in all.
var reachPauses = []time.Duration{30 * time.Second, time.Minute, time.Minute, time.Minute, time.Minute}

// loginMemory is how long a login that failed answers for the other forwards of its connection. They lose their tunnels together, and look for the cluster
// at the same pauses.
const loginMemory = 5 * time.Minute

// loginGate lets one forward of a connection ask first, when many look for their pods at once. client-go shares a login that worked, and runs the login
// command again for each request after one that failed.
type loginGate struct {
	mu     sync.Mutex
	asking map[string]chan struct{}
	failed map[string]time.Time
}

// logins is shared by the forwards of all connections.
var logins = &loginGate{mu: sync.Mutex{}, asking: map[string]chan struct{}{}, failed: map[string]time.Time{}}

// pass runs ask, which makes requests with the login of the connection, or answers errLoginFailed where that login has just failed.
func (g *loginGate) pass(ctx context.Context, connection string, now func() time.Time, ask func() error) error {
	g.mu.Lock()
	if other := g.asking[connection]; other != nil {
		g.mu.Unlock()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-other:
		}
		g.mu.Lock()
		if g.failedLocked(connection, now()) {
			g.mu.Unlock()
			return errLoginFailed
		}
		g.mu.Unlock()
		return g.told(connection, now, ask())
	}
	if g.failedLocked(connection, now()) {
		g.mu.Unlock()
		return errLoginFailed
	}
	mine := make(chan struct{})
	g.asking[connection] = mine
	g.mu.Unlock()
	defer func() {
		g.mu.Lock()
		defer g.mu.Unlock()
		delete(g.asking, connection)
		close(mine)
	}()
	return g.told(connection, now, ask())
}

func (g *loginGate) failedLocked(connection string, now time.Time) bool {
	at, failed := g.failed[connection]
	return failed && now.Sub(at) < loginMemory
}

// told keeps what an answer says of the login.
func (g *loginGate) told(connection string, now func() time.Time, err error) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	switch {
	case loginFailed(err):
		g.failed[connection] = now()
		return errLoginFailed
	case err == nil:
		delete(g.failed, connection)
	}
	return err
}

// worked forgets a login that failed, once a person started a forward with one that worked.
func (g *loginGate) worked(connection string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	delete(g.failed, connection)
}
