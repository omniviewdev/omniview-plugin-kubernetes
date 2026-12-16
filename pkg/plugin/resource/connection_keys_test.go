package resource

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"flag"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"

	"github.com/omniview/kubernetes/pkg/connid"
	logging "github.com/omniviewdev/plugin-sdk/log"
	"github.com/omniviewdev/plugin-sdk/pkg/link"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
)

var updateConnectionKeys = flag.Bool("update-connection-keys", false, "rewrite testdata/connection-keys.golden.json, which these tests make the same bytes every time")

const (
	// keysEKSServer is the endpoint of an EKS cluster as `aws eks update-kubeconfig` writes it, with the host in capitals, and keysEKSOrigin is its origin.
	keysEKSServer = "https://0A1B2C3D4E5F60718293A4B5C6D7E8F9.gr7.eu-west-1.eks.amazonaws.com"
	keysEKSOrigin = "https://0a1b2c3d4e5f60718293a4b5c6d7e8f9.gr7.eu-west-1.eks.amazonaws.com"
	keysServer    = "https://api.example.com:6443"
)

func originKey(value string) link.ConnectionKey {
	return link.ConnectionKey{Kind: link.KindHTTPOrigin, Value: value}
}

// spkiKey is the public key of a certificate authority as a key, hashed here and not by the code under test.
func spkiKey(ca envTestCA) link.ConnectionKey {
	return link.ConnectionKey{Kind: link.KindX509SPKI, Value: ca.fingerprint()}
}

// renewedCA is a certificate for the key of ca with another serial, name and period: the authority after a renewal.
func renewedCA(t *testing.T, ca envTestCA) envTestCA {
	t.Helper()
	template := &x509.Certificate{
		SerialNumber: envSerial(t), Subject: pkix.Name{CommonName: ca.certificate.Subject.CommonName + ", renewed"},
		NotBefore: time.Now().Add(-time.Minute), NotAfter: time.Now().Add(2 * time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &ca.key.PublicKey, ca.key)
	require.NoError(t, err)
	certificate, err := x509.ParseCertificate(der)
	require.NoError(t, err)
	return envTestCA{certificate: certificate, key: ca.key, pem: pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})}
}

type keysContext struct{ cluster, user string }

// writeKeysKubeconfig writes a kubeconfig of the given entries as the file `config` of dir, and returns its path.
func writeKeysKubeconfig(t *testing.T, dir string, clusters map[string]*clientcmdapi.Cluster, users map[string]*clientcmdapi.AuthInfo, contexts map[string]keysContext) string {
	t.Helper()
	config := clientcmdapi.NewConfig()
	maps.Copy(config.Clusters, clusters)
	maps.Copy(config.AuthInfos, users)
	for name, c := range contexts {
		config.Contexts[name] = &clientcmdapi.Context{Cluster: c.cluster, AuthInfo: c.user}
	}
	path := filepath.Join(dir, "config")
	require.NoError(t, clientcmd.WriteToFile(*config, path))
	return path
}

// requireListAdmitted fails when the SDK would refuse the list on its way to the host. It checks every connection of a list, and one key that its kind does not accept refuses the whole list.
func requireListAdmitted(t *testing.T, connections []types.Connection) {
	t.Helper()
	require.NoError(t, resourcev2.ValidateMetadata(connections), "the SDK refuses a list that holds one key its kind does not accept, and the person would lose every connection of the plugin")
}

// listedKeys lists the connections of a kubeconfig, which the SDK must admit, and returns the keys of each by the name of its context.
func listedKeys(t *testing.T, path string) map[string][]link.ConnectionKey {
	t.Helper()
	connections, _, err := connectionsFromKubeconfig(path)
	require.NoError(t, err)
	requireListAdmitted(t, connections)
	keys := make(map[string][]link.ConnectionKey, len(connections))
	for _, connection := range connections {
		name, ok := connection.Data[connid.DataKeyContext].(string)
		require.True(t, ok, "every connection carries its context name")
		keys[name] = connection.Keys
	}
	return keys
}

// keysOfCluster is what the connection of a context on this cluster entry holds, in a kubeconfig of its own.
func keysOfCluster(t *testing.T, cluster *clientcmdapi.Cluster) []link.ConnectionKey {
	t.Helper()
	path := writeKeysKubeconfig(t, t.TempDir(), map[string]*clientcmdapi.Cluster{"cluster": cluster}, nil, map[string]keysContext{"context": {cluster: "cluster"}})
	return listedKeys(t, path)["context"]
}

func TestAContextHoldsTheOriginAndThePublicKeyOfItsClusterEntry(t *testing.T) {
	ca := newEnvTestCA(t, "cluster-ca")

	keys := keysOfCluster(t, &clientcmdapi.Cluster{Server: keysEKSServer, CertificateAuthorityData: ca.pem})

	assert.Equal(t, []link.ConnectionKey{originKey(keysEKSOrigin), spkiKey(ca)}, keys,
		"the host of an EKS endpoint is in capitals in a kubeconfig, and the origin is written as the kind writes it: in lower case")
}

func TestTheOriginIsTheServerWrittenAsTheKindWritesIt(t *testing.T) {
	for name, c := range map[string]struct{ server, want string }{
		"capitals, the default port, a path, a query and a fragment": {"HTTPS://API.Example.COM:443/k8s/clusters/c-1?watch=true#x", "https://api.example.com"},
		"another port":     {"https://api.example.com:6443", "https://api.example.com:6443"},
		"an address":       {"https://10.0.0.1:6443", "https://10.0.0.1:6443"},
		"an address of v6": {"https://[2001:DB8::1]:6443", "https://[2001:db8::1]:6443"},
		"a user in the URL, which is a credential": {"https://admin:hunter2@api.example.com:6443", ""},
		"no scheme": {"api.example.com:6443", ""},
		"no server": {"", ""},
	} {
		t.Run(name, func(t *testing.T) {
			keys := keysOfCluster(t, &clientcmdapi.Cluster{Server: c.server})
			if c.want == "" {
				assert.Empty(t, keys)
				return
			}
			assert.Equal(t, []link.ConnectionKey{originKey(c.want)}, keys)
		})
	}
}

func TestTheAuthorityFileIsReadWhenTheListIsBuilt(t *testing.T) {
	ca, other := newEnvTestCA(t, "cluster-ca"), newEnvTestCA(t, "other-ca")
	origin := originKey(keysServer)
	// list builds the connections of a kubeconfig in dir that holds the cluster entry, and returns the keys of its one context.
	list := func(t *testing.T, dir string, cluster *clientcmdapi.Cluster) []link.ConnectionKey {
		t.Helper()
		cluster.Server = keysServer
		path := writeKeysKubeconfig(t, dir, map[string]*clientcmdapi.Cluster{"cluster": cluster}, nil, map[string]keysContext{"context": {cluster: "cluster"}})
		return listedKeys(t, path)["context"]
	}
	write := func(t *testing.T, path string, content []byte) {
		t.Helper()
		require.NoError(t, os.WriteFile(path, content, 0o600))
	}
	// padded is a bundle that is the given size, whatever it holds besides its certificate.
	padded := func(bundle []byte, size int) []byte {
		return append(slices.Clone(bundle), bytes.Repeat([]byte("\n"), size-len(bundle))...)
	}

	t.Run("by its absolute path", func(t *testing.T) {
		dir := t.TempDir()
		file := filepath.Join(dir, "ca.crt")
		write(t, file, ca.pem)
		assert.Equal(t, []link.ConnectionKey{origin, spkiKey(ca)}, list(t, dir, &clientcmdapi.Cluster{CertificateAuthority: file}))
	})
	t.Run("by a path relative to the directory of the kubeconfig, as client-go resolves it", func(t *testing.T) {
		dir := t.TempDir()
		require.NoError(t, os.Mkdir(filepath.Join(dir, "pki"), 0o700))
		write(t, filepath.Join(dir, "pki", "ca.crt"), ca.pem)
		assert.Equal(t, []link.ConnectionKey{origin, spkiKey(ca)}, list(t, dir, &clientcmdapi.Cluster{CertificateAuthority: filepath.Join("pki", "ca.crt")}))
	})
	t.Run("by a link to it", func(t *testing.T) {
		dir := t.TempDir()
		write(t, filepath.Join(dir, "real.crt"), ca.pem)
		if err := os.Symlink("real.crt", filepath.Join(dir, "ca.crt")); err != nil {
			t.Skipf("this system makes no link: %v", err)
		}
		assert.Equal(t, []link.ConnectionKey{origin, spkiKey(ca)}, list(t, dir, &clientcmdapi.Cluster{CertificateAuthority: "ca.crt"}))
	})
	t.Run("the data wins over the file, as client-go reads the entry", func(t *testing.T) {
		dir := t.TempDir()
		file := filepath.Join(dir, "ca.crt")
		write(t, file, other.pem)
		assert.Equal(t, []link.ConnectionKey{origin, spkiKey(ca)}, list(t, dir, &clientcmdapi.Cluster{CertificateAuthority: file, CertificateAuthorityData: ca.pem}))
	})
	t.Run("the file is read at every list and never kept", func(t *testing.T) {
		dir := t.TempDir()
		file := filepath.Join(dir, "ca.crt")
		write(t, file, ca.pem)
		assert.Equal(t, []link.ConnectionKey{origin, spkiKey(ca)}, list(t, dir, &clientcmdapi.Cluster{CertificateAuthority: file}))
		write(t, file, other.pem)
		assert.Equal(t, []link.ConnectionKey{origin, spkiKey(other)}, list(t, dir, &clientcmdapi.Cluster{CertificateAuthority: file}))
	})
	t.Run("a file at the bound of the SDK is read, and one byte over it is not", func(t *testing.T) {
		dir := t.TempDir()
		file := filepath.Join(dir, "ca.crt")
		write(t, file, padded(ca.pem, link.MaxSPKIBundleBytes))
		assert.Equal(t, []link.ConnectionKey{origin, spkiKey(ca)}, list(t, dir, &clientcmdapi.Cluster{CertificateAuthority: file}))
		write(t, file, padded(ca.pem, link.MaxSPKIBundleBytes+1))
		assert.Equal(t, []link.ConnectionKey{origin}, list(t, dir, &clientcmdapi.Cluster{CertificateAuthority: file}),
			"no key comes of a bundle that would have to be cut")
	})
	t.Run("a file that cannot be read gives no public key and no error", func(t *testing.T) {
		dir := t.TempDir()
		require.NoError(t, os.Mkdir(filepath.Join(dir, "directory.crt"), 0o700))
		write(t, filepath.Join(dir, "garbage.crt"), []byte("not a certificate"))
		for name, file := range map[string]string{
			"it is not there":         filepath.Join(dir, "missing.crt"),
			"it is a directory":       filepath.Join(dir, "directory.crt"),
			"it holds no certificate": filepath.Join(dir, "garbage.crt"),
		} {
			t.Run(name, func(t *testing.T) {
				assert.Equal(t, []link.ConnectionKey{origin}, list(t, dir, &clientcmdapi.Cluster{CertificateAuthority: file}))
			})
		}
	})
	t.Run("a file that the person may not read gives no public key and no error", func(t *testing.T) {
		if runtime.GOOS == "windows" || os.Geteuid() == 0 {
			t.Skip("this account reads a file that has no permission")
		}
		dir := t.TempDir()
		file := filepath.Join(dir, "private.crt")
		write(t, file, ca.pem)
		require.NoError(t, os.Chmod(file, 0))
		assert.Equal(t, []link.ConnectionKey{origin}, list(t, dir, &clientcmdapi.Cluster{CertificateAuthority: file}))
	})
}

func TestABundleGivesOnePublicKeyForEachCertificateAndNoneTwice(t *testing.T) {
	one, two, three := newEnvTestCA(t, "one"), newEnvTestCA(t, "two"), newEnvTestCA(t, "three")
	bundle := append([]byte("# the roots of the fleet\n"), one.pem...)
	bundle = append(bundle, three.pem...)
	bundle = append(bundle, two.pem...)
	bundle = append(bundle, one.pem...)
	bundle = append(bundle, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: []byte("a key, which is never read")})...)
	bundle = append(bundle, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: []byte("not DER")})...)

	keys := keysOfCluster(t, &clientcmdapi.Cluster{Server: keysServer, CertificateAuthorityData: bundle})

	want := []link.ConnectionKey{spkiKey(one), spkiKey(two), spkiKey(three)}
	slices.SortFunc(want, func(a, b link.ConnectionKey) int { return strings.Compare(a.Value, b.Value) })
	assert.Equal(t, append([]link.ConnectionKey{originKey(keysServer)}, want...), keys,
		"the origin, then one key for each distinct certificate in the order of the values: a key, a comment and a damaged certificate are skipped")
}

func TestAConnectionHoldsNoMoreKeysThanTheSDKTakesAndKeepsItsOrigin(t *testing.T) {
	var bundle []byte
	var digests []string
	for i := range link.MaxConnectionKeys + 4 {
		ca := newEnvTestCA(t, fmt.Sprintf("root %d", i))
		bundle = append(bundle, ca.pem...)
		digests = append(digests, ca.fingerprint())
	}
	slices.Sort(digests)

	keys := keysOfCluster(t, &clientcmdapi.Cluster{Server: keysServer, CertificateAuthorityData: bundle})

	require.Len(t, keys, link.MaxConnectionKeys, "the SDK refuses a connection with more, and with it the whole list")
	assert.Equal(t, originKey(keysServer), keys[0], "the pair rule needs the origin: the public keys give way to it")
	for i, key := range keys[1:] {
		assert.Equal(t, link.ConnectionKey{Kind: link.KindX509SPKI, Value: digests[i]}, key, "the first public keys in the order of their values")
	}
}

func TestACertificateRenewedWithTheSameKeyHoldsTheSameKey(t *testing.T) {
	ca := newEnvTestCA(t, "cluster-ca")
	renewed := renewedCA(t, ca)
	require.NotEqual(t, ca.pem, renewed.pem, "a renewal is another certificate")

	before := keysOfCluster(t, &clientcmdapi.Cluster{Server: keysServer, CertificateAuthorityData: ca.pem})
	after := keysOfCluster(t, &clientcmdapi.Cluster{Server: keysServer, CertificateAuthorityData: renewed.pem})
	another := keysOfCluster(t, &clientcmdapi.Cluster{Server: keysServer, CertificateAuthorityData: newEnvTestCA(t, "another-ca").pem})

	assert.Equal(t, []link.ConnectionKey{originKey(keysServer), spkiKey(ca)}, before)
	assert.Equal(t, before, after, "the key is the public key, so a cluster whose authority was renewed is the same cluster")
	assert.NotEqual(t, before, another, "and a certificate of another key is another cluster")
}

func TestAClusterThatStatesNoAuthorityHoldsNoPublicKeyAndStillHoldsItsOrigin(t *testing.T) {
	ca := newEnvTestCA(t, "cluster-ca")
	origin := []link.ConnectionKey{originKey(keysServer)}
	for name, cluster := range map[string]*clientcmdapi.Cluster{
		"it skips the verification of TLS":                 {Server: keysServer, InsecureSkipTLSVerify: true},
		"it skips the verification and names an authority": {Server: keysServer, InsecureSkipTLSVerify: true, CertificateAuthorityData: ca.pem},
		"it names none":                             {Server: keysServer},
		"its authority is no certificate":           {Server: keysServer, CertificateAuthorityData: []byte("not a certificate")},
		"its authority is a key and no certificate": {Server: keysServer, CertificateAuthorityData: pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: []byte("a key")})},
	} {
		t.Run(name, func(t *testing.T) {
			assert.Equal(t, origin, keysOfCluster(t, cluster))
		})
	}

	t.Run("a context that names a cluster the kubeconfig does not hold is listed with no key", func(t *testing.T) {
		path := writeKeysKubeconfig(t, t.TempDir(), nil, nil, map[string]keysContext{"context": {cluster: "absent"}})
		connections, _, err := connectionsFromKubeconfig(path)
		require.NoError(t, err)
		require.Len(t, connections, 1)
		assert.Empty(t, connections[0].Keys)
		requireListAdmitted(t, connections)
	})
}

// Two contexts that name one cluster entry reach one cluster, whoever they sign in as, and hold the same keys. What signs a connection in is no key: a token, a password, a client key and the role and
// profile of an exec credential never reach one, and neither does the name of a context, though it is an EKS cluster ARN of an account.
func TestTwoContextsOfOneClusterEntryHoldTheSameKeysAndNothingOfTheirUsers(t *testing.T) {
	ca, elsewhere := newEnvTestCA(t, "cluster-ca"), newEnvTestCA(t, "other-ca")
	const arnContext = "arn:aws:eks:us-east-1:111122223333:cluster/prod"
	secrets := []string{"s3cr3t-token", "s3cr3t-password", "s3cr3t-client-key", "s3cr3t-profile", "999988887777", "deployer", "111122223333"}
	path := writeKeysKubeconfig(t, t.TempDir(),
		map[string]*clientcmdapi.Cluster{
			"shared":    {Server: keysEKSServer, CertificateAuthorityData: ca.pem},
			"elsewhere": {Server: "https://other.example.com:6443", CertificateAuthorityData: elsewhere.pem},
		},
		map[string]*clientcmdapi.AuthInfo{
			"by-token":    {Token: "s3cr3t-token"},
			"by-password": {Username: "admin", Password: "s3cr3t-password"},
			"by-cert":     {ClientCertificateData: []byte("a client certificate"), ClientKeyData: []byte("s3cr3t-client-key")},
			"by-exec": {Exec: &clientcmdapi.ExecConfig{
				APIVersion: "client.authentication.k8s.io/v1beta1", Command: "aws",
				Args: []string{"eks", "get-token", "--role-arn", "arn:aws:iam::999988887777:role/deployer"},
				Env:  []clientcmdapi.ExecEnvVar{{Name: "AWS_PROFILE", Value: "s3cr3t-profile"}},
			}},
		},
		map[string]keysContext{
			"token-user":    {cluster: "shared", user: "by-token"},
			"password-user": {cluster: "shared", user: "by-password"},
			"cert-user":     {cluster: "shared", user: "by-cert"},
			arnContext:      {cluster: "shared", user: "by-exec"},
			"far":           {cluster: "elsewhere", user: "by-token"},
		})

	connections, _, err := connectionsFromKubeconfig(path)
	require.NoError(t, err)
	requireListAdmitted(t, connections)
	byContext := map[string]types.Connection{}
	for _, connection := range connections {
		name, ok := connection.Data[connid.DataKeyContext].(string)
		require.True(t, ok)
		byContext[name] = connection
	}
	require.Len(t, byContext, 5)

	want := []link.ConnectionKey{originKey(keysEKSOrigin), spkiKey(ca)}
	for _, name := range []string{"token-user", "password-user", "cert-user", arnContext} {
		assert.Equal(t, want, byContext[name].Keys, name)
	}
	assert.NotEqual(t, want, byContext["far"].Keys, "another cluster entry is another cluster")
	assert.Equal(t, []link.ConnectionKey{originKey("https://other.example.com:6443"), spkiKey(elsewhere)}, byContext["far"].Keys)

	encoded, err := json.Marshal(connections)
	require.NoError(t, err)
	var held []string
	for _, connection := range byContext {
		for _, key := range connection.Keys {
			held = append(held, key.Value)
		}
	}
	for _, secret := range secrets {
		for _, value := range held {
			assert.NotContains(t, value, secret, "no key holds anything of a credential or of an account")
		}
	}
	assert.Contains(t, string(encoded), `"keys"`, "the connection carries its keys as the SDK's member")

	// Each connection owns its keys: the contexts of one entry read it once and do not share a slice.
	byContext["token-user"].Keys[0].Value = "changed"
	assert.Equal(t, want, byContext["password-user"].Keys)
}

// Every way the list is built gives the keys: the load that runs when the plugin starts, the rebuild after a change of a file, and the first snapshot of the watch.
func TestEveryWayTheListIsBuiltGivesTheKeys(t *testing.T) {
	ca := newEnvTestCA(t, "cluster-ca")
	path := writeKeysKubeconfig(t, t.TempDir(),
		map[string]*clientcmdapi.Cluster{"cluster": {Server: keysEKSServer, CertificateAuthorityData: ca.pem}}, nil,
		map[string]keysContext{"context": {cluster: "cluster"}})
	for name, load := range inventoryLoaders(t) {
		t.Run(name, func(t *testing.T) {
			connections := load(path)
			require.Len(t, connections, 1)
			assert.Equal(t, []link.ConnectionKey{originKey(keysEKSOrigin), spkiKey(ca)}, connections[0].Keys)
			requireListAdmitted(t, connections)
		})
	}
}

// The keys are read from the file, and from nothing else: the cluster is not asked.
func TestListingConnectionsCallsNoServer(t *testing.T) {
	var requests atomic.Int64
	server := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { requests.Add(1) }))
	t.Cleanup(server.Close)
	authority := envTestCA{certificate: server.Certificate(), pem: pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})}

	keys := keysOfCluster(t, &clientcmdapi.Cluster{Server: server.URL, CertificateAuthorityData: authority.pem})

	assert.Equal(t, []link.ConnectionKey{originKey(server.URL), spkiKey(authority)}, keys)
	assert.Zero(t, requests.Load(), "the cluster was asked for nothing")
}

// A key that is left out is counted and never listed: the record holds a number, and no address, no hash and no part of a credential.
func TestTheKeysLeftOutAreCountedAndNeverListed(t *testing.T) {
	sink := captureConnectionLogs(t)
	ca := newEnvTestCA(t, "cluster-ca")
	const secret = "hunter2"
	path := writeKeysKubeconfig(t, t.TempDir(),
		map[string]*clientcmdapi.Cluster{"cluster": {Server: "https://admin:" + secret + "@api.example.com:6443", CertificateAuthorityData: ca.pem}}, nil,
		map[string]keysContext{"one": {cluster: "cluster"}, "two": {cluster: "cluster"}})

	connections, _, err := connectionsFromKubeconfig(path)

	require.NoError(t, err, "a server that is no origin does not lose the connection")
	require.Len(t, connections, 2)
	for _, connection := range connections {
		assert.Equal(t, []link.ConnectionKey{spkiKey(ca)}, connection.Keys, "the public key stays, and the origin, which would carry a credential, does not")
	}
	var counts []any
	for _, record := range sink.Records() {
		text := fmt.Sprint(record.Message, record.ToMap())
		for _, never := range []string{secret, "api.example.com", ca.fingerprint()} {
			assert.NotContains(t, text, never, "a record never holds a key, an address or a credential")
		}
		if record.Message == "kubeconfig connection keys left out" {
			assert.Equal(t, logging.LevelDebug, record.Level)
			counts = append(counts, record.ToMap()["keys"])
		}
	}
	assert.Equal(t, []any{1}, counts, "one record, with the count: one server, read once for the two contexts that name it")
}

// The root CA of a cluster is one value wherever the plugin writes it: the fingerprint of its environment, the root of a verified TLS chain and the key of its connection. Two hashes that differ link nothing.
func TestTheRootCAOfAClusterHasOneValueInItsEnvironmentAndInItsKeys(t *testing.T) {
	ca := newEnvTestCA(t, "cluster-ca")

	bundle := nativeRootCAFingerprints(ca.pem, resourcev2.EnvironmentStrong)
	root, ok := nativeRootCAFingerprint(ca.certificate, resourcev2.EnvironmentStrong)
	keys := keysOfCluster(t, &clientcmdapi.Cluster{CertificateAuthorityData: ca.pem})

	require.True(t, ok)
	assert.Equal(t, []resourcev2.EnvironmentIdentity{envRoot(ca)}, bundle)
	assert.Equal(t, envRoot(ca), root)
	assert.Equal(t, []link.ConnectionKey{spkiKey(ca)}, keys)
	assert.Equal(t, bundle[0].ID, keys[0].Value)

	_, ok = nativeRootCAFingerprint(&x509.Certificate{}, resourcev2.EnvironmentStrong)
	assert.False(t, ok, "a certificate that holds no DER has no public key to hash")
}

// connectionKeysGolden is what the host reads of the connections of the estate's kubeconfig before they connect: the keys of each context, by the name of the context. A connection's ID is derived from the path of
// the file, which a test does not fix.
type connectionKeysGolden struct {
	Contexts map[string][]link.ConnectionKey `json:"contexts"`
}

// encode writes the golden as JSON with one line for each key, so that a change of one is a change of one line.
func (g connectionKeysGolden) encode(t *testing.T) []byte {
	t.Helper()
	compact := func(value any) string {
		encoded, err := json.Marshal(value)
		require.NoError(t, err)
		return string(encoded)
	}
	var out bytes.Buffer
	out.WriteString("{\n  \"contexts\": {\n")
	names := slices.Sorted(maps.Keys(g.Contexts))
	for i, name := range names {
		out.WriteString("    " + compact(name) + ": [\n")
		for j, key := range g.Contexts[name] {
			out.WriteString("      " + compact(key))
			if j < len(g.Contexts[name])-1 {
				out.WriteString(",")
			}
			out.WriteString("\n")
		}
		out.WriteString("    ]")
		if i < len(names)-1 {
			out.WriteString(",")
		}
		out.WriteString("\n")
	}
	out.WriteString("  }\n}\n")
	return out.Bytes()
}

// The plugin keeps a copy of the connection of the estate (testdata/estate-eks-small/connection.json, which is kubernetes/connection.json of the host's fixture byte for byte: the replay script of the estate checks
// the copy against the fixture and copies the golden). Its kubeconfig is a JSON kubeconfig, and the keys the plugin lists for it are the golden. The values are worked out again here from the certificate and the
// server of the file, so that a golden that was rewritten with a wrong value does not pass.
func TestTheConfiguredKeysOfTheEstateKubeconfigAreTheGolden(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("testdata", "estate-eks-small", "connection.json"))
	require.NoError(t, err)
	var fixture struct {
		Kubeconfig json.RawMessage `json:"kubeconfig"`
	}
	require.NoError(t, json.Unmarshal(raw, &fixture))
	var estate struct {
		Clusters []struct {
			Cluster struct {
				Server    string `json:"server"`
				Authority []byte `json:"certificate-authority-data"`
			} `json:"cluster"`
		} `json:"clusters"`
		Contexts []struct {
			Name string `json:"name"`
		} `json:"contexts"`
	}
	require.NoError(t, json.Unmarshal(fixture.Kubeconfig, &estate))
	require.Len(t, estate.Clusters, 1)
	require.Len(t, estate.Contexts, 1)
	block, _ := pem.Decode(estate.Clusters[0].Cluster.Authority)
	require.NotNil(t, block, "the authority of the fixture is one certificate")
	certificate, err := x509.ParseCertificate(block.Bytes)
	require.NoError(t, err)
	sum := sha256.Sum256(certificate.RawSubjectPublicKeyInfo)
	want := []link.ConnectionKey{
		originKey(strings.ToLower(estate.Clusters[0].Cluster.Server)),
		{Kind: link.KindX509SPKI, Value: hex.EncodeToString(sum[:])},
	}

	path := filepath.Join(t.TempDir(), "config")
	require.NoError(t, os.WriteFile(path, fixture.Kubeconfig, 0o600))
	golden := connectionKeysGolden{Contexts: listedKeys(t, path)}
	require.Equal(t, map[string][]link.ConnectionKey{estate.Contexts[0].Name: want}, golden.Contexts)

	made := golden.encode(t)
	var roundTrip connectionKeysGolden
	require.NoError(t, json.Unmarshal(made, &roundTrip), "the golden is JSON")
	require.Equal(t, golden, roundTrip)
	goldenPath := filepath.Join("testdata", "connection-keys.golden.json")
	if *updateConnectionKeys {
		require.NoError(t, os.WriteFile(goldenPath, made, 0o644))
	}
	committed, err := os.ReadFile(goldenPath)
	require.NoError(t, err)
	if !bytes.Equal(made, committed) {
		t.Fatalf("what the host would read of the keys of the estate's connection is not the golden; look at the change, and rewrite it with `go test ./pkg/plugin/resource -run TestTheConfiguredKeysOfTheEstateKubeconfigAreTheGolden -update-connection-keys`")
	}
}
