package kubeauth

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"net"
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

// Reachable says whether the cluster answers, by its proxy where it has one. What takes the connection may stand before a cluster that is away, as a balancer
// or a tunnel does, so the server has to say something in the handshake. It leaves then, with a transport of its own that has no credential, so no login command runs: one that runs without a network would fail, or open a browser that shows nothing.
func Reachable(ctx context.Context, config *rest.Config) bool {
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
	answers := func() {
		mu.Lock()
		defer mu.Unlock()
		answered = true
		cancel()
	}
	request = request.WithContext(httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
		TLSHandshakeStart: func() { handshakes-- },
		TLSHandshakeDone: func(_ tls.ConnectionState, err error) {
			if handshakes == 0 && fromServer(err) {
				answers()
			}
		},
		GotConn: func(httptrace.GotConnInfo) { answers() },
	}))
	trusted := trust(config)
	trusted.VerifyConnection = func(tls.ConnectionState) error {
		if handshakes > 0 {
			return nil // It is the proxy.
		}
		return errAnswered
	}
	transport := &http.Transport{
		Proxy: func(*http.Request) (*url.URL, error) { return by, nil }, DisableKeepAlives: true, TLSClientConfig: trusted,
	}
	defer transport.CloseIdleConnections()
	if response, err := transport.RoundTrip(request); err == nil {
		_ = response.Body.Close()
	}
	mu.Lock()
	defer mu.Unlock()
	return answered
}

// errAnswered ends a handshake once the certificate of the cluster is there, so that no request is sent.
var errAnswered = errors.New("it answers")

// fromServer says that a handshake ended with something that the server sent, and not with a connection that broke.
func fromServer(err error) bool {
	var refused *tls.CertificateVerificationError
	var other tls.RecordHeaderError
	var broken *net.OpError
	return errors.Is(err, errAnswered) || errors.As(err, &refused) || errors.As(err, &other) || errors.As(err, &broken) && broken.Op == "remote error"
}

// trust checks a proxy as client-go does with this connection. What the certificate of the cluster is worth does not matter here.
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
