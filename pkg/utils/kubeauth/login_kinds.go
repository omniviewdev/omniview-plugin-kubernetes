package kubeauth

import (
	"context"
	"crypto/tls"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"sync"

	"k8s.io/client-go/plugin/pkg/client/auth/exec"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/transport"
)

// execLogin is the login of a configuration that names a program. client-go runs it, one at a time, and holds what it answered for every client that names the
// same one. A certificate that it answered is in the connections of base.
func execLogin(config *rest.Config) (*login, error) {
	bare := rest.CopyConfig(config)
	bare.ExecProvider = nil
	to, err := bare.TransportConfig()
	if err != nil {
		return nil, err
	}
	provider := config.ExecProvider
	cluster, err := rest.ConfigToExecCluster(config)
	if err != nil {
		return nil, err
	}
	if !provider.ProvideClusterInfo {
		cluster = nil
	}
	program, err := exec.GetAuthenticator(provider, cluster)
	if err != nil {
		return nil, err
	}
	wraps := to.WrapTransport
	to.WrapTransport = nil
	if err := program.UpdateTransportConfig(to); err != nil {
		return nil, err
	}
	signs := to.WrapTransport
	if signs == nil || to.TLS.GetCertHolder == nil {
		return nil, errNoProgram
	}
	to.WrapTransport = wraps
	base, err := transport.New(to)
	if err != nil {
		return nil, err
	}
	server, err := serverOf(config)
	if err != nil {
		return nil, err
	}
	held := programOf(program)
	certificate := func() *tls.Certificate {
		held, _ := to.TLS.GetCertHolder.GetCert()
		return held
	}
	// client-go signs a request that is not sent: that has the program run where no login lasts, and once more where the answer is a 401.
	sign := func(anew bool) (header string, ran bool, err error) {
		request, err := http.NewRequest(http.MethodGet, server.String(), nil)
		if err != nil {
			return "", false, err
		}
		response, err := signs(answering(func(request *http.Request) *http.Response {
			header = request.Header.Get("Authorization")
			code := http.StatusOK
			by := programLogin{header: header}
			if header == "" {
				by.certificate = certificate()
			}
			if by != held.login {
				held.login, ran = by, true // It ran for this one.
			} else if anew {
				code = http.StatusUnauthorized // It runs after this.
			}
			return &http.Response{StatusCode: code, Body: http.NoBody, Request: request}
		})).RoundTrip(request)
		if err == nil {
			_ = response.Body.Close()
		}
		return header, ran, err
	}
	return &login{
		ready: func() (string, bool, error) {
			held.mu.Lock()
			defer held.mu.Unlock()
			return sign(false)
		},
		renew: func() (string, error) {
			held.mu.Lock()
			defer held.mu.Unlock()
			header, ran, err := sign(true)
			if !ran && err == nil {
				header, _, err = sign(false)
			}
			return header, err
		},
		base:   base,
		server: server,
		reach:  reachOf(config),
	}, nil
}

// programLogin is a login that a program made.
type programLogin struct {
	header      string
	certificate *tls.Certificate
}

// loginProgram is what is known of a program whose logins client-go holds: the last one of them.
type loginProgram struct {
	mu    sync.Mutex
	login programLogin
}

// loginPrograms has one for each that client-go has, which keeps them for good too.
var loginPrograms sync.Map

func programOf(program *exec.Authenticator) *loginProgram {
	held, _ := loginPrograms.LoadOrStore(program, new(loginProgram))
	return held.(*loginProgram)
}

func reachOf(config *rest.Config) func(context.Context) bool {
	return func(ctx context.Context) bool { return Reachable(ctx, config) }
}

// errNoProgram is a configuration that has another login beside its program, which client-go then does not run.
var errNoProgram = errors.New("the login program is not used")

type answering func(*http.Request) *http.Response

func (a answering) RoundTrip(request *http.Request) (*http.Response, error) { return a(request), nil }

// eksLogin is the login that is signed here and runs no program of the kubeconfig. The profile of the person may name one.
func eksLogin(config *rest.Config, tokens *eksAuthTransport, base http.RoundTripper) (*login, error) {
	server, err := serverOf(config)
	if err != nil {
		return nil, err
	}
	ready := func() (string, bool, error) {
		ran, err := tokens.ready()
		return "", ran, err
	}
	renew := func() (string, error) {
		tokens.expire()
		_, err := tokens.ready()
		return "", err
	}
	return &login{ready: ready, renew: renew, base: base, server: server, reach: reachOf(config)}, nil
}

// keptLogin is a login that is in the kubeconfig: a token, a password or a certificate.
func keptLogin(config *rest.Config) (*login, error) {
	base, err := rest.TransportFor(config)
	if err != nil {
		return nil, err
	}
	server, err := serverOf(config)
	if err != nil {
		return nil, err
	}
	return &login{base: base, server: server, reach: reachOf(config)}, nil
}

// serverOf is where the API server is, with the path that comes before those of its APIs.
func serverOf(config *rest.Config) (*url.URL, error) {
	server, _, err := rest.DefaultServerUrlFor(config)
	if err != nil {
		return nil, err
	}
	return &url.URL{Scheme: server.Scheme, Host: server.Host, Path: strings.TrimSuffix(server.Path, "/")}, nil
}
