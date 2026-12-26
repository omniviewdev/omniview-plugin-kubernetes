package networker

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	utilnet "k8s.io/apimachinery/pkg/util/net"
	"k8s.io/client-go/rest"
)

const reachTimeout = 5 * time.Second

// reachPauses are the pauses between the looks for a cluster that does not answer: about five minutes in all.
var reachPauses = []time.Duration{30 * time.Second, time.Minute, time.Minute, time.Minute, time.Minute}

// reachable says whether something answers at the address of the cluster, by its proxy where it has one. It connects and leaves, with a transport of its
// own that has no credential, so no login command runs: one that runs without a network would fail, or open a browser that shows nothing.
func reachable(ctx context.Context, config *rest.Config) bool {
	host := config.Host
	if !strings.Contains(host, "://") {
		host = "https://" + host
	}
	ctx, cancel := context.WithTimeout(ctx, reachTimeout)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, host, nil)
	if err != nil {
		return false
	}
	proxy := config.Proxy
	if proxy == nil {
		proxy = utilnet.NewProxierWithNoProxyCIDR(http.ProxyFromEnvironment)
	}
	by, err := proxy(request)
	if err != nil {
		return false
	}
	// The handshake with the cluster starts once it is connected. One with the proxy comes before it.
	handshakes := 1
	if by != nil && by.Scheme == "https" {
		handshakes = 2
	}
	var answered bool
	var mu sync.Mutex
	connected := func() {
		mu.Lock()
		defer mu.Unlock()
		answered = true
		cancel()
	}
	request = request.WithContext(httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
		TLSHandshakeStart: func() {
			if handshakes--; handshakes == 0 {
				connected()
			}
		},
		GotConn: func(httptrace.GotConnInfo) { connected() },
	}))
	transport := &http.Transport{
		Proxy: func(*http.Request) (*url.URL, error) { return by, nil }, DisableKeepAlives: true, TLSClientConfig: trust(config),
	}
	defer transport.CloseIdleConnections()
	if response, err := transport.RoundTrip(request); err == nil {
		_ = response.Body.Close()
	}
	mu.Lock()
	defer mu.Unlock()
	return answered
}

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

// trust checks a proxy as client-go does with this connection. The cluster itself is not checked: the look ends before its certificate comes.
func trust(config *rest.Config) *tls.Config {
	checked := &tls.Config{MinVersion: tls.VersionTLS12, InsecureSkipVerify: config.Insecure} //nolint:gosec // The person's own setting for this cluster.
	ca := config.CAData
	if len(ca) == 0 && config.CAFile != "" {
		ca, _ = os.ReadFile(config.CAFile)
	}
	if len(ca) > 0 {
		checked.RootCAs = x509.NewCertPool()
		checked.RootCAs.AppendCertsFromPEM(ca)
	}
	return checked
}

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
