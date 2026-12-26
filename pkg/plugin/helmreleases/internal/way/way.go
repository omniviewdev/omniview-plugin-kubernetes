// Package way is how the module reaches a cluster to change releases: Looking for plans, and Changing for what a person
// started. Nobody outside of this package can make one out of the other, or reach the transport under Looking. So a
// plan that would write does not compile, or its request is refused here.
package way

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"k8s.io/client-go/rest"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
)

// ErrWrites is the answer to a request that would change something, or run something, on the way of a plan.
var ErrWrites = errors.New("a plan sends no request that changes the cluster")

var errNoWay = sdk.NewError("UNAVAILABLE", "The connection has no transport to its cluster.")

// Looking can read, ask for a dry run, and ask who the login is and what it may do. The zero value reaches nothing.
type Looking struct{ way }

// Changing can send everything.
type Changing struct{ way }

type way struct {
	config    *rest.Config
	transport http.RoundTripper
	session   string
}

// Config says where the API server is. It has no login and no transport.
func (w way) Config() *rest.Config { return rest.CopyConfig(w.config) }

// Session names one opening of the connection.
func (w way) Session() string { return w.session }

// Transport is the only way to the cluster, and has the login.
func (w way) Transport() http.RoundTripper { return w.transport }

// Looking is the same connection for a plan.
func (c Changing) Looking() Looking {
	c.transport = &looks{c.transport}
	return Looking(c)
}

// Look calls f with what a plan may use, and keeps the connection until f returns or ctx ends.
func Look(ctx context.Context, from host.Operator, f func(context.Context, Looking) error) error {
	return lease(ctx, from, func(ctx context.Context, all Changing) error { return f(ctx, all.Looking()) })
}

// Hearing is the same way, and tells heard the head of each answer. Requests run side by side.
func (l Looking) Hearing(heard func(http.Header)) Looking {
	l.transport = &hears{l.transport, heard}
	return l
}

type hears struct {
	base  http.RoundTripper
	heard func(http.Header)
}

func (h *hears) RoundTrip(req *http.Request) (*http.Response, error) {
	answer, err := h.base.RoundTrip(req)
	if err == nil {
		h.heard(answer.Header)
	}
	return answer, err
}

// Change calls f with the way that writes. Only what a person started and confirmed may ask for it.
func Change(ctx context.Context, from host.Operator, f func(context.Context, Changing) error) error {
	return lease(ctx, from, f)
}

func lease(ctx context.Context, from host.Operator, f func(context.Context, Changing) error) error {
	var failed error
	if err := from.Operate(ctx, func(leased context.Context, access host.Access) {
		if access.Config == nil || access.Client == nil || access.Client.Transport == nil {
			failed = errNoWay // Never the default transport: it has no login, and nobody looks at what it sends.
			return
		}
		config := rest.AnonymousClientConfig(access.Config)
		config.TLSClientConfig, config.Transport, config.WrapTransport = rest.TLSClientConfig{}, nil, nil
		// The limit of the connection is shared with every page that reads. A wait for it would come between the last look
		// at the release and the write. What runs here sends a few requests at a time.
		config.QPS, config.RateLimiter = -1, nil
		failed = f(leased, Changing{way{config, access.Client.Transport, access.Session}})
	}); err != nil {
		return err
	}
	return failed
}

// looks is the transport of a plan.
type looks struct{ base http.RoundTripper }

func (l *looks) RoundTrip(req *http.Request) (*http.Response, error) {
	harmless, err := harmless(req)
	if err != nil || !harmless {
		if req.Body != nil {
			_ = req.Body.Close()
		}
		if err == nil {
			err = ErrWrites
		}
		return nil, err
	}
	return l.base.RoundTrip(req)
}

// harmless says that the API server keeps nothing of a request. A dry run has to say so itself: nothing is added here.
func harmless(req *http.Request) (bool, error) {
	if reaches(req.URL.Path) || req.Header.Get("Upgrade") != "" {
		return false, nil // Even a GET can run something there.
	}
	switch req.Method {
	case http.MethodGet, http.MethodHead:
		return true, nil
	case http.MethodPost:
		for _, question := range []string{"/apis/authentication.k8s.io/v1/selfsubjectreviews", "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews"} {
			if strings.HasSuffix(req.URL.Path, question) {
				return true, nil
			}
		}
	case http.MethodPut, http.MethodPatch:
	case http.MethodDelete:
		// The options in the body are the ones that count, and those of the address do not then.
		if req.Body == nil {
			return false, nil
		}
		body, err := io.ReadAll(req.Body)
		_ = req.Body.Close()
		if err != nil {
			return false, err
		}
		req.Body = io.NopCloser(bytes.NewReader(body))
		var options struct {
			DryRun []string `json:"dryRun"`
		}
		return json.Unmarshal(body, &options) == nil && slices.Equal(options.DryRun, all), nil
	default:
		return false, nil
	}
	return slices.Equal(req.URL.Query()["dryRun"], all), nil
}

var all = []string{"All"}

// reaches says that a path leads through the API server into a Pod, a Service or a node.
func reaches(path string) bool {
	_, rest, core := strings.Cut(path, "/api/v1/")
	if !core {
		return false
	}
	parts := strings.Split(rest, "/")
	if parts[0] == "namespaces" && len(parts) > 3 {
		parts = parts[2:]
	}
	return len(parts) > 2 && slices.Contains([]string{"pods", "services", "nodes"}, parts[0]) && slices.Contains([]string{"exec", "attach", "portforward", "proxy"}, parts[2])
}
