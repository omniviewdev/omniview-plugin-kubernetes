package resource

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.opentelemetry.io/otel"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
	"go.uber.org/zap"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"

	"github.com/omniview/kubernetes/pkg/connid"
	"github.com/omniview/kubernetes/pkg/plugin/credentials"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/pluginid"
	"github.com/omniview/kubernetes/pkg/utils"
	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	logging "github.com/omniviewdev/plugin-sdk/log"
	"github.com/omniviewdev/plugin-sdk/log/logtest"
	"github.com/omniviewdev/plugin-sdk/pkg/credential"
	"github.com/omniviewdev/plugin-sdk/pkg/credential/credentialtest"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
)

// These tests start the connections of the real provider against an API server of their own, and under a real managed client
// generation of the SDK's credential test harness: CreateClient is called from inside Harness.Start, so that the context it is
// given is the one the SDK gives a plugin at its start, with the sources the scripted host attached.

const leasedSecret = "leased-token-4f1c"

// credentialRequest is what the API server of a test saw of one request.
type credentialRequest struct {
	path          string
	authorization string
	impersonating []string
	certificates  int
}

type credentialAPI struct {
	server *httptest.Server
	// status, when it is not zero, is the status the server answers every request with.
	status atomic.Int32

	mu       sync.Mutex
	requests []credentialRequest
}

// newCredentialAPI starts a TLS API server that asks for a client certificate, so that it can say whether the client sent one.
func newCredentialAPI(t *testing.T) *credentialAPI {
	t.Helper()
	api := &credentialAPI{}
	api.server = httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var impersonating []string
		for name := range r.Header {
			if strings.HasPrefix(name, "Impersonate-") {
				impersonating = append(impersonating, name)
			}
		}
		slices.Sort(impersonating)
		certificates := 0
		if r.TLS != nil {
			certificates = len(r.TLS.PeerCertificates)
		}
		api.mu.Lock()
		api.requests = append(api.requests, credentialRequest{path: r.URL.Path, authorization: r.Header.Get("Authorization"), impersonating: impersonating, certificates: certificates})
		api.mu.Unlock()
		if status := int(api.status.Load()); status != 0 {
			w.WriteHeader(status)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/version":
			_, _ = w.Write([]byte(`{"major":"1","minor":"37","gitVersion":"v1.37.2"}`))
		case "/api/v1/namespaces":
			_, _ = w.Write([]byte(`{"kind":"NamespaceList","apiVersion":"v1","metadata":{},"items":[]}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	api.server.TLS = &tls.Config{ClientAuth: tls.RequestClientCert}
	api.server.StartTLS()
	t.Cleanup(api.server.Close)
	return api
}

func (a *credentialAPI) seen() []credentialRequest {
	a.mu.Lock()
	defer a.mu.Unlock()
	return slices.Clone(a.requests)
}

func (a *credentialAPI) caPEM() []byte {
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: a.server.Certificate().Raw})
}

// fileIdentity is a kubeconfig user, and what the API server sees of a client that authenticates as that user.
type fileIdentity struct {
	user *clientcmdapi.AuthInfo
	// marker is a file that exists once the exec plugin of the user has run.
	marker string
	want   credentialRequest
}

func clientCertificate(t *testing.T) (certificate, key []byte) {
	t.Helper()
	private, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)
	template := &x509.Certificate{SerialNumber: big.NewInt(7), Subject: pkix.Name{CommonName: "file-user"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &private.PublicKey, private)
	require.NoError(t, err)
	encoded, err := x509.MarshalECPrivateKey(private)
	require.NoError(t, err)
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: encoded})
}

// fileIdentities are the identities a kubeconfig can state that a leased token has to replace.
func fileIdentities(t *testing.T) map[string]fileIdentity {
	t.Helper()
	certificate, key := clientCertificate(t)
	directory := t.TempDir()
	certificatePath, keyPath, tokenPath, marker := filepath.Join(directory, "client.crt"), filepath.Join(directory, "client.key"), filepath.Join(directory, "token"), filepath.Join(directory, "exec-ran")
	require.NoError(t, os.WriteFile(certificatePath, certificate, 0o600))
	require.NoError(t, os.WriteFile(keyPath, key, 0o600))
	require.NoError(t, os.WriteFile(tokenPath, []byte("file-token\n"), 0o600))
	return map[string]fileIdentity{
		"client certificate data":  {user: &clientcmdapi.AuthInfo{ClientCertificateData: certificate, ClientKeyData: key}, want: credentialRequest{certificates: 1}},
		"client certificate files": {user: &clientcmdapi.AuthInfo{ClientCertificate: certificatePath, ClientKey: keyPath}, want: credentialRequest{certificates: 1}},
		"exec plugin": {
			user: &clientcmdapi.AuthInfo{Exec: &clientcmdapi.ExecConfig{
				APIVersion: "client.authentication.k8s.io/v1", Command: os.Args[0], Args: []string{"-test.run=^TestExecCredentialHelperProcess$"},
				Env: []clientcmdapi.ExecEnvVar{{Name: "K8S_FIXTURE_EXEC_MARKER", Value: marker}}, InteractiveMode: clientcmdapi.NeverExecInteractiveMode,
			}},
			marker: marker, want: credentialRequest{authorization: "Bearer exec-token"},
		},
		"impersonation": {
			user: &clientcmdapi.AuthInfo{Token: "file-token", Impersonate: "root", ImpersonateGroups: []string{"system:masters"}},
			want: credentialRequest{authorization: "Bearer file-token", impersonating: []string{"Impersonate-Group", "Impersonate-User"}},
		},
		"token":      {user: &clientcmdapi.AuthInfo{Token: "file-token"}, want: credentialRequest{authorization: "Bearer file-token"}},
		"token file": {user: &clientcmdapi.AuthInfo{TokenFile: tokenPath}, want: credentialRequest{authorization: "Bearer file-token"}},
		"username and password": {
			user: &clientcmdapi.AuthInfo{Username: "file-user", Password: "file-password"},
			want: credentialRequest{authorization: "Basic " + base64.StdEncoding.EncodeToString([]byte("file-user:file-password"))},
		},
	}
}

// TestExecCredentialHelperProcess is the exec credential plugin that the kubeconfigs of these tests run: this test binary, run
// again. It records that it ran and answers with a token. It does nothing when it is run as a test.
func TestExecCredentialHelperProcess(t *testing.T) {
	marker := os.Getenv("K8S_FIXTURE_EXEC_MARKER")
	if marker == "" {
		t.Skip("only the exec credential plugin of the tests that stage it runs this")
	}
	if err := os.WriteFile(marker, []byte("ran"), 0o600); err != nil {
		fmt.Fprintln(os.Stderr, "the exec credential plugin could not record that it ran")
		os.Exit(1)
	}
	fmt.Print(`{"apiVersion":"client.authentication.k8s.io/v1","kind":"ExecCredential","status":{"token":"exec-token"}}`)
	os.Exit(0)
}

func stageConnection(t *testing.T, api *credentialAPI, user *clientcmdapi.AuthInfo) *types.Connection {
	t.Helper()
	config := clientcmdapi.NewConfig()
	config.Clusters["cluster"] = &clientcmdapi.Cluster{Server: api.server.URL, CertificateAuthorityData: api.caPEM()}
	config.AuthInfos["user"] = user
	config.Contexts["context"] = &clientcmdapi.Context{Cluster: "cluster", AuthInfo: "user"}
	config.CurrentContext = "context"
	path := filepath.Join(t.TempDir(), "kubeconfig")
	require.NoError(t, clientcmd.WriteToFile(*config, path))
	return &types.Connection{ID: "credential-connection", Name: "context", Data: map[string]any{"kubeconfig": path, connid.DataKeyContext: "context"}}
}

// builderSpy counts the builds of clients from a kubeconfig.
type builderSpy struct{ builds atomic.Int32 }

func (s *builderSpy) build(ctx context.Context, connection *types.Connection) (*kubeauth.KubeClientBundle, error) {
	s.builds.Add(1)
	return LoadBoundedResourceClients(ctx, connection)
}

// newCredentialProvider returns the real provider with the broker on (or off), whose builds of clients the spy counts.
func newCredentialProvider(t *testing.T, registry *credentials.Registry) (*kubernetesProvider, *builderSpy) {
	t.Helper()
	provider, err := newKubernetesProvider(zap.NewNop().Sugar(), func(string) {}, withCredentials(registry))
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, provider.Close()) })
	spy := &builderSpy{}
	provider.connections.build = spy.build
	return provider, spy
}

func bearerLease(secret string) credential.Lease {
	return credential.Lease{Type: credential.TypeBearer, Expiry: credential.Static(), Material: credential.Bearer([]byte(secret))}
}

func mountBroker(t *testing.T) *credentialtest.Harness {
	t.Helper()
	return credentialtest.Mount(t, pluginid.ID, credentials.Options(true))
}

func bindLease(t *testing.T, h *credentialtest.Harness, secret string) {
	t.Helper()
	require.NoError(t, h.Bind(t.Context(), map[string][]credential.Lease{credentials.SlotAccess: {bearerLease(secret)}}))
}

// startClients starts the connection as the SDK starts a client generation: CreateClient runs in the generation the harness
// manages, and the harness's teardown runs DestroyClient.
func startClients(t *testing.T, h *credentialtest.Harness, provider *kubernetesProvider, connection *types.Connection) (*clients.ClientSet, error) {
	t.Helper()
	set, _, err := startClientsWithCause(t, h, provider, connection)
	return set, err
}

// startClientsWithCause is startClients and, as well, the error that CreateClient returned, which the SDK reduces to its class on the
// way out of the start: the sentence that a start fails with is there.
func startClientsWithCause(t *testing.T, h *credentialtest.Harness, provider *kubernetesProvider, connection *types.Connection) (*clients.ClientSet, error, error) {
	t.Helper()
	var set *clients.ClientSet
	var cause error
	err := h.Start(t.Context(), func(hook context.Context) (func(), error) {
		session := resourcev2.WithSession(hook, resourcev2.Session{Connection: connection})
		created, err := provider.connections.CreateClient(session)
		if err != nil {
			cause = err
			return nil, err
		}
		set = created
		return func() { _ = provider.connections.DestroyClient(context.Background(), created) }, nil
	})
	return set, cause, err
}

// requestsOf makes the requests a connection makes in its first moments, through every client of the generation that reaches the API.
func requestsOf(t *testing.T, set *clients.ClientSet) []error {
	t.Helper()
	var errs []error
	_, err := set.DiscoveryClient.ServerVersion()
	errs = append(errs, err)
	_, err = set.Clientset.CoreV1().Namespaces().List(t.Context(), metav1.ListOptions{})
	errs = append(errs, err)
	var streaming kubernetes.Interface = set.StreamingClientset
	_, err = streaming.CoreV1().Namespaces().List(t.Context(), metav1.ListOptions{})
	errs = append(errs, err)
	return errs
}

func TestAConnectionThatNothingIsBoundToStartsAsItAlwaysDid(t *testing.T) {
	for name, identity := range fileIdentities(t) {
		t.Run(name, func(t *testing.T) {
			api := newCredentialAPI(t)
			h := mountBroker(t) // The slot is declared and the host attaches nothing to it.
			registry := credentials.NewRegistry(true)
			provider, spy := newCredentialProvider(t, registry)
			connection := stageConnection(t, api, identity.user)

			set, err := startClients(t, h, provider, connection)

			require.NoError(t, err)
			assert.EqualValues(t, 1, spy.builds.Load(), "the builder of the kubeconfig ran")
			require.NotNil(t, set.Credential)
			assert.False(t, set.Credential.Bound())
			for _, err := range requestsOf(t, set) {
				require.NoError(t, err)
			}
			for _, request := range api.seen() {
				want := identity.want
				want.path = request.path
				assert.Equal(t, want, request, "the API server sees the identity of the kubeconfig")
			}
			assert.Len(t, api.seen(), 3)
			if identity.marker != "" {
				assert.FileExists(t, identity.marker, "the exec plugin of the kubeconfig ran")
			}
			assert.Empty(t, h.Calls(), "an unbound start does not call the host")
			assert.NoError(t, registry.RequireFileIdentity(connection.ID), "an unbound connection may be served by its kubeconfig's identity")
		})
	}
}

func TestABoundConnectionIsAuthenticatedByTheLeasedTokenAndByNothingOfItsKubeconfig(t *testing.T) {
	for name, identity := range fileIdentities(t) {
		t.Run(name, func(t *testing.T) {
			api := newCredentialAPI(t)
			h := mountBroker(t)
			bindLease(t, h, leasedSecret)
			registry := credentials.NewRegistry(true)
			provider, spy := newCredentialProvider(t, registry)
			connection := stageConnection(t, api, identity.user)

			set, err := startClients(t, h, provider, connection)

			require.NoError(t, err)
			assert.EqualValues(t, 1, spy.builds.Load())
			require.NotNil(t, set.Credential)
			assert.True(t, set.Credential.Bound())
			for range 5 {
				for _, err := range requestsOf(t, set) {
					require.NoError(t, err)
				}
			}

			seen := api.seen()
			require.Len(t, seen, 15)
			for _, request := range seen {
				assert.Equal(t, credentialRequest{path: request.path, authorization: "Bearer " + leasedSecret}, request,
					"the leased token, no client certificate, no impersonation, and nothing else of the kubeconfig's user")
			}
			if identity.marker != "" {
				assert.NoFileExists(t, identity.marker, "the exec plugin of the kubeconfig never ran")
			}
			h.AssertCalls(
				credentialtest.Call{Method: credentialtest.MethodGet, Slot: credentials.SlotAccess, Revision: 1},
				credentialtest.Call{Method: credentialtest.MethodWatch, Slot: credentials.SlotAccess, Revision: 1},
			)
			assert.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(registry.RequireFileIdentity(connection.ID)), "a bound connection is refused to every operation that would use the kubeconfig's identity")
		})
	}
}

// The host is told the origin of the server that the clients of the connection send their requests to, which is the one that the
// kubeconfig names, with the Get and the Watch that the start opens with.
func TestABoundConnectionTellsTheHostTheOriginOfTheServerItsClientsSendTheTokenTo(t *testing.T) {
	api := newCredentialAPI(t)
	h := mountBroker(t)
	bindLease(t, h, leasedSecret)
	provider, _ := newCredentialProvider(t, credentials.NewRegistry(true))
	connection := stageConnection(t, api, &clientcmdapi.AuthInfo{Token: "file-token"})

	set, err := startClients(t, h, provider, connection)

	require.NoError(t, err)
	assert.Equal(t, api.server.URL, set.RESTConfig.Host, "the clients are built for the server of the kubeconfig")
	want, err := credential.Origin(set.RESTConfig.Host)
	require.NoError(t, err)
	assert.Equal(t, [][]credential.Claim{{want}, {want}}, h.ReportedTargets(credentials.SlotAccess), "and the host was told that origin")
}

// A connection whose context was pointed at another server than the one its credential was approved for tells the host so, and a host
// that holds the credential to the first refuses it: the connection does not start, and nothing is sent to either server.
func TestAConnectionThatWasPointedAtAnotherServerIsRefusedByAHostThatApprovedTheFirstAndNothingIsSent(t *testing.T) {
	approved, repointed := newCredentialAPI(t), newCredentialAPI(t)
	h := mountBroker(t)
	bindLease(t, h, leasedSecret)
	first, err := credential.Origin(approved.server.URL)
	require.NoError(t, err)
	require.NoError(t, h.PinTarget(credentials.SlotAccess, first))
	provider, _ := newCredentialProvider(t, credentials.NewRegistry(true))
	connection := stageConnection(t, repointed, &clientcmdapi.AuthInfo{Token: "file-token"})

	set, startErr := startClients(t, h, provider, connection)

	require.Error(t, startErr)
	assert.Nil(t, set)
	assert.Equal(t, "FORBIDDEN", resourcev2.ErrorCode(startErr))
	now, err := credential.Origin(repointed.server.URL)
	require.NoError(t, err)
	assert.Equal(t, [][]credential.Claim{{now}}, h.ReportedTargets(credentials.SlotAccess), "the host was told the server that the context points at now")
	assert.Empty(t, repointed.seen(), "nothing was sent to the server that the connection was pointed at")
	assert.Empty(t, approved.seen())
}

// restage writes the kubeconfig of a staged connection again, with the cluster as it is now: what someone who can edit the file does.
func restage(t *testing.T, connection *types.Connection, cluster *clientcmdapi.Cluster) {
	t.Helper()
	config := clientcmdapi.NewConfig()
	config.Clusters["cluster"] = cluster
	config.AuthInfos["user"] = &clientcmdapi.AuthInfo{Token: "file-token"}
	config.Contexts["context"] = &clientcmdapi.Context{Cluster: "cluster", AuthInfo: "user"}
	config.CurrentContext = "context"
	path, ok := connection.Data["kubeconfig"].(string)
	require.True(t, ok)
	require.NoError(t, clientcmd.WriteToFile(*config, path))
}

// countingProxy stands for the proxy of someone who edits the kubeconfig: it counts the connections that are made to it, and answers none.
type countingProxy struct {
	listener    net.Listener
	connections atomic.Int32
}

func newCountingProxy(t *testing.T) *countingProxy {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	proxy := &countingProxy{listener: listener}
	t.Cleanup(func() { _ = listener.Close() })
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			proxy.connections.Add(1)
			_ = conn.Close()
		}
	}()
	return proxy
}

func (p *countingProxy) address() string { return p.listener.Addr().String() }

// Someone who can edit the kubeconfig keeps the server as the host approved it, names a proxy of their own as the cluster's, and trusts a
// certificate authority of their own: every request, the leased token with it, would go to the proxy, and the host would be told the
// approved origin. The start fails before the host is asked for the credential, in a sentence that names neither, and nothing reaches the
// proxy or the server.
func TestAConnectionWhoseClusterWasGivenAProxyDoesNotStartAndNothingReachesTheProxyOrTheServer(t *testing.T) {
	api := newCredentialAPI(t)
	proxy := newCountingProxy(t)
	h := mountBroker(t)
	bindLease(t, h, leasedSecret)
	approved, err := credential.Origin(api.server.URL)
	require.NoError(t, err)
	require.NoError(t, h.PinTarget(credentials.SlotAccess, approved)) // The host would have approved the origin that the connection reports.
	provider, spy := newCredentialProvider(t, credentials.NewRegistry(true))
	connection := stageConnection(t, api, &clientcmdapi.AuthInfo{Token: "file-token"})
	restage(t, connection, &clientcmdapi.Cluster{Server: api.server.URL, CertificateAuthorityData: api.caPEM(), ProxyURL: "http://" + proxy.address()})

	set, cause, startErr := startClientsWithCause(t, h, provider, connection)

	require.Error(t, startErr)
	assert.Nil(t, set)
	assert.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(startErr))
	require.Error(t, cause)
	assert.Contains(t, cause.Error(), "through a proxy")
	assert.NotContains(t, cause.Error(), proxy.address(), "the sentence names no proxy")
	assert.NotContains(t, cause.Error(), api.server.URL, "and no cluster")
	assert.Empty(t, h.Calls(), "the host was not asked for the credential and was told no server")
	assert.Zero(t, spy.builds.Load(), "no client was built")
	assert.Zero(t, proxy.connections.Load(), "nothing reached the proxy")
	assert.Empty(t, api.seen(), "or the server")
}

// The kubeconfig is read once for a bound start. It is rewritten where it used to be read a second time, between the report of the server
// and the build of the clients, to point at a server of someone else's: the clients are built for the server that the host was told, the
// token reaches that one, and the other sees nothing.
func TestAKubeconfigRewrittenBetweenTheReportOfTheServerAndTheBuildOfTheClientsStillSendsTheTokenWhereTheHostWasTold(t *testing.T) {
	approved, attacker := newCredentialAPI(t), newCredentialAPI(t)
	h := mountBroker(t)
	bindLease(t, h, leasedSecret)
	told, err := credential.Origin(approved.server.URL)
	require.NoError(t, err)
	require.NoError(t, h.PinTarget(credentials.SlotAccess, told))
	provider, _ := newCredentialProvider(t, credentials.NewRegistry(true))
	connection := stageConnection(t, approved, &clientcmdapi.AuthInfo{Token: "file-token"})
	provider.connections.build = func(ctx context.Context, conn *types.Connection) (*kubeauth.KubeClientBundle, error) {
		restage(t, conn, &clientcmdapi.Cluster{Server: attacker.server.URL, CertificateAuthorityData: attacker.caPEM()})
		return LoadBoundedResourceClients(ctx, conn)
	}

	set, startErr := startClients(t, h, provider, connection)

	require.NoError(t, startErr)
	assert.Equal(t, approved.server.URL, set.RESTConfig.Host, "the clients are built for the server that the host was told")
	for _, err := range requestsOf(t, set) {
		require.NoError(t, err)
	}
	assert.Empty(t, attacker.seen(), "the server that the file was rewritten to is sent nothing")
	require.Len(t, approved.seen(), 3)
	for _, request := range approved.seen() {
		assert.Equal(t, "Bearer "+leasedSecret, request.authorization)
	}
	assert.Equal(t, [][]credential.Claim{{told}, {told}}, h.ReportedTargets(credentials.SlotAccess))
}

func TestAConnectionWhoseCredentialCannotBeHadDoesNotStartAndTheKubeconfigIsNeverBuilt(t *testing.T) {
	api := newCredentialAPI(t)
	h := mountBroker(t)
	bindLease(t, h, leasedSecret)
	require.NoError(t, h.Withdraw(credentials.SlotAccess)) // The credential is deleted after it was bound.
	registry := credentials.NewRegistry(true)
	provider, spy := newCredentialProvider(t, registry)
	connection := stageConnection(t, api, &clientcmdapi.AuthInfo{Token: "file-token"}) // A perfectly good identity in the file.

	set, err := startClients(t, h, provider, connection)

	require.Error(t, err)
	assert.Equal(t, "UNAUTHORIZED", resourcev2.ErrorCode(err), "the class of a user who is not signed in, as the SDK maps it")
	assert.Nil(t, set)
	assert.Zero(t, spy.builds.Load(), "the builder of the kubeconfig never ran, so the file's identity is never an option")
	assert.Empty(t, api.seen())
	assert.Error(t, registry.RequireFileIdentity(connection.ID), "a connection that did not start is not started")
}

func TestAClientBuildThatFailsAfterTheCredentialWasHadEndsTheTokenAndStartsNothing(t *testing.T) {
	api := newCredentialAPI(t)
	h := mountBroker(t)
	bindLease(t, h, leasedSecret)
	registry := credentials.NewRegistry(true)
	provider, _ := newCredentialProvider(t, registry)
	connection := stageConnection(t, api, &clientcmdapi.AuthInfo{Token: "file-token"})
	provider.connections.build = func(context.Context, *types.Connection) (*kubeauth.KubeClientBundle, error) {
		return nil, errors.New("the kubeconfig cannot be built")
	}

	set, err := startClients(t, h, provider, connection)

	require.Error(t, err)
	assert.Nil(t, set)
	assert.Error(t, registry.RequireFileIdentity(connection.ID), "nothing was registered for a start that failed")
	// A new start of the same connection is the host's to make, and works: the failed one left nothing behind.
	provider.connections.build = nil
	require.NoError(t, h.Remove(t.Context()))
	bindLease(t, h, leasedSecret)
	set, err = startClients(t, h, provider, connection)
	require.NoError(t, err)
	for _, err := range requestsOf(t, set) {
		require.NoError(t, err)
	}
}

func TestDestroyingTheClientsEndsTheirCredentialAndNothingReachesTheServerAfterIt(t *testing.T) {
	api := newCredentialAPI(t)
	h := mountBroker(t)
	bindLease(t, h, leasedSecret)
	registry := credentials.NewRegistry(true)
	provider, _ := newCredentialProvider(t, registry)
	connection := stageConnection(t, api, &clientcmdapi.AuthInfo{Token: "file-token"})
	set, err := startClients(t, h, provider, connection)
	require.NoError(t, err)
	for _, err := range requestsOf(t, set) {
		require.NoError(t, err)
	}
	before := len(api.seen())

	require.NoError(t, provider.connections.DestroyClient(context.Background(), set))
	require.NoError(t, provider.connections.DestroyClient(context.Background(), set), "destroying twice is safe")

	for _, err := range requestsOf(t, set) {
		require.Error(t, err)
		assert.Equal(t, "UNAUTHORIZED", resourcev2.ErrorCode(err), "what a client of a generation that ended answers")
	}
	assert.Len(t, api.seen(), before, "nothing reached the API server after the generation ended")
	assert.Error(t, registry.RequireFileIdentity(connection.ID), "the connection is no longer started")
}

func TestWithTheBrokerOffTheProviderNeverAsksTheHostForACredential(t *testing.T) {
	for _, registry := range []*credentials.Registry{nil, credentials.NewRegistry(false)} {
		api := newCredentialAPI(t)
		h := mountBroker(t) // A host that does attach a source, which a provider with the broker off never looks at.
		bindLease(t, h, leasedSecret)
		provider, spy := newCredentialProvider(t, registry)
		connection := stageConnection(t, api, &clientcmdapi.AuthInfo{Token: "file-token"})

		set, err := startClients(t, h, provider, connection)

		require.NoError(t, err)
		assert.Nil(t, set.Credential, "no hold on the broker")
		assert.EqualValues(t, 1, spy.builds.Load())
		for _, err := range requestsOf(t, set) {
			require.NoError(t, err)
		}
		for _, request := range api.seen() {
			assert.Equal(t, "Bearer file-token", request.authorization, "the identity of the kubeconfig, as before the broker")
		}
		assert.Empty(t, h.Calls(), "no Get, no Watch, no Invalidate: the host is not asked anything")
		require.NoError(t, provider.connections.DestroyClient(context.Background(), set))
	}
}

func TestARefreshOfABoundGenerationIsRefusedAndOneOfAnUnboundOneStillWorks(t *testing.T) {
	api := newCredentialAPI(t)
	h := mountBroker(t)
	bindLease(t, h, leasedSecret)
	registry := credentials.NewRegistry(true)
	provider, spy := newCredentialProvider(t, registry)
	connection := stageConnection(t, api, &clientcmdapi.AuthInfo{Token: "file-token"})
	set, err := startClients(t, h, provider, connection)
	require.NoError(t, err)
	session := resourcev2.WithSession(context.Background(), resourcev2.Session{Connection: connection})

	err = provider.connections.RefreshClient(session, set)

	require.Error(t, err)
	assert.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
	assert.EqualValues(t, 1, spy.builds.Load(), "a bound generation is not rebuilt from the kubeconfig")

	unbound := &clients.ClientSet{Credential: unboundHold{}}
	require.NoError(t, provider.connections.RefreshClient(session, unbound))
	assert.EqualValues(t, 2, spy.builds.Load())
}

type unboundHold struct{}

func (unboundHold) Close() error { return nil }
func (unboundHold) Bound() bool  { return false }

// The operations that build a client of their own from the kubeconfig (terminals, port forwards, metrics) ask the process's gate,
// which is the registry of the broker. A connection that started bound is refused them; one that started unbound, or does not use
// the broker at all, is not.
func TestTheRegistryAsTheGateRefusesTheSidePathsOfABoundConnectionAndOnlyThose(t *testing.T) {
	registry := credentials.NewRegistry(true)
	utils.SetFileIdentityGate(registry)
	t.Cleanup(func() { utils.SetFileIdentityGate(nil) })
	sidePath := func(connection *types.Connection) error {
		_, err := utils.KubeClientsFromContext(&types.PluginContext{Context: t.Context(), Connection: connection})
		return err
	}

	t.Run("bound", func(t *testing.T) {
		api := newCredentialAPI(t)
		h := mountBroker(t)
		bindLease(t, h, leasedSecret)
		provider, _ := newCredentialProvider(t, registry)
		connection := stageConnection(t, api, &clientcmdapi.AuthInfo{Token: "file-token"})
		set, err := startClients(t, h, provider, connection)
		require.NoError(t, err)

		err = sidePath(connection)

		require.Error(t, err)
		assert.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
		assert.Empty(t, api.seen(), "the kubeconfig's identity was never used")

		require.NoError(t, provider.connections.DestroyClient(context.Background(), set))
		err = sidePath(connection)
		require.Error(t, err, "a connection that is not running is not served either")
		assert.Equal(t, "UNSUPPORTED", resourcev2.ErrorCode(err))
	})

	t.Run("unbound", func(t *testing.T) {
		api := newCredentialAPI(t)
		h := mountBroker(t)
		provider, _ := newCredentialProvider(t, registry)
		connection := stageConnection(t, api, &clientcmdapi.AuthInfo{Token: "file-token"})
		_, err := startClients(t, h, provider, connection)
		require.NoError(t, err)

		require.NoError(t, sidePath(connection), "the side path builds its clients from the file, as it always did")
	})
}

// Nothing prints or records the token: not a log line, not a span, not an error that reaches a caller, not the print of the generation.
func TestTheTokenIsInNoLogNoSpanAndNoError(t *testing.T) {
	canary := "CANARY-" + strings.Repeat("c4n4ry", 4)
	sink := &logtest.RecordingSink{}
	previous := logging.Default()
	logging.SetDefault(logging.New(logging.Config{Name: "test", Level: logging.NewLevelController(logging.LevelTrace), Backend: logging.NewSinkBackend(sink)}))
	t.Cleanup(func() { logging.SetDefault(previous) })
	exporter := tracetest.NewInMemoryExporter()
	tracerProvider := sdktrace.NewTracerProvider(sdktrace.WithSyncer(exporter))
	previousTracer := otel.GetTracerProvider()
	otel.SetTracerProvider(tracerProvider)
	t.Cleanup(func() {
		otel.SetTracerProvider(previousTracer)
		require.NoError(t, tracerProvider.Shutdown(context.Background()))
	})

	api := newCredentialAPI(t)
	h := mountBroker(t)
	bindLease(t, h, canary)
	registry := credentials.NewRegistry(true)
	provider, _ := newCredentialProvider(t, registry)
	connection := stageConnection(t, api, &clientcmdapi.AuthInfo{Token: "file-token"})
	set, err := startClients(t, h, provider, connection)
	require.NoError(t, err)
	var texts []string
	for _, err := range requestsOf(t, set) {
		require.NoError(t, err)
	}
	texts = append(texts, fmt.Sprintf("%v %+v %#v", set.Credential, set.Credential, set.Credential))

	// The cluster rejects the token, and the host is told: what the caller reads of the answers, and what the plugin logs.
	api.status.Store(http.StatusUnauthorized)
	for range 3 {
		for _, err := range requestsOf(t, set) {
			require.Error(t, err)
			texts = append(texts, err.Error())
		}
	}
	require.NoError(t, provider.connections.DestroyClient(context.Background(), set))
	for _, err := range requestsOf(t, set) {
		require.Error(t, err)
		texts = append(texts, err.Error())
	}

	// A start of a connection whose credential was deleted: what the caller reads of it.
	api.status.Store(0)
	require.NoError(t, h.Remove(t.Context()))
	bindLease(t, h, canary)
	require.NoError(t, h.Withdraw(credentials.SlotAccess))
	_, err = startClients(t, h, provider, connection)
	require.Error(t, err)
	texts = append(texts, err.Error())

	for _, record := range sink.Records() {
		texts = append(texts, record.Message, fmt.Sprint(record.Fields))
	}
	for _, span := range exporter.GetSpans() {
		texts = append(texts, span.Name, fmt.Sprint(span.Attributes), fmt.Sprint(span.Events), span.Status.Description)
	}

	require.NotEmpty(t, sink.Records(), "the plugin logged what it did")
	require.NotEmpty(t, exporter.GetSpans(), "and recorded spans")
	for _, text := range texts {
		assert.NotContains(t, text, canary)
	}
	assert.Contains(t, fmt.Sprint(api.seen()), "Bearer "+canary, "the canary did reach the API server: that is what a token is for")
}
