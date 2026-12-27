package helmsources

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	neturl "net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"helm.sh/helm/v3/pkg/cli"
	"helm.sh/helm/v3/pkg/helmpath"
	"helm.sh/helm/v3/pkg/registry"
	"helm.sh/helm/v3/pkg/repo"
	"oras.land/oras-go/v2/registry/remote"
	"oras.land/oras-go/v2/registry/remote/auth"
	"oras.land/oras-go/v2/registry/remote/errcode"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/writeoutcome"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// Why a source gave nothing. A page has a short label for each. No text of a server and no address is ever a cause.
const (
	causeLogin       = "login"
	causeRefused     = "refused"
	causeHelper      = "helper"
	causeCertificate = "certificate"
	causeOwnFiles    = "clientCertificate"
	causeTimeout     = "timeout"
	causeUnreachable = "unreachable"
	causePrivate     = "private"
	causeLinkLocal   = "linkLocal"
	causeRedirect    = "redirect"
	causeNotFound    = "notFound"
	causeNotSource   = "notSource"
	causeTooLarge    = "tooLarge"
	causeServer      = "server"
	causeFiles       = "files"
	causeStopped     = "stopped"
	causePlain       = "plain"  // A login would be needed, and there is no encryption.
	causeOpen        = "open"   // A login was typed, and the server asks for none.
	causeReader      = "reader" // The process that reads an index did not run.
	causeBrowser     = "browser"
	causeElsewhere   = "elsewhere" // It led to another server, and that one wants a login.
)

const (
	askTime      = 90 * time.Second
	countTime    = 20 * time.Second
	greetTime    = 2 * time.Second
	maxManifest  = 4 << 20
	maxNames     = 2000
	maxLookedAt  = 50
	lookedAtOnce = 4
)

var (
	errTooLarge  = errors.New("the index is too large")
	errNotSource = errors.New("this is no index")
	errFiles     = errors.New("the cache of Helm cannot be written")
	errPlain     = errors.New("a registry leads from https to http")
	errClear     = errors.New("a login is not sent without encryption")
	errElsewhere = errors.New("another server answered a login")
	errReader    = errors.New("the index was not read")
	errBrowser   = errors.New("the server shows a page to log in")
)

// status is an answer that is no success.
type status struct{ code int }

func (s status) Error() string { return fmt.Sprintf("the server answered %d", s.code) }

// causeOf says why a request failed. used: a login went with it.
func (m *Manager) causeOf(ctx context.Context, err error, used bool) string {
	var (
		answer     status
		response   *errcode.ErrorResponse
		verify     *tls.CertificateVerificationError
		authority  x509.UnknownAuthorityError
		hostname   x509.HostnameError
		invalid    x509.CertificateInvalidError
		header     tls.RecordHeaderError
		classified *resource.ResourceOperationError
	)
	if errors.As(err, &response) {
		answer.code = response.StatusCode
	}
	switch {
	case errors.Is(ctx.Err(), context.Canceled):
		return causeStopped
	case m.options.Refusal != nil && m.options.Refusal(err) != "":
		return m.options.Refusal(err)
	case errors.Is(err, errPlain), errors.Is(err, errElsewhere):
		return causeRedirect
	case errors.Is(err, errClear):
		return causePlain
	case errors.Is(err, errReader):
		return causeReader
	case errors.Is(err, errBrowser):
		return causeBrowser
	case errors.Is(err, errTooLarge):
		return causeTooLarge
	case errors.Is(err, errNotSource):
		return causeNotSource
	case errors.Is(err, errFiles):
		return causeFiles
	case errors.Is(err, errHelper):
		return causeHelper
	case answer.code != 0 || errors.As(err, &answer):
		switch {
		case answer.code == http.StatusUnauthorized && !used:
			return causeLogin
		case answer.code == http.StatusUnauthorized || answer.code == http.StatusForbidden:
			return causeRefused
		case answer.code == http.StatusNotFound:
			return causeNotFound
		}
		return causeServer
	case errors.Is(err, context.DeadlineExceeded), ctx.Err() != nil:
		return causeTimeout
	case errors.As(err, &verify), errors.As(err, &authority), errors.As(err, &hostname), errors.As(err, &invalid), errors.As(err, &header):
		return causeCertificate
	case errors.As(err, &classified) && classified.Code == "UNAUTHORIZED": // A file of the certificates of this source.
		return causeOwnFiles
	}
	var timeout interface{ Timeout() bool }
	if errors.As(err, &timeout) && timeout.Timeout() {
		return causeTimeout
	}
	return causeUnreachable
}

// answer is what a source said.
type answer struct {
	cause  string
	charts *int
	// used says that a login went with the request, and open that the server asked for none.
	used, open bool
	// unsure says that the registry gave nothing without a login, as those do that have public charts too.
	unsure bool
	// itself says whether the address of a registry is that of one chart in it. Nil: nobody could look.
	itself *bool
	// from is where the answer came from, after every redirect.
	from *neturl.URL
	// place puts the index that was fetched where Helm has it.
	place   func() error
	discard func()
}

func (a *answer) end() {
	if a.discard != nil {
		a.discard()
		a.discard = nil
	}
}

// at is the other server that wants a login, to show, or nothing.
func (a *answer) at() string {
	if a.cause != causeElsewhere {
		return ""
	}
	return PublicAddress(aroundPackage(a.from, a.from))
}

// ask asks a source with a login, or with the one that Helm would take when given is empty.
func (m *Manager) ask(ctx context.Context, source configured, given auth.Credential) *answer {
	ctx, cancel := context.WithTimeout(ctx, askTime)
	defer cancel()
	if source.kind == registryKind {
		return m.askRegistry(ctx, source, given)
	}
	return m.askRepository(ctx, source, given)
}

func (m *Manager) client(source configured) (*http.Client, *neturl.URL, error) {
	address, err := neturl.Parse(source.entry.URL)
	if err != nil {
		return nil, nil, errNotSource
	}
	if address.Scheme == registry.OCIScheme {
		address.Scheme = "https"
		if source.plainHTTP {
			address.Scheme = "http"
		}
	}
	chosen := address
	if source.stranger {
		chosen = new(neturl.URL)
	}
	client, err := m.options.Client(&source.entry, chosen)
	return client, address, err
}

func (m *Manager) askRepository(ctx context.Context, source configured, given auth.Credential) *answer {
	client, home, err := m.client(source)
	if err != nil {
		return &answer{cause: m.causeOf(ctx, err, false)}
	}
	defer client.CloseIdleConnections()
	home.User = nil
	if given == auth.EmptyCredential {
		given.Username, given.Password = loginOf(source.entry)
		return m.fetchIndex(ctx, source, client, home, given)
	}
	// A typed login counts as tried only when the server gives no index without it.
	first := m.fetchIndex(ctx, source, client, home, auth.EmptyCredential)
	switch first.cause {
	case "":
		first.open = true
		return first
	case causeLogin, causeRefused, causeBrowser, causeNotSource, causeNotFound:
		first.end()
	default:
		return first
	}
	out := m.fetchIndex(ctx, source, client, home, given)
	if out.cause == causeRefused && out.from != nil && !sameOrigin(home, out.from) {
		out.cause = causeElsewhere // The login did not go there, so nobody refused it.
	}
	if out.cause == "" && !Within(home, out.from) {
		out.end()
		out.cause, out.place = causeRedirect, nil // Another server answered, and it did not see the login.
	}
	return out
}

// fetchIndex fetches the index once.
func (m *Manager) fetchIndex(ctx context.Context, source configured, client *http.Client, home *neturl.URL, given auth.Credential) *answer {
	out := &answer{used: given.Username != "" && given.Password != ""}
	fail := func(err error) *answer {
		out.end()
		out.cause, out.place = m.causeOf(ctx, err, out.used), nil
		return out
	}
	address, err := repo.ResolveReferenceURL(home.String(), "index.yaml")
	if err != nil {
		return fail(errNotSource)
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
	if err != nil {
		return fail(errNotSource)
	}
	if out.used {
		request.SetBasicAuth(given.Username, given.Password)
	}
	response, err := client.Do(request)
	if err != nil {
		return fail(err)
	}
	defer func() { _ = response.Body.Close() }()
	out.from = response.Request.URL
	if response.StatusCode != http.StatusOK {
		return fail(status{response.StatusCode})
	}
	cache := cli.New().RepositoryCache
	if os.MkdirAll(cache, 0o755) != nil {
		return fail(errFiles)
	}
	// It is read back before it takes the place of the last one, so an index that fails leaves the last one there.
	folder, err := os.MkdirTemp(cache, ".refresh-")
	if err != nil {
		return fail(errFiles)
	}
	out.discard = func() { _ = os.RemoveAll(folder) }
	staged := filepath.Join(folder, "index.yaml")
	file, err := os.OpenFile(staged, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0o644) //nolint:gosec // In our own new folder.
	if err != nil {
		return fail(errFiles)
	}
	size, err := io.Copy(file, io.LimitReader(response.Body, m.options.MaxIndex+1))
	if closed := file.Close(); err == nil && closed != nil {
		err = errFiles
	}
	if err != nil {
		return fail(err)
	}
	if size > m.options.MaxIndex {
		return fail(errTooLarge)
	}
	names, err := m.readIndex(ctx, staged)
	if errors.Is(err, errNotSource) && isLoginPage(staged, out.from.String() != address) {
		err = errBrowser
	}
	if err != nil {
		return fail(err)
	}
	total := len(names)
	out.charts = &total
	out.place = func() error {
		var list bytes.Buffer
		for _, name := range names {
			list.WriteString(name + "\n")
		}
		charts := filepath.Join(folder, "charts.txt")
		if err := os.WriteFile(charts, list.Bytes(), 0o644); err != nil { //nolint:gosec // As Helm does: it holds names only.
			return errFiles
		}
		to, ok := cacheFiles(source.entry.Name)
		if !ok || os.Rename(charts, to.charts) != nil {
			return errFiles
		}
		writeoutcome.Elsewhere()
		if os.Rename(staged, to.index) != nil {
			return errFiles
		}
		return nil
	}
	return out
}

var passwordField = regexp.MustCompile(`type\s*=\s*["']?password`)

// isLoginPage says that a server gave a page in place of the index: one that it led to, or one that asks for a password.
func isLoginPage(path string, led bool) bool {
	file, err := os.Open(path) //nolint:gosec // What was fetched just now.
	if err != nil {
		return false
	}
	defer func() { _ = file.Close() }()
	data, err := io.ReadAll(io.LimitReader(file, 256<<10))
	if err != nil {
		return false
	}
	text := bytes.ToLower(bytes.TrimSpace(data))
	page := bytes.HasPrefix(text, []byte("<!doctype html")) || bytes.HasPrefix(text, []byte("<html"))
	return page && (led || passwordField.Match(text))
}

// readIndex has a process of its own read one index at a time, because it takes many times its size in memory.
func (m *Manager) readIndex(ctx context.Context, path string) ([]string, error) {
	select {
	case m.reading <- struct{}{}:
		defer func() { <-m.reading }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	names, err := helmreleases.ReadIndexNames(ctx, path)
	switch {
	case err == nil:
		return names, nil
	case ctx.Err() != nil:
		return nil, ctx.Err()
	case errors.Is(err, helmreleases.ErrIndexLimit):
		return nil, errTooLarge
	case errors.Is(err, helmreleases.ErrNoIndex):
		return nil, errNotSource
	}
	return nil, errReader
}

type cached struct{ index, charts string }

// cacheFiles are the files that Helm has of a repository. A name that leads out of the folder has none.
func cacheFiles(name string) (cached, bool) {
	if name == "" || strings.ContainsAny(name, `/\`) {
		return cached{}, false
	}
	folder := cli.New().RepositoryCache
	return cached{filepath.Join(folder, helmpath.CacheIndexFile(name)), filepath.Join(folder, helmpath.CacheChartsFile(name))}, true
}

// loginOf is the login that Helm sends to a repository.
func loginOf(entry repo.Entry) (username, password string) {
	if entry.Username != "" || entry.Password != "" {
		return entry.Username, entry.Password
	}
	if address, err := neturl.Parse(entry.URL); err == nil && address.User != nil {
		password, _ = address.User.Password()
		return address.User.Username(), password
	}
	return "", ""
}

// keepsScheme refuses a request in the clear to a server that a registry over https names, such as the one of its
// tokens, which gets the login.
type keepsScheme struct{ http.RoundTripper }

// KeepScheme is for a registry over https.
func KeepScheme(base http.RoundTripper) http.RoundTripper { return keepsScheme{base} }

func (k keepsScheme) RoundTrip(request *http.Request) (*http.Response, error) {
	if request.URL.Scheme != "https" {
		if request.Body != nil {
			_ = request.Body.Close()
		}
		return nil, errPlain
	}
	return k.RoundTripper.RoundTrip(request)
}

func (m *Manager) askRegistry(ctx context.Context, source configured, given auth.Credential) *answer {
	out := new(answer)
	fail := func(err error) *answer { out.cause = m.causeOf(ctx, err, out.used); return out }
	client, address, err := m.client(source)
	if err != nil {
		return fail(err)
	}
	defer client.CloseIdleConnections()
	if !source.plainHTTP {
		client.Transport = KeepScheme(client.Transport)
	}
	server, err := remote.NewRegistry(address.Host)
	if err != nil {
		return fail(errNotSource)
	}
	server.PlainHTTP = source.plainHTTP
	server.RepositoryListPageSize = 100

	request, err := http.NewRequestWithContext(ctx, http.MethodGet, address.Scheme+"://"+server.Reference.Host()+"/v2/", nil)
	if err != nil {
		return fail(errNotSource)
	}
	response, err := client.Do(request)
	if err != nil {
		return fail(err)
	}
	_ = response.Body.Close()
	challenge, marked := strings.ToLower(response.Header.Get("WWW-Authenticate")), response.Header.Get("Docker-Distribution-Api-Version") != ""
	switch code := response.StatusCode; {
	case code == http.StatusUnauthorized && (marked || strings.HasPrefix(challenge, "bearer") || source.named && challenge != ""):
	case code == http.StatusOK && (marked || source.named):
	case code == http.StatusOK, code == http.StatusUnauthorized, code == http.StatusNotFound:
		return fail(errNotSource)
	default:
		return fail(status{code})
	}
	if !source.plainHTTP && strings.Contains(strings.ReplaceAll(challenge, " ", ""), `realm="http:`) {
		return fail(errPlain) // The server of its tokens gets the login.
	}
	closed, typed := response.StatusCode == http.StatusUnauthorized, given != auth.EmptyCredential
	if typed && !sameOrigin(address, response.Request.URL) {
		return fail(errElsewhere)
	}
	out.open = typed && !closed
	if source.inTheClear() {
		if closed {
			return fail(errClear)
		}
	} else if !typed {
		given.Username, given.Password = loginOf(source.entry)
	}
	if given == auth.EmptyCredential && !source.inTheClear() && !source.stranger {
		if given, err = loginFor(ctx, source.host()); err != nil {
			return fail(err)
		}
	}
	out.used = given != auth.EmptyCredential
	asking := &auth.Client{Client: client, Credential: auth.StaticCredential(server.Reference.Registry, given)}
	server.Client = asking
	if out.used && closed {
		// The two ways to a token, in the order of Helm.
		asking.ForceAttemptOAuth2 = true
		err := server.Ping(ctx)
		if err != nil {
			asking.ForceAttemptOAuth2 = false
			err = server.Ping(ctx)
		}
		if err != nil {
			var answered *errcode.ErrorResponse
			if errors.As(err, &answered) && answered.StatusCode >= 400 && answered.StatusCode < 500 {
				err = status{http.StatusUnauthorized}
			}
			return fail(err)
		}
	} else if closed && !strings.HasPrefix(challenge, "bearer") {
		return fail(status{http.StatusUnauthorized})
	}
	refused, clear := false, false
	if closed && !out.used {
		if refused, clear = refusesAnybody(ctx, server, source.path()); clear {
			return fail(status{http.StatusUnauthorized})
		}
	}
	out.charts, out.itself = chartsOf(ctx, server, source.path())
	out.unsure = refused && out.charts == nil
	return out
}

// refusesAnybody says whether a registry gives nothing below a path without a login, and whether that is clear: the server
// of its tokens wants to know who asks, for that very path. One that forbids it has something private there, or nothing: a
// public registry answers so too for a path that is only the beginning of its charts.
func refusesAnybody(ctx context.Context, server *remote.Registry, place string) (refused, clear bool) {
	var err error
	if held, wrong := server.Repository(ctx, place); place != "" && wrong == nil {
		err = held.Tags(ctx, "", func([]string) error { return nil })
	} else {
		err, place = server.Ping(ctx), ""
	}
	var answered *errcode.ErrorResponse
	if !errors.As(err, &answered) || answered.StatusCode != http.StatusUnauthorized && answered.StatusCode != http.StatusForbidden {
		return false, false
	}
	ofTokens := answered.URL != nil && !strings.HasPrefix(answered.URL.Path, "/v2/"+place)
	return true, place != "" && ofTokens && answered.StatusCode == http.StatusUnauthorized
}

// encrypts says whether a registry on this machine has a certificate. Nothing is sent to it but the greeting of TLS.
func encrypts(ctx context.Context, host string) bool {
	ctx, cancel := context.WithTimeout(ctx, greetTime)
	defer cancel()
	dialer := tls.Dialer{Config: &tls.Config{InsecureSkipVerify: true}} //nolint:gosec // Only whether there is one. It is verified when the registry is asked.
	if _, _, err := net.SplitHostPort(host); err != nil {
		host = net.JoinHostPort(strings.Trim(host, "[]"), "443")
	}
	connection, err := dialer.DialContext(ctx, "tcp", host)
	if err == nil {
		_ = connection.Close()
		return true
	}
	var told *net.OpError // It speaks TLS, and wants a certificate of the client.
	return errors.As(err, &told) && told.Op == "remote error"
}

// chartsOf counts the charts below a path of a registry. Many registries do not tell what they have, and what they tell
// can be images, so the number is missing unless every candidate was looked at. itself says whether the path is that of a
// chart, where that is known. There can be others below it.
func chartsOf(ctx context.Context, server *remote.Registry, place string) (_ *int, itself *bool) {
	ctx, cancel := context.WithTimeout(ctx, countTime)
	defer cancel()
	var names []string
	seen, stop := 0, errors.New("enough")
	err := server.Repositories(ctx, "", func(page []string) error {
		for _, name := range page {
			if place == "" || name == place || strings.HasPrefix(name, place+"/") {
				names = append(names, name)
			}
		}
		if seen += len(page); seen > maxNames || len(names) > maxLookedAt {
			return stop
		}
		return nil
	})
	// Some tell a stranger an empty list, and that says nothing of what is there.
	total, listed := 0, err == nil && len(names) != 0
	if !listed {
		if errors.Is(err, stop) || place == "" {
			return nil, nil
		}
		names = []string{place} // The address can be that of one chart.
	}
	var group sync.WaitGroup
	var mu sync.Mutex
	whole, places := true, make(chan struct{}, lookedAtOnce)
	for _, name := range names {
		places <- struct{}{}
		group.Go(func() {
			defer func() { <-places }()
			is, known := isChart(ctx, server, name)
			mu.Lock()
			defer mu.Unlock()
			whole = whole && known
			if known && name == place {
				itself = &is
			}
			if is {
				total++
			}
		})
	}
	group.Wait()
	if !whole || !listed && total == 0 {
		return nil, itself
	}
	return &total, itself
}

// isChart looks at one version of what a registry has under a name.
func isChart(ctx context.Context, server *remote.Registry, name string) (is, known bool) {
	held, err := server.Repository(ctx, name)
	if err != nil {
		return false, false
	}
	var tag string
	stop := errors.New("enough")
	err = held.Tags(ctx, "", func(tags []string) error {
		// Cosign keeps the signature of a chart beside it, under a tag of its own.
		if at := slices.IndexFunc(tags, func(one string) bool { return !strings.HasPrefix(one, "sha256-") }); at >= 0 {
			tag = tags[at]
			return stop
		}
		return nil
	})
	if err != nil && !errors.Is(err, stop) {
		return false, false
	}
	if tag == "" {
		return false, true
	}
	_, body, err := held.FetchReference(ctx, tag)
	if err != nil {
		return false, false
	}
	defer func() { _ = body.Close() }()
	var manifest struct {
		Config struct {
			MediaType string `json:"mediaType"`
		} `json:"config"`
	}
	if json.NewDecoder(io.LimitReader(body, maxManifest)).Decode(&manifest) != nil {
		return false, false
	}
	return manifest.Config.MediaType == registry.ConfigMediaType, true
}
