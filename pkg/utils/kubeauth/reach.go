package kubeauth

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

// Reachable says whether something answers at the address of the cluster, by its proxy where it has one. It connects and leaves, with a transport of its
// own that has no credential, so no login command runs: one that runs without a network would fail, or open a browser that shows nothing.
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
