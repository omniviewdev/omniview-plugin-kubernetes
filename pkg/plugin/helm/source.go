package helm

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	neturl "net/url"
	"os"
	"slices"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"helm.sh/helm/v3/pkg/cli"
	"helm.sh/helm/v3/pkg/registry"
	"helm.sh/helm/v3/pkg/repo"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
)

const (
	// maxPackageBytes is the largest package that is fetched. A release record holds 1 MiB of a chart.
	maxPackageBytes = 20 << 20
	maxProvBytes    = 1 << 20
	packageTimeout  = 2 * time.Minute
)

var errPackageTooLarge = errors.New("the answer is larger than a chart may be")

// FetchChart gets one version of a chart from a repository or a registry that the Helm client of this machine knows,
// with its logins. The package stays in memory. No error quotes a server, an address or a login.
func FetchChart(ctx context.Context, ref host.ChartRef) (host.Package, error) {
	ctx, cancel := context.WithTimeout(ctx, packageTimeout)
	defer cancel()
	file, err := loadRepoFile()
	if err != nil {
		return host.Package{}, resource.NewError("UNAVAILABLE", "The list of repositories of the Helm client cannot be read.")
	}
	if ref.Reference != "" {
		return fetchFromRegistry(ctx, file, nil, nil, ref.Reference, ref.Version, ref.Reference)
	}
	entry := file.Get(ref.Repository)
	if entry == nil {
		return host.Package{}, chartRefusal("NOT_FOUND", "repository", "No repository of this name is configured.")
	}
	if registry.IsOCI(entry.URL) {
		return fetchFromRegistry(ctx, file, entry, nil, strings.TrimSuffix(entry.URL, "/")+"/"+ref.Chart, ref.Version, ref.Repository)
	}
	index, configured, err := loadConfiguredIndex(ctx, ref.Repository)
	if err != nil {
		return host.Package{}, resource.NewError("UNAVAILABLE", "The index of this repository cannot be read. Refresh the repository.")
	}
	if !configured {
		return host.Package{}, chartRefusal("NOT_FOUND", "repository", "The index of this repository was not fetched yet. Refresh the repository.")
	}
	var found *repo.ChartVersion
	for _, version := range index.Entries[ref.Chart] {
		if version != nil && version.Metadata != nil && version.Version == ref.Version {
			found = version
			break
		}
	}
	if found == nil || len(found.URLs) == 0 {
		return host.Package{}, chartRefusal("NOT_FOUND", "version", "The index of this repository has no such version of the chart. Refresh the repository.")
	}
	address, err := repo.ResolveReferenceURL(entry.URL, found.URLs[0])
	if err != nil {
		return host.Package{}, resource.NewError("UNSUPPORTED", "The index gives no valid address for this chart.")
	}
	if registry.IsOCI(address) { // Some repositories list charts that a registry holds. Its reference has the tag.
		reference, _ := splitTag(address)
		index, err := neturl.Parse(entry.URL)
		if err != nil {
			return host.Package{}, resource.NewError("UNSUPPORTED", "The address of this repository is not valid.")
		}
		return fetchFromRegistry(ctx, file, nil, index, reference, ref.Version, ref.Repository)
	}
	out, err := fetchPackage(ctx, entry, address)
	if err != nil {
		return host.Package{}, err
	}
	out.Origin = ref.Repository
	if digest := strings.TrimPrefix(strings.ToLower(found.Digest), "sha256:"); digest != "" {
		out.Digest = "sha256:" + digest
	}
	return out, nil
}

func chartRefusal(code, field, text string) error {
	return &resource.ResourceOperationError{Code: code, Message: text, Fields: map[string]string{"/" + field: text}}
}

// splitTag takes the tag off a reference. The colon of a port comes before a slash.
func splitTag(reference string) (name, tag string) {
	at := strings.LastIndex(reference, ":")
	if at <= strings.LastIndex(reference, "/") {
		return reference, ""
	}
	return reference[:at], reference[at+1:]
}

// fetchPackage gets a package over HTTP. The login of the repository goes to its own host alone, unless the
// configuration says otherwise, and never with a redirect to another one.
func fetchPackage(ctx context.Context, entry *repo.Entry, address string) (host.Package, error) {
	target, err := neturl.Parse(address)
	if err != nil || target.Host == "" || target.Scheme != "http" && target.Scheme != "https" {
		return host.Package{}, resource.NewError("UNSUPPORTED", "Charts are fetched over http, https and oci. This one has another address.")
	}
	home, err := neturl.Parse(entry.URL)
	if err != nil {
		return host.Package{}, resource.NewError("UNSUPPORTED", "The address of this repository is not valid.")
	}
	client, err := repositoryClient(entry, home)
	if err != nil {
		return host.Package{}, err
	}
	defer client.CloseIdleConnections()
	username, password := entry.Username, entry.Password
	if home.User != nil && username == "" {
		username = home.User.Username()
		password, _ = home.User.Password()
	}
	target.User = nil
	own := sameOrigin(home, target)
	get := func(address string, limit int64) ([]byte, int, error) {
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
		if err != nil {
			return nil, 0, err
		}
		if username != "" && password != "" && (own || entry.PassCredentialsAll) {
			request.SetBasicAuth(username, password)
		}
		response, err := client.Do(request)
		if err != nil {
			return nil, 0, err
		}
		defer func() { _ = response.Body.Close() }()
		if response.StatusCode != http.StatusOK {
			return nil, response.StatusCode, nil
		}
		body, err := io.ReadAll(io.LimitReader(response.Body, limit+1))
		if err == nil && int64(len(body)) > limit {
			err = errPackageTooLarge
		}
		return body, response.StatusCode, err
	}
	data, code, err := get(target.String(), maxPackageBytes)
	if err != nil || code != http.StatusOK {
		return host.Package{}, fetchFailure(ctx, err, code)
	}
	out := host.Package{Data: data, Address: publicURL(address), Signature: "notChecked"}
	signature := *target
	signature.Path += ".prov"
	signature.RawPath = ""
	switch _, code, err := get(signature.String(), maxProvBytes); {
	case err != nil:
	case code == http.StatusOK:
		out.Signature = "notVerified"
	case code == http.StatusNotFound:
		out.Signature = "unsigned"
	}
	return out, nil
}

func sameOrigin(a, b *neturl.URL) bool {
	port := func(u *neturl.URL) string {
		if u.Port() != "" {
			return u.Port()
		}
		return map[string]string{"http": "80", "https": "443"}[u.Scheme]
	}
	return a.Scheme == b.Scheme && strings.EqualFold(a.Hostname(), b.Hostname()) && port(a) == port(b)
}

var (
	// errLinkLocal refuses the addresses of the network link. A cloud answers there with logins of the machine, and no
	// repository is there, but an index or a redirect can name one.
	errLinkLocal = errors.New("an address of the network link")
	// errPrivate refuses an address in the network of this machine when a repository on a public one leads there.
	errPrivate = errors.New("a private address")
)

// resolveHost is the resolver of this machine.
var resolveHost = net.DefaultResolver.LookupNetIP

var sharedNetwork = netip.MustParsePrefix("100.64.0.0/10")

// isPublic says that an address is one of the internet.
func isPublic(address netip.Addr) bool {
	address = address.Unmap()
	return address.IsGlobalUnicast() && !address.IsPrivate() && !sharedNetwork.Contains(address)
}

// allPublic says that a name leads to the internet alone. Nobody knows where one leads that is not found.
func allPublic(ctx context.Context, name string) (public, known bool) {
	addresses, err := resolveHost(ctx, "ip", name)
	if err != nil || len(addresses) == 0 {
		return false, false
	}
	return !slices.ContainsFunc(addresses, func(a netip.Addr) bool { return !isPublic(a) }), true
}

func linkLocal(name string) bool {
	address := net.ParseIP(name)
	return address != nil && (address.IsLinkLocalUnicast() || address.Equal(net.ParseIP("fd00:ec2::254")))
}

// repositoryTransport offers the client certificate of a repository to its own host alone. Another host is asked on a
// private address only when the one that the person configured has a private address too.
type repositoryTransport struct {
	home *neturl.URL
	// configured is the host that the person chose.
	configured        string
	all               bool
	own, rest, public *http.Transport
}

func (t repositoryTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	if linkLocal(request.URL.Hostname()) { // A proxy would be asked for it without a look at the address.
		if request.Body != nil {
			_ = request.Body.Close()
		}
		return nil, errLinkLocal
	}
	inside, err := t.mayLeadInside(request)
	if err != nil {
		if request.Body != nil {
			_ = request.Body.Close()
		}
		return nil, err
	}
	switch {
	case !inside:
		return t.public.RoundTrip(request)
	case t.all || t.home != nil && sameOrigin(t.home, request.URL):
		return t.own.RoundTrip(request)
	}
	return t.rest.RoundTrip(request)
}

// mayLeadInside says whether a request may go to a private address.
func (t repositoryTransport) mayLeadInside(request *http.Request) (bool, error) {
	name := request.URL.Hostname()
	if strings.EqualFold(name, t.configured) {
		return true, nil
	}
	if public, known := allPublic(request.Context(), t.configured); known && !public {
		return true, nil
	}
	proxy, err := http.ProxyFromEnvironment(request)
	if err != nil || proxy == nil {
		return false, err
	}
	// The proxy makes the connection, and it can have a private address itself. So the name is looked at instead.
	if public, known := allPublic(request.Context(), name); known && !public {
		return false, errPrivate
	}
	return true, nil
}

func (t repositoryTransport) CloseIdleConnections() {
	t.own.CloseIdleConnections()
	t.rest.CloseIdleConnections()
	t.public.CloseIdleConnections()
}

// dialer refuses addresses once their names are resolved, so no answer of a name server leads around it.
func dialer(publicOnly bool) func(context.Context, string, string) (net.Conn, error) {
	return (&net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second, Control: func(_, address string, _ syscall.RawConn) error {
		at, err := netip.ParseAddrPort(address)
		switch {
		case err != nil:
			return err
		case linkLocal(at.Addr().WithZone("").String()):
			return errLinkLocal
		case publicOnly && !isPublic(at.Addr()):
			return errPrivate
		}
		return nil
	}}).DialContext
}

// repositoryClient is an HTTP client with the certificates of a repository. A redirect that leaves its host takes no
// login along, and none goes from https to http. configured is the address that the person chose.
func repositoryClient(entry *repo.Entry, configured *neturl.URL) (*http.Client, error) {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.DialContext = dialer(false)
	config := &tls.Config{InsecureSkipVerify: entry.InsecureSkipTLSverify, MinVersion: tls.VersionTLS12} //nolint:gosec // The person set this for the repository.
	var certificates []tls.Certificate
	if entry.CertFile != "" && entry.KeyFile != "" {
		pair, err := tls.LoadX509KeyPair(entry.CertFile, entry.KeyFile)
		if err != nil {
			return nil, resource.NewError("UNAUTHORIZED", "The client certificate of this repository cannot be read.")
		}
		certificates = []tls.Certificate{pair}
	}
	if entry.CAFile != "" {
		bundle, err := os.ReadFile(entry.CAFile)
		pool := x509.NewCertPool()
		if err != nil || !pool.AppendCertsFromPEM(bundle) {
			return nil, resource.NewError("UNAUTHORIZED", "The certificate authority of this repository cannot be read.")
		}
		config.RootCAs = pool
	}
	transport.TLSClientConfig = config
	own := transport.Clone()
	own.TLSClientConfig.Certificates = certificates
	home, _ := neturl.Parse(entry.URL)
	if home != nil && home.Scheme == registry.OCIScheme {
		home.Scheme = "https"
	}
	public := transport.Clone()
	public.DialContext = dialer(true)
	if entry.PassCredentialsAll {
		public.TLSClientConfig.Certificates = certificates
	}
	return &http.Client{Transport: repositoryTransport{home, configured.Hostname(), entry.PassCredentialsAll, own, transport, public}, CheckRedirect: func(next *http.Request, via []*http.Request) error {
		if len(via) >= 10 {
			return errors.New("too many redirects")
		}
		if next.URL.Scheme == "http" && via[len(via)-1].URL.Scheme == "https" {
			return errors.New("a redirect from https to http")
		}
		if !sameOrigin(via[0].URL, next.URL) {
			next.Header.Del("Authorization")
		}
		return nil
	}}, nil
}

// fetchFailure says why a source gave no package, in words of its own.
func fetchFailure(ctx context.Context, err error, code int) error {
	switch {
	case errors.Is(err, errPrivate):
		return resource.NewError("UNSUPPORTED", "This repository is on a public address and leads to a private one, so nothing was fetched.")
	case errors.Is(err, errLinkLocal):
		return resource.NewError("UNSUPPORTED", "The source of the chart names an address of the network link of this machine, where no repository is.")
	case errors.Is(err, errPackageTooLarge):
		return resource.NewError("RESOURCE_LIMIT", "The package has more than 20 MiB.")
	case errors.Is(ctx.Err(), context.Canceled):
		return ctx.Err()
	case errors.Is(err, context.DeadlineExceeded), ctx.Err() != nil:
		return resource.NewError("TIMEOUT", "The source of the chart did not answer in time.")
	case code == http.StatusUnauthorized, code == http.StatusForbidden:
		return resource.NewError("UNAUTHORIZED", "The source of the chart refuses the login. Log in with the Helm client, or change the repository.")
	case code == http.StatusNotFound:
		return chartRefusal("NOT_FOUND", "version", "The source does not have this version of the chart.")
	}
	return resource.NewError("UNAVAILABLE", "The source of the chart could not be reached, or it failed.")
}

// boundedTransport ends an answer that is larger than a package may be, and every request when ctx ends: the registry
// client of Helm has neither. It remembers the last refusal, because that client tells it as text only.
type boundedTransport struct {
	base     http.RoundTripper
	ctx      context.Context
	code     atomic.Int64
	tooLarge atomic.Bool
}

func (t *boundedTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	ctx, cancel := context.WithCancel(request.Context())
	stop := context.AfterFunc(t.ctx, cancel)
	release := func() { stop(); cancel() }
	response, err := t.base.RoundTrip(request.WithContext(ctx))
	if err != nil {
		release()
		return nil, err
	}
	t.code.Store(int64(response.StatusCode))
	response.Body = &boundedBody{helmRequestBody{response.Body, release}, t, maxPackageBytes + 1}
	return response, nil
}

type boundedBody struct {
	helmRequestBody
	of   *boundedTransport
	left int64
}

func (b *boundedBody) Read(buffer []byte) (int, error) {
	n, err := b.helmRequestBody.Read(buffer)
	if b.left -= int64(n); b.left <= 0 {
		b.of.tooLarge.Store(true)
		return 0, errPackageTooLarge
	}
	return n, err
}

// fetchFromRegistry pulls a chart out of a registry. What a registry gives is named by its digest, and the client
// refuses anything else. A login comes from a configured repository of the same host and path, or from where the Helm and
// Docker clients keep theirs. index is the address of the repository whose index names the reference, or nil when the
// person did.
func fetchFromRegistry(ctx context.Context, file *repo.File, entry *repo.Entry, index *neturl.URL, reference, version, origin string) (host.Package, error) {
	target, err := neturl.Parse(reference)
	if err != nil || target.Host == "" {
		return host.Package{}, chartRefusal("INVALID_INPUT", "reference", "This is no address of a chart in a registry.")
	}
	target.User = nil
	if entry == nil {
		for _, other := range file.Repositories {
			if registry.IsOCI(other.URL) && strings.HasPrefix(reference+"/", strings.TrimSuffix(other.URL, "/")+"/") {
				entry = other
				break
			}
		}
	}
	if entry == nil {
		entry = &repo.Entry{}
	}
	if index == nil {
		index = target
	}
	client, err := repositoryClient(entry, index)
	if err != nil {
		return host.Package{}, err
	}
	defer client.CloseIdleConnections()
	bounded := &boundedTransport{base: client.Transport, ctx: ctx}
	options := []registry.ClientOption{
		registry.ClientOptWriter(io.Discard), registry.ClientOptCredentialsFile(cli.New().RegistryConfig),
		registry.ClientOptHTTPClient(&http.Client{Transport: bounded, CheckRedirect: client.CheckRedirect}),
	}
	if entry.Username != "" && entry.Password != "" {
		options = append(options, registry.ClientOptBasicAuthForHost(target.Host, entry.Username, entry.Password))
	}
	if onThisMachine(target.Hostname()) { // As the Docker client does: a registry on this machine has no certificate.
		options = append(options, registry.ClientOptPlainHTTP())
	}
	pull, err := registry.NewClient(options...)
	if err != nil {
		return host.Package{}, resource.NewError("UNAVAILABLE", "The logins of the Helm client for registries cannot be read.")
	}
	name := strings.TrimPrefix(target.String(), registry.OCIScheme+"://") + ":" + strings.ReplaceAll(version, "+", "_")
	found, err := awaitTransfer(ctx, func() (*registry.PullResult, error) {
		return pull.Pull(name, registry.PullOptWithChart(true), registry.PullOptWithProv(true), registry.PullOptIgnoreMissingProv(true))
	}, func(*registry.PullResult) {})
	if err != nil {
		if bounded.tooLarge.Load() {
			err = errPackageTooLarge
		}
		return host.Package{}, fetchFailure(ctx, err, int(bounded.code.Load()))
	}
	out := host.Package{Data: found.Chart.Data, Origin: origin, Address: target.String() + ":" + version, Digest: found.Chart.Digest, ManifestDigest: found.Manifest.Digest, Signature: "unsigned"}
	if len(found.Prov.Data) != 0 {
		out.Signature = "notVerified"
	}
	return out, nil
}

func onThisMachine(name string) bool {
	address := net.ParseIP(name)
	return name == "localhost" || address != nil && address.IsLoopback()
}
