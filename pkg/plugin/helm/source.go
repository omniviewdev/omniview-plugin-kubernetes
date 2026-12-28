package helm

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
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
	"oras.land/oras-go/v2/registry/remote/auth"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/helmsources"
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
		whole, ok := sourceList.Whole(ref.Reference)
		if !ok {
			return host.Package{}, chartRefusal("NOT_FOUND", "reference", "This registry is not in the list of chart sources any more.")
		}
		return fetchFromRegistry(ctx, file, nil, nil, whole, ref.Version, ref.Reference)
	}
	entry := file.Get(ref.Repository)
	if entry == nil {
		return host.Package{}, chartRefusal("NOT_FOUND", "repository", "No repository of this name is configured.")
	}
	if ref.Mark != "" && ref.Mark != helmsources.AddressMark(entry.URL) {
		return host.Package{}, chartRefusal("CONFLICT", "repository", "Source changed")
	}
	if registry.IsOCI(entry.URL) {
		return fetchFromRegistry(ctx, file, entry, nil, strings.TrimSuffix(entry.URL, "/")+"/"+ref.Chart, ref.Version, Origin(sourceList.Title(entry), entry.URL))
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
	return fetchIndexed(ctx, file, entry, ref, found.URLs[0], found.Digest)
}

// fetchIndexed gets a package that the index of a repository names, with the digest that the index states.
func fetchIndexed(ctx context.Context, file *repo.File, entry *repo.Entry, ref host.ChartRef, url, digest string) (host.Package, error) {
	address, err := repo.ResolveReferenceURL(entry.URL, url)
	if err != nil {
		return host.Package{}, resource.NewError("UNSUPPORTED", "The index gives no valid address for this chart.")
	}
	if registry.IsOCI(address) { // Some repositories list charts that a registry holds. Its reference has the tag.
		reference, _ := splitTag(address)
		index, err := neturl.Parse(entry.URL)
		if err != nil {
			return host.Package{}, resource.NewError("UNSUPPORTED", "The address of this repository is not valid.")
		}
		if sourceList.Stranger(entry) {
			index = nobody
		}
		return fetchFromRegistry(ctx, file, nil, index, reference, ref.Version, Origin(sourceList.Title(entry), entry.URL))
	}
	if digest == "" && strings.HasPrefix(strings.ToLower(entry.URL), "https:") && strings.HasPrefix(strings.ToLower(address), "http:") {
		return host.Package{}, resource.NewError("UNSUPPORTED", "The index names this package over http without a digest, so nobody can tell whether it is the right one. Nothing was fetched.")
	}
	out, err := fetchPackage(ctx, entry, address)
	if err != nil {
		return host.Package{}, err
	}
	out.Origin = Origin(sourceList.Title(entry), entry.URL)
	if digest = strings.TrimPrefix(strings.ToLower(digest), "sha256:"); digest != "" {
		out.Digest = "sha256:" + digest
	}
	return out, nil
}

// Origin says where a chart is from: the name of its source and the host behind it, because anybody can choose a name.
func Origin(name, address string) string {
	if at, err := neturl.Parse(address); err == nil && at.Host != "" {
		return name + " · " + strings.ToLower(at.Host)
	}
	return name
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

// fetchPackage gets a package over HTTP. The login of the repository goes to its own address and below it alone, also when
// Helm is set to send it to every host that the index names.
func fetchPackage(ctx context.Context, entry *repo.Entry, address string) (host.Package, error) {
	target, err := neturl.Parse(address)
	if err != nil || target.Host == "" || target.Scheme != "http" && target.Scheme != "https" {
		return host.Package{}, resource.NewError("UNSUPPORTED", "Charts are fetched over http, https and oci. This one has another address.")
	}
	home, err := neturl.Parse(entry.URL)
	if err != nil {
		return host.Package{}, resource.NewError("UNSUPPORTED", "The address of this repository is not valid.")
	}
	chosen := home
	if sourceList.Stranger(entry) {
		chosen = nobody
	}
	client, err := clientThat(entry, chosen, func(to *neturl.URL) bool { return sourceList.Carries(entry, to) })
	if err != nil {
		return host.Package{}, err
	}
	return fetchOver(ctx, client, entry, home, target)
}

// fetchOver gets a package and its provenance file with the client of a repository.
func fetchOver(ctx context.Context, client *http.Client, entry *repo.Entry, home, target *neturl.URL) (host.Package, error) {
	defer client.CloseIdleConnections()
	username, password := entry.Username, entry.Password
	if home.User != nil && username == "" {
		username = home.User.Username()
		password, _ = home.User.Password()
	}
	target.User = nil
	// Its login was stored for its address, and an index can name any other.
	last, carried := target, sourceList.Carries(entry, target)
	get := func(address string, limit int64) ([]byte, int, error) {
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
		if err != nil {
			return nil, 0, err
		}
		if username != "" && password != "" && carried {
			request.SetBasicAuth(username, password)
		}
		response, err := client.Do(request)
		if err != nil {
			return nil, 0, err
		}
		defer func() { _ = response.Body.Close() }()
		if last = response.Request.URL; response.StatusCode != http.StatusOK {
			return nil, response.StatusCode, nil
		}
		body, err := io.ReadAll(io.LimitReader(response.Body, limit+1))
		if err == nil && int64(len(body)) > limit {
			err = errPackageTooLarge
		}
		return body, response.StatusCode, err
	}
	data, code, err := get(target.String(), maxPackageBytes)
	if refused := code == http.StatusUnauthorized || code == http.StatusForbidden || code == http.StatusNotFound; err == nil && refused && username != "" && password != "" {
		asked := target
		if carried && sameOrigin(home, last) {
			asked = last // It led to another place on its own server.
		}
		if !sourceList.Carries(entry, asked) {
			sourceList.HoldBack(entry, asked)
			return host.Package{}, helmsources.NoLogin("Login not sent: other address")
		}
	}
	if err != nil || code != http.StatusOK {
		return host.Package{}, fetchFailure(ctx, err, code, username != "" && password != "")
	}
	out := host.Package{Data: data, Address: publicURL(target.String()), Signature: "notChecked"}
	signature := *target
	signature.Path += ".prov"
	signature.RawPath = target.EscapedPath() + ".prov"
	switch body, code, err := get(signature.String(), maxProvBytes); {
	case err != nil:
	case code == http.StatusOK && isProvenance(body, data):
		out.Signature = "notVerified"
	case code == http.StatusNotFound && target.RawQuery == "": // A query can name the file, and then nobody knows where its signature is.
		out.Signature = "unsigned"
	}
	return out, nil
}

// isProvenance says that a file has the form of a provenance file of Helm for this package: a signed text that names its
// digest. A server can answer any address with a page. The signature itself is not verified.
func isProvenance(file, data []byte) bool {
	text, signature, signed := bytes.Cut(bytes.TrimSpace(file), []byte("-----BEGIN PGP SIGNATURE-----"))
	sum := sha256.Sum256(data)
	return signed && bytes.HasPrefix(text, []byte("-----BEGIN PGP SIGNED MESSAGE-----")) &&
		bytes.HasSuffix(signature, []byte("-----END PGP SIGNATURE-----")) &&
		bytes.Contains(text, []byte("sha256:"+hex.EncodeToString(sum[:])))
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
	errPrivate   = errors.New("a private address")
	errRedirects = errors.New("too many redirects")
	errDowngrade = errors.New("a redirect from https to http")
)

// refusedAddress names what the client of a repository refused by itself.
func refusedAddress(err error) string {
	switch {
	case errors.Is(err, errPrivate):
		return "private"
	case errors.Is(err, errLinkLocal):
		return "linkLocal"
	case errors.Is(err, errRedirects), errors.Is(err, errDowngrade):
		return "redirect"
	}
	return ""
}

// resolveHost is the resolver of this machine.
var resolveHost = net.DefaultResolver.LookupNetIP

// reserved are networks that nobody has on the internet, or in whose addresses one of the fourth version is hidden.
// 198.18.0.0/15 is not among them: some programs that lead requests elsewhere answer every name with it.
var reserved = []netip.Prefix{netip.MustParsePrefix("100.64.0.0/10"), netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("240.0.0.0/4"), netip.MustParsePrefix("fec0::/10"), netip.MustParsePrefix("2002::/16")}

// isPublic says that an address is one of the internet.
func isPublic(address netip.Addr) bool {
	address = inner(address)
	return address.IsGlobalUnicast() && !address.IsPrivate() && !slices.Contains(metadata, address) && !slices.ContainsFunc(reserved, func(p netip.Prefix) bool { return p.Contains(address) })
}

// leads says where a name leads: public and private are both false when it has addresses of both kinds, or none that
// anybody knows.
func leads(ctx context.Context, name string) (public, private bool) {
	addresses, err := resolveHost(ctx, "ip", name)
	if err != nil || len(addresses) == 0 {
		return false, false
	}
	return !slices.ContainsFunc(addresses, func(a netip.Addr) bool { return !isPublic(a) }), !slices.ContainsFunc(addresses, isPublic)
}

// translated are the addresses that a network makes of one of the fourth version.
var translated = []netip.Prefix{netip.MustParsePrefix("64:ff9b::/96"), netip.MustParsePrefix("64:ff9b:1::/48")}

// inner is the address of the fourth version that an address stands for.
func inner(address netip.Addr) netip.Addr {
	address = address.Unmap().WithZone("")
	for _, prefix := range translated {
		if prefix.Contains(address) {
			bytes := address.As16()
			return netip.AddrFrom4([4]byte(bytes[12:]))
		}
	}
	return address
}

// metadata are the addresses outside of the network link where clouds answer with logins of the machine.
var metadata = []netip.Addr{netip.MustParseAddr("fd00:ec2::254"), netip.MustParseAddr("168.63.129.16"), netip.MustParseAddr("192.0.0.192"), netip.MustParseAddr("100.100.100.200")}

func linkLocal(name string) bool {
	address, err := netip.ParseAddr(name)
	if err != nil {
		return false
	}
	address = inner(address)
	return address.IsLinkLocalUnicast() || slices.Contains(metadata, address)
}

// repositoryTransport offers the client certificate of a repository to its own host alone. Another host is asked on a
// private address only when the one that the person configured has a private address too.
type repositoryTransport struct {
	home *neturl.URL
	// configured is the host that the person chose. It is empty when somebody else named the address: then none is private.
	configured        string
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
	case t.home != nil && sameOrigin(t.home, request.URL):
		return t.own.RoundTrip(request)
	}
	return t.rest.RoundTrip(request)
}

// mayLeadInside says whether a request may go to a private address.
func (t repositoryTransport) mayLeadInside(request *http.Request) (bool, error) {
	name := request.URL.Hostname()
	if t.configured != "" {
		if strings.EqualFold(name, t.configured) {
			return true, nil
		}
		// Whoever owns the name of a source can give it one private address beside a public one, so all have to be private.
		if _, private := leads(request.Context(), t.configured); private {
			return true, nil
		}
	}
	proxy, err := http.ProxyFromEnvironment(request)
	if err != nil || proxy == nil {
		return false, err
	}
	// The proxy makes the connection, and it can have a private address itself. So the name is looked at instead.
	if addresses, err := resolveHost(request.Context(), "ip", name); err == nil && slices.ContainsFunc(addresses, func(a netip.Addr) bool { return !isPublic(a) }) {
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
	return clientThat(entry, configured, func(to *neturl.URL) bool {
		home, err := neturl.Parse(entry.URL)
		return err == nil && helmsources.Within(home, to)
	})
}

// clientThat takes the login of a repository along with a redirect only where carries says.
func clientThat(entry *repo.Entry, configured *neturl.URL, carries func(*neturl.URL) bool) (*http.Client, error) {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.DialContext = dialer(false)
	config := &tls.Config{MinVersion: tls.VersionTLS12}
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
	own.TLSClientConfig.InsecureSkipVerify = entry.InsecureSkipTLSverify // The person set this for the repository, not for where it leads.
	home, _ := neturl.Parse(entry.URL)
	if home != nil && home.Scheme == registry.OCIScheme {
		home.Scheme = "https"
	}
	public := transport.Clone()
	public.DialContext = dialer(true)
	return &http.Client{Transport: repositoryTransport{home, configured.Hostname(), own, transport, public}, CheckRedirect: func(next *http.Request, via []*http.Request) error {
		if len(via) >= 10 {
			return errRedirects
		}
		if next.URL.Scheme == "http" && via[len(via)-1].URL.Scheme == "https" {
			return errDowngrade
		}
		// The login of a repository belongs to its address. That of a registry is asked for by its host, and by the server
		// of its tokens, and leaves neither.
		if stays := sameOrigin(via[0].URL, next.URL); !stays || !registry.IsOCI(entry.URL) && entry.URL != "" && !carries(next.URL) {
			next.Header.Del("Authorization")
		}
		return nil
	}}, nil
}

// fetchFailure says why a source gave no package, in words of its own. sent: a login went along.
func fetchFailure(ctx context.Context, err error, code int, sent bool) error {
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
	case (code == http.StatusUnauthorized || code == http.StatusForbidden) && !sent:
		return helmsources.LoginNeeded()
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
	// login says that a login went with a request: as it is, or to the server of the tokens in a body.
	login atomic.Bool
}

func (t *boundedTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	if request.Method == http.MethodPost || strings.HasPrefix(request.Header.Get("Authorization"), "Basic ") {
		t.login.Store(true)
	}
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
	way, err := wayToRegistry(ctx, file, entry, index, target)
	if err != nil {
		return host.Package{}, err
	}
	defer way.client.CloseIdleConnections()
	options := []registry.ClientOption{
		registry.ClientOptWriter(io.Discard), registry.ClientOptCredentialsFile(cli.New().RegistryConfig),
		registry.ClientOptHTTPClient(way.client),
	}
	switch {
	case !way.login:
		options = append(options, registry.ClientOptAuthorizer(auth.Client{Client: way.client}))
	case way.entry.Username != "" && way.entry.Password != "":
		options = append(options, registry.ClientOptBasicAuthForHost(target.Host, way.entry.Username, way.entry.Password))
	}
	if way.plainHTTP {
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
		if way.bounded.tooLarge.Load() {
			err = errPackageTooLarge
		}
		return host.Package{}, fetchFailure(ctx, err, int(way.bounded.code.Load()), way.bounded.login.Load())
	}
	out := host.Package{Data: found.Chart.Data, Origin: origin, Address: publicURL(target.String()) + ":" + version, Digest: found.Chart.Digest, ManifestDigest: found.Manifest.Digest}
	// Without a provenance file there can still be a signature of Cosign or Notation beside the chart. Nobody looks for one.
	out.Signature = "notChecked"
	if isProvenance(found.Prov.Data, found.Chart.Data) {
		out.Signature = "notVerified"
	}
	return out, nil
}

// registryWay is how a registry is asked for a chart or for its tags.
type registryWay struct {
	client  *http.Client
	bounded *boundedTransport
	// entry has the certificates, and a login of the configured repository.
	entry *repo.Entry
	// login says that a stored login may go along.
	login, plainHTTP bool
}

// wayToRegistry follows the source that the target lies in. index is as in fetchFromRegistry. One without a host is that of
// nobody: no source of the person, no login and no private address counts then.
func wayToRegistry(ctx context.Context, file *repo.File, entry *repo.Entry, index, target *neturl.URL) (registryWay, error) {
	if index != nil && index.Host == "" {
		entry := new(repo.Entry)
		client, err := repositoryClient(entry, index)
		if err != nil {
			return registryWay{}, err
		}
		bounded := &boundedTransport{base: helmsources.KeepScheme(client.Transport), ctx: ctx}
		return registryWay{client: &http.Client{Transport: bounded, CheckRedirect: client.CheckRedirect}, bounded: bounded, entry: entry}, nil
	}
	reference := target.String()
	access := sourceList.Access(reference)
	for _, other := range []*repo.Entry{registryEntry(file, reference), access.Entry, {}} {
		if entry == nil {
			entry = other
		}
	}
	if index == nil {
		if index = target; access.Stranger {
			index = nobody
		}
	}
	client, err := repositoryClient(entry, index)
	if err != nil {
		return registryWay{}, err
	}
	bounded := &boundedTransport{base: client.Transport, ctx: ctx}
	if !access.PlainHTTP {
		bounded.base = helmsources.KeepScheme(client.Transport)
	}
	return registryWay{client: &http.Client{Transport: bounded, CheckRedirect: client.CheckRedirect}, bounded: bounded, entry: entry, login: access.Login, plainHTTP: access.PlainHTTP}, nil
}

// registryEntry answers the configured repository that a reference lies in, or nil.
func registryEntry(file *repo.File, reference string) *repo.Entry {
	for _, entry := range file.Repositories {
		if registry.IsOCI(entry.URL) && strings.HasPrefix(reference+"/", strings.TrimSuffix(entry.URL, "/")+"/") {
			return entry
		}
	}
	return nil
}
