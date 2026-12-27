package helm

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"helm.sh/helm/v3/pkg/chart"
	"helm.sh/helm/v3/pkg/repo"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/helmsources"
)

func digestOf(data []byte) string {
	sum := sha256.Sum256(data)
	return "sha256:" + hex.EncodeToString(sum[:])
}

// configured writes a repository with one version of the chart web, as the Helm client does.
func configured(t *testing.T, entry *repo.Entry, version *repo.ChartVersion) {
	t.Helper()
	cache := helmCacheFixture(t)
	t.Setenv("HELM_REGISTRY_CONFIG", filepath.Join(cache, "registry.json"))
	t.Setenv("DOCKER_CONFIG", cache)
	parsedIndexes = parsedIndexCache{}
	file := repo.NewFile()
	file.Add(entry)
	require.NoError(t, file.WriteFile(repoFile(), 0o600))
	index := repo.NewIndexFile()
	version.Metadata = &chart.Metadata{Name: "web", Version: "1.0.0", APIVersion: "v2"}
	index.Entries["web"] = repo.ChartVersions{version}
	require.NoError(t, index.WriteFile(filepath.Join(cache, entry.Name+"-index.yaml"), 0o600))
}

var web = host.ChartRef{Repository: "lab", Chart: "web", Version: "1.0.0"}

func TestAPackageComesWithWhatItsSourceSays(t *testing.T) {
	var asked []string
	var code, prov int
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, password, _ := r.BasicAuth()
		asked = append(asked, r.URL.Path+" "+user+":"+password)
		if strings.HasSuffix(r.URL.Path, ".prov") {
			w.WriteHeader(prov)
			_, _ = w.Write(signedBy(digestOf([]byte("package"))))
			return
		}
		w.WriteHeader(code)
		_, _ = w.Write([]byte("package"))
	}))
	defer server.Close()
	configured(t, &repo.Entry{Name: "lab", URL: server.URL + "/charts", Username: "bob", Password: "hunter2"}, &repo.ChartVersion{URLs: []string{"web-1.0.0.tgz"}, Digest: strings.TrimPrefix(digestOf([]byte("package")), "sha256:")})
	code, prov = 200, 404
	found, err := FetchChart(t.Context(), web)
	require.NoError(t, err)
	require.Equal(t, host.Package{Data: []byte("package"), Origin: "lab · " + strings.TrimPrefix(server.URL, "http://"), Address: server.URL + "/charts/web-1.0.0.tgz", Digest: digestOf([]byte("package")), Signature: "unsigned"}, found)
	require.Equal(t, []string{"/charts/web-1.0.0.tgz bob:hunter2", "/charts/web-1.0.0.tgz.prov bob:hunter2"}, asked)
	for answer, want := range map[int]string{200: "notVerified", 500: "notChecked"} {
		prov = answer
		found, err = FetchChart(t.Context(), web)
		require.NoError(t, err)
		require.Equal(t, want, found.Signature)
	}
	for answer, want := range map[int]string{401: "UNAUTHORIZED", 403: "UNAUTHORIZED", 404: "NOT_FOUND", 500: "UNAVAILABLE"} {
		code = answer
		_, err := FetchChart(t.Context(), web)
		require.Equal(t, want, resource.ErrorCode(err))
		require.NotContains(t, err.Error(), "hunter2")
	}
	code = 401
	_, err = FetchChart(t.Context(), web)
	require.Empty(t, fieldsOf(err), "its login was sent, and refused")
	configured(t, &repo.Entry{Name: "lab", URL: server.URL + "/charts"}, &repo.ChartVersion{URLs: []string{"web-1.0.0.tgz"}})
	_, err = FetchChart(t.Context(), web)
	require.Equal(t, map[string]string{"/login": "Login needed"}, fieldsOf(err), "none was sent")
	for name, ref := range map[string]host.ChartRef{"version": {Repository: "lab", Chart: "web", Version: "9.0.0"}, "chart": {Repository: "lab", Chart: "x", Version: "1.0.0"}, "repository": {Repository: "x", Chart: "web", Version: "1.0.0"}} {
		_, err := FetchChart(t.Context(), ref)
		require.Equal(t, "NOT_FOUND", resource.ErrorCode(err), name)
	}
}

func fieldsOf(err error) map[string]string {
	var refused *resource.ResourceOperationError
	_ = errors.As(err, &refused)
	return refused.Fields
}

// signedBy has the form of a provenance file of Helm.
func signedBy(digest string) []byte {
	return []byte("-----BEGIN PGP SIGNED MESSAGE-----\nHash: SHA512\n\nname: web\nversion: 1.0.0\n\n...\nfiles:\n  web-1.0.0.tgz: " + digest + "\n-----BEGIN PGP SIGNATURE-----\n\nwsBcBAEBCgAQ\n-----END PGP SIGNATURE-----\n")
}

func TestASignatureIsOnlySaidWhereItWasSeen(t *testing.T) {
	good := signedBy(digestOf([]byte("package")))
	page := []byte("<html>Sign in</html>")
	for name, c := range map[string]struct {
		address, at string
		answer      []byte
		want        string
	}{
		"plain":              {"/web.tgz", "/web.tgz.prov", good, "notVerified"},
		"build data":         {"/web-1.0.0%2Bb1.tgz", "/web-1.0.0%2Bb1.tgz.prov", good, "notVerified"},
		"escaped slash":      {"/a%2Fb/web.tgz", "/a%2Fb/web.tgz.prov", good, "notVerified"},
		"query":              {"/web.tgz?token=t", "/web.tgz.prov?token=t", good, "notVerified"},
		"none":               {"/web.tgz", "", nil, "unsigned"},
		"none, build data":   {"/web-1.0.0%2Bb1.tgz", "", nil, "unsigned"},
		"name in a query":    {"/get?file=web.tgz", "/get?file=web.tgz.prov", good, "notChecked"},
		"a page":             {"/web.tgz", "/web.tgz.prov", page, "notChecked"},
		"nothing":            {"/web.tgz", "/web.tgz.prov", nil, "notChecked"},
		"of another package": {"/web.tgz", "/web.tgz.prov", signedBy(digestOf([]byte("other"))), "notChecked"},
		"a key":              {"/web.tgz", "/web.tgz.prov", []byte("-----BEGIN PGP SIGNED MESSAGE-----\n" + digestOf([]byte("package"))), "notChecked"},
		"too large":          {"/web.tgz", "/web.tgz.prov", append(slices.Clone(good), make([]byte, maxProvBytes)...), "notChecked"},
	} {
		t.Run(name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.RequestURI {
				case c.address:
					_, _ = w.Write([]byte("package"))
				case c.at:
					_, _ = w.Write(c.answer)
				default:
					http.NotFound(w, r)
				}
			}))
			defer server.Close()
			found, err := fetchPackage(t.Context(), &repo.Entry{Name: "lab", URL: server.URL}, server.URL+c.address)
			require.NoError(t, err)
			require.Equal(t, c.want, found.Signature)
		})
	}
}

// Without encryption and without a digest anybody on the way can give another package.
func TestAnIndexCannotNameAPackageThatNobodyCanCheck(t *testing.T) {
	asked := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { asked++; _, _ = w.Write([]byte("package")) }))
	defer server.Close()
	fetch := func(repository, digest string) error {
		configured(t, &repo.Entry{Name: "lab", URL: repository}, &repo.ChartVersion{URLs: []string{server.URL + "/web.tgz"}, Digest: digest})
		_, err := FetchChart(t.Context(), web)
		return err
	}
	err := fetch("https://127.0.0.1/charts", "")
	require.Equal(t, "UNSUPPORTED", resource.ErrorCode(err))
	require.ErrorContains(t, err, "without a digest")
	require.Zero(t, asked)
	require.NoError(t, fetch("https://127.0.0.1/charts", digestOf([]byte("package"))))
	require.NoError(t, fetch(server.URL, ""), "the repository itself has no encryption")
}

func TestALoginStaysWithItsRepository(t *testing.T) {
	logins := make(map[string]string)
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		logins[r.URL.Path] = r.Header.Get("Authorization")
		_, _ = w.Write([]byte("package"))
	}))
	defer other.Close()
	home := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, other.URL+"/redirected", http.StatusFound)
	}))
	defer home.Close()
	for _, address := range []string{other.URL + "/elsewhere", "web-1.0.0.tgz"} {
		configured(t, &repo.Entry{Name: "lab", URL: strings.Replace(home.URL, "http://", "http://bob:hunter2@", 1)}, &repo.ChartVersion{URLs: []string{address}})
		found, err := FetchChart(t.Context(), web)
		require.NoError(t, err)
		require.NotContains(t, found.Address, "hunter2")
		require.Empty(t, found.Digest, "the index states none")
	}
	require.Equal(t, map[string]string{"/elsewhere": "", "/elsewhere.prov": "", "/redirected": ""}, logins)
}

func TestAPackageWithoutAnEndIsRefused(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		block := make([]byte, 1<<20)
		for range 64 {
			if _, err := w.Write(block); err != nil {
				return
			}
		}
	}))
	defer server.Close()
	configured(t, &repo.Entry{Name: "lab", URL: server.URL}, &repo.ChartVersion{URLs: []string{"web.tgz"}})
	_, err := FetchChart(t.Context(), web)
	require.Equal(t, "RESOURCE_LIMIT", resource.ErrorCode(err))
	configured(t, &repo.Entry{Name: "lab", URL: "s3://bucket"}, &repo.ChartVersion{URLs: []string{"web.tgz"}})
	_, err = FetchChart(t.Context(), web)
	require.Equal(t, "UNSUPPORTED", resource.ErrorCode(err))
}

// registryServer holds one chart, as a registry does, behind a login.
func registryServer(t *testing.T, blob []byte, damaged bool) *httptest.Server {
	config := []byte(`{"name":"web","version":"1.0.0","apiVersion":"v2"}`)
	layer := func(kind string, data []byte) map[string]any {
		return map[string]any{"mediaType": kind, "digest": digestOf(data), "size": len(data)}
	}
	manifest, err := json.Marshal(map[string]any{
		"schemaVersion": 2, "mediaType": "application/vnd.oci.image.manifest.v1+json", "config": layer("application/vnd.cncf.helm.config.v1+json", config),
		"layers": []any{layer("application/vnd.cncf.helm.chart.content.v1.tar+gzip", blob)},
	})
	require.NoError(t, err)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if user, password, _ := r.BasicAuth(); user != "bob" || password != "hunter2" {
			w.Header().Set("WWW-Authenticate", `Basic realm="x"`)
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		var body []byte
		switch {
		case strings.HasSuffix(r.URL.Path, "/manifests/1.0.0"), strings.HasSuffix(r.URL.Path, "/manifests/"+digestOf(manifest)):
			w.Header().Set("Content-Type", "application/vnd.oci.image.manifest.v1+json")
			w.Header().Set("Docker-Content-Digest", digestOf(manifest))
			body = manifest
		case strings.HasSuffix(r.URL.Path, digestOf(config)):
			body = config
		case strings.HasSuffix(r.URL.Path, digestOf(blob)):
			if body = blob; damaged {
				body = []byte(strings.Repeat("x", len(blob)))
			}
		default:
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Length", fmt.Sprint(len(body)))
		if r.Method != http.MethodHead {
			_, _ = w.Write(body)
		}
	}))
	t.Cleanup(server.Close)
	return server
}

func TestAChartOfARegistry(t *testing.T) {
	server := registryServer(t, []byte("package"), false)
	place := strings.Replace(server.URL, "http://", "oci://", 1) + "/team"
	configured(t, &repo.Entry{Name: "lab", URL: place, Username: "bob", Password: "hunter2"}, &repo.ChartVersion{})
	// A signature of Cosign or Notation is beside the chart, and nobody looks there.
	for _, ref := range []host.ChartRef{{Reference: place + "/web", Version: "1.0.0"}, web} {
		found, err := FetchChart(t.Context(), ref)
		require.NoError(t, err)
		require.Equal(t, []string{"package", place + "/web:1.0.0", digestOf([]byte("package")), "notChecked"}, []string{string(found.Data), found.Address, found.Digest, found.Signature})
		require.NotEmpty(t, found.ManifestDigest)
	}
	_, err := FetchChart(t.Context(), host.ChartRef{Reference: place + "/web", Version: "2.0.0"})
	require.Equal(t, "NOT_FOUND", resource.ErrorCode(err))
	configured(t, &repo.Entry{Name: "lab", URL: place, Username: "bob", Password: "wrong-login"}, &repo.ChartVersion{})
	_, err = FetchChart(t.Context(), web)
	require.Equal(t, "UNAUTHORIZED", resource.ErrorCode(err))
	require.NotContains(t, err.Error(), "wrong-login")
	require.Empty(t, fieldsOf(err))
	configured(t, &repo.Entry{Name: "lab", URL: place}, &repo.ChartVersion{})
	_, err = FetchChart(t.Context(), web)
	require.Equal(t, map[string]string{"/login": "Login needed"}, fieldsOf(err))

	server = registryServer(t, []byte("package"), true)
	place = strings.Replace(server.URL, "http://", "oci://", 1)
	configured(t, &repo.Entry{Name: "lab", URL: place, Username: "bob", Password: "hunter2"}, &repo.ChartVersion{})
	_, err = FetchChart(t.Context(), web)
	require.Error(t, err, "a layer that is not what its digest says")
}

func TestVersionsOfAChartWithALongHistory(t *testing.T) {
	configured(t, &repo.Entry{Name: "lab", URL: "https://x.test"}, &repo.ChartVersion{})
	path := filepath.Join(filepath.Dir(repoFile()), "cache", "lab-index.yaml")
	index, err := repo.LoadIndexFile(path)
	require.NoError(t, err)
	index.Entries["web"] = nil
	for i := range 300 {
		index.Entries["web"] = append(index.Entries["web"], &repo.ChartVersion{Metadata: &chart.Metadata{Name: "web", Version: fmt.Sprintf("%d.0.0", i), APIVersion: "v2"}, URLs: []string{"x"}})
	}
	require.NoError(t, os.Remove(path))
	require.NoError(t, index.WriteFile(path, 0o600))
	value, err := NewChartResourcerWithActions(zap.NewNop().Sugar()).executeGetVersions(t.Context(), "lab", "web", "")
	require.NoError(t, err)
	data := value.Map["data"].Map
	require.Equal(t, "300", data["total"].Int)
	require.Len(t, data["versions"].List, 256)
	require.Equal(t, "299.0.0", data["versions"].List[0].Map["version"].String)
}

// certificateOf writes a client certificate, and answers how a server asks for it and whether it came.
func certificateOf(t *testing.T) (cert, key string) {
	t.Helper()
	private, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)
	template := &x509.Certificate{SerialNumber: big.NewInt(1), NotAfter: time.Now().Add(time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &private.PublicKey, private)
	require.NoError(t, err)
	pkcs8, err := x509.MarshalPKCS8PrivateKey(private)
	require.NoError(t, err)
	cert, key = filepath.Join(t.TempDir(), "cert"), filepath.Join(t.TempDir(), "key")
	require.NoError(t, os.WriteFile(cert, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o600))
	require.NoError(t, os.WriteFile(key, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: pkcs8}), 0o600))
	return cert, key
}

func TestARepositoryCannotSendTheClientAnywhere(t *testing.T) {
	var certificates []string
	serve := func(name string, next func() string) *httptest.Server {
		server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.TLS != nil && len(r.TLS.PeerCertificates) != 0 {
				certificates = append(certificates, name)
			}
			if to := next(); to != "" && !strings.HasSuffix(r.URL.Path, ".prov") {
				http.Redirect(w, r, to, http.StatusFound)
				return
			}
			_, _ = w.Write([]byte("package"))
		}))
		server.TLS = &tls.Config{ClientAuth: tls.RequestClientCert}
		t.Cleanup(server.Close)
		return server
	}
	none := func() string { return "" }
	plain, other := serve("plain", none), serve("other", none)
	plain.Start()
	other.StartTLS()
	var to string
	own := serve("own", func() string { return to })
	own.StartTLS()
	entry := &repo.Entry{URL: own.URL, InsecureSkipTLSverify: true}
	entry.CertFile, entry.KeyFile = certificateOf(t)
	authority := filepath.Join(t.TempDir(), "ca")
	require.NoError(t, os.WriteFile(authority, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: other.Certificate().Raw}), 0o600))
	fetch := func() error { _, err := fetchPackage(t.Context(), entry, own.URL+"/web.tgz"); return err }

	to = other.URL
	require.Error(t, fetch(), "only the server of the repository goes without verification")
	require.Contains(t, certificates, "own")
	entry.CAFile = authority
	require.NoError(t, fetch())
	require.NotContains(t, certificates, "other", "the certificate of a repository goes to it alone")
	require.Contains(t, certificates, "own")

	to = plain.URL
	require.Error(t, fetch(), "from https to http")

	for _, address := range []string{"http://169.254.169.254/latest", "https://[fe80::1]/x"} {
		_, err := fetchPackage(t.Context(), &repo.Entry{URL: "https://charts.test"}, address)
		require.ErrorContains(t, err, "network link")
	}
}

// The repository is on a public address for the client, whatever this machine calls it.
func TestAPublicRepositoryLeadsToNoPrivateAddress(t *testing.T) {
	asked := 0
	inside := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { asked++; _, _ = w.Write([]byte("package")) }))
	defer inside.Close()
	outside := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, inside.URL+"/latest/meta-data", http.StatusFound)
	}))
	defer outside.Close()
	home := strings.Replace(outside.URL, "127.0.0.1", "localhost", 1)
	former := resolveHost
	defer func() { resolveHost = former }()
	for address, private := range map[string]bool{"203.0.113.9": false, "10.1.2.3": true, "127.0.0.1": true} {
		resolveHost = func(_ context.Context, _, name string) ([]netip.Addr, error) {
			require.Equal(t, "localhost", name)
			return []netip.Addr{netip.MustParseAddr(address)}, nil
		}
		for _, from := range []string{home + "/web.tgz", inside.URL + "/web.tgz"} { // By a redirect, and named by the index.
			asked = 0
			_, err := fetchPackage(t.Context(), &repo.Entry{URL: home}, from)
			if private {
				require.NoError(t, err, address)
				continue
			}
			require.Zero(t, asked, from)
			require.Equal(t, "UNSUPPORTED", resource.ErrorCode(err))
		}
	}
	for name, public := range map[string]bool{"8.8.8.8": true, "2606:4700::1111": true, "10.0.0.1": false, "192.168.1.1": false, "100.64.0.1": false, "::1": false, "fd00::1": false, "0.0.0.0": false, "::ffff:10.0.0.1": false, "169.254.169.254": false} {
		require.Equal(t, public, isPublic(netip.MustParseAddr(name)), name)
	}
}

// A page can stay open while its source is removed and another one takes the name.
func TestAChartIsNotFetchedFromAnAddressThatTookTheName(t *testing.T) {
	asked := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { asked++; _, _ = w.Write([]byte("package")) }))
	defer server.Close()
	configured(t, &repo.Entry{Name: "lab", URL: server.URL + "/charts"}, &repo.ChartVersion{URLs: []string{"web-1.0.0.tgz"}})
	other, same := web, web
	other.Mark, same.Mark = helmsources.AddressMark("https://gone.test/charts"), helmsources.AddressMark(server.URL+"/charts")
	for name, fetch := range map[string]func(host.ChartRef) error{
		"plan": func(ref host.ChartRef) error { _, err := FetchChart(t.Context(), ref); return err },
		"page": func(ref host.ChartRef) error {
			_, err := FetchIndexed(t.Context(), ref, "web-1.0.0.tgz", "")
			return err
		},
	} {
		asked = 0
		err := fetch(other)
		require.Equal(t, "CONFLICT", resource.ErrorCode(err), name)
		require.ErrorContains(t, err, "Source changed", name)
		require.Zero(t, asked, name)
		require.NoError(t, fetch(same), name)
	}
}
