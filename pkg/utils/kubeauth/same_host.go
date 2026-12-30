package kubeauth

import (
	"cmp"
	"net/http"
	"net/url"
	"strings"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// RedirectNotFollowed is what a person reads of a cluster that redirects to another address.
const RedirectNotFollowed = "The cluster redirects to another address, which is not followed. Check the server address in the kubeconfig."

// ErrRedirectNotFollowed is a redirect to another address: another scheme, host or port.
var ErrRedirectNotFollowed error = resourcev2.NewError("UNAVAILABLE", RedirectNotFollowed)

// sameHost is the transport of every client of a connection: it follows no redirect to another address. One within the address is followed as client-go does.
func sameHost(base http.RoundTripper) http.RoundTripper { return sameHostTransport{base} }

type sameHostTransport struct{ base http.RoundTripper }

// WrappedRoundTripper lets client-go utilities reach the underlying transport.
func (t sameHostTransport) WrappedRoundTripper() http.RoundTripper { return t.base }

// CloseIdleConnections closes idle connections on the wrapped transport.
func (t sameHostTransport) CloseIdleConnections() {
	if c, ok := t.base.(interface{ CloseIdleConnections() }); ok {
		c.CloseIdleConnections()
	}
}

func (t sameHostTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	// net/http sets Response on a request that a redirect made, and on no other.
	if from := request.Response; from != nil && (from.Request == nil || origin(from.Request.URL) != origin(request.URL)) {
		if request.Body != nil {
			_ = request.Body.Close()
		}
		return nil, ErrRedirectNotFollowed
	}
	return t.base.RoundTrip(request)
}

// origin is the scheme, the host and the port of a URL.
func origin(u *url.URL) string {
	port := map[string]string{"https": "443", "http": "80"}[u.Scheme]
	return u.Scheme + "://" + strings.ToLower(u.Hostname()) + ":" + cmp.Or(u.Port(), port)
}
