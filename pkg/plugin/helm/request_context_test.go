package helm

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	sdkresource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"helm.sh/helm/v3/pkg/action"
	"helm.sh/helm/v3/pkg/chart"
	kubefake "helm.sh/helm/v3/pkg/kube/fake"
	helmrelease "helm.sh/helm/v3/pkg/release"
	"helm.sh/helm/v3/pkg/storage"
	"helm.sh/helm/v3/pkg/storage/driver"
	helmtime "helm.sh/helm/v3/pkg/time"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	k8stypes "k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/rest"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

// The existing authenticated transport is deliberately distinguishable from
// kubeconfig bearer authentication. No AWS/exec credential provider is invoked.
type helmExistingAuthTransport struct{ base http.RoundTripper }

func (t *helmExistingAuthTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	copy := request.Clone(request.Context())
	copy.Header.Set("Authorization", "Bearer already-authenticated-transport")
	return t.base.RoundTrip(copy)
}

func TestHelmOperationContextCancelsNativeBackgroundRequestsWithoutPoisoningSharedClient(t *testing.T) {
	for _, operation := range []string{"reachability", "storage"} {
		t.Run(operation, func(t *testing.T) {
			t.Setenv("HELM_DRIVER", "secrets")
			testCtx, finish := context.WithTimeout(context.Background(), 15*time.Second)
			t.Cleanup(finish)
			entered, serverCanceled := make(chan struct{}), make(chan struct{})
			var held atomic.Bool
			server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Authorization") != "Bearer already-authenticated-transport" {
					http.Error(w, "existing authenticated transport was lost", http.StatusUnauthorized)
					return
				}
				target := (operation == "reachability" && r.URL.Path == "/version") || (operation == "storage" && strings.HasSuffix(r.URL.Path, "/secrets"))
				if target && held.CompareAndSwap(false, true) {
					close(entered)
					<-r.Context().Done()
					close(serverCanceled)
					return
				}
				w.Header().Set("Content-Type", "application/json")
				switch {
				case r.URL.Path == "/version":
					fmt.Fprint(w, `{"major":"1","minor":"35","gitVersion":"v1.35.0"}`)
				case strings.HasSuffix(r.URL.Path, "/secrets"):
					fmt.Fprint(w, `{"apiVersion":"v1","kind":"SecretList","metadata":{},"items":[]}`)
				default:
					http.Error(w, "unexpected native Helm endpoint: "+r.URL.Path, http.StatusNotFound)
				}
			}))
			t.Cleanup(server.Close)
			lifetime, retire := context.WithCancel(testCtx)
			t.Cleanup(retire)
			dir := t.TempDir()
			ca := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})
			path := filepath.Join(dir, "kubeconfig")
			config := fmt.Sprintf("apiVersion: v1\nkind: Config\nclusters:\n- name: owned\n  cluster:\n    server: %s\n    certificate-authority-data: %s\nusers:\n- name: owned\n  user:\n    token: kubeconfig-token-must-not-replace-transport\ncontexts:\n- name: owned\n  context:\n    cluster: owned\n    user: owned\ncurrent-context: owned\n", server.URL, base64.StdEncoding.EncodeToString(ca))
			require.NoError(t, os.WriteFile(path, []byte(config), 0600))
			bundle, err := kubeauth.LoadResourceKubeClients(lifetime, path, "owned")
			require.NoError(t, err)
			require.NotNil(t, bundle.HTTPClient)
			require.NotNil(t, bundle.HTTPClient.Transport)
			require.False(t, bundle.RestConfig.Insecure, "TLS verification must stay enabled")
			require.NotEmpty(t, bundle.RestConfig.CAData)
			// If Helm reconstructs authentication from this rest.Config instead of
			// using the supplied client, the real sentinel executable records it.
			marker := filepath.Join(dir, "exec-was-run")
			sentinel := filepath.Join(dir, "must-not-execute")
			require.NoError(t, os.WriteFile(sentinel, []byte("#!/bin/sh\nprintf executed > \"$HELM_EXEC_SENTINEL\"\nexit 97\n"), 0700))
			execConfig := &clientcmdapi.ExecConfig{Command: sentinel, APIVersion: "client.authentication.k8s.io/v1", InteractiveMode: clientcmdapi.NeverExecInteractiveMode, Env: []clientcmdapi.ExecEnvVar{{Name: "HELM_EXEC_SENTINEL", Value: marker}}}
			originalExec := *execConfig
			originalExec.Env = append([]clientcmdapi.ExecEnvVar(nil), execConfig.Env...)
			bundle.RestConfig.ExecProvider = execConfig
			existingTransport := &helmExistingAuthTransport{base: bundle.HTTPClient.Transport}
			bundle.HTTPClient.Transport = existingTransport
			originalTLS := bundle.RestConfig.TLSClientConfig
			originalTLS.CAData = append([]byte(nil), originalTLS.CAData...)
			originalTLS.CertData = append([]byte(nil), originalTLS.CertData...)
			originalTLS.KeyData = append([]byte(nil), originalTLS.KeyData...)
			originalTimeout := bundle.HTTPClient.Timeout
			t.Cleanup(func() {
				_, err := os.Stat(marker)
				if !os.IsNotExist(err) {
					t.Errorf("Helm reconstructed authentication and invoked exec sentinel: %v", err)
				}
			})
			operationCtx, cancelOperation := context.WithCancel(testCtx)
			t.Cleanup(cancelOperation)
			first, err := newActionConfig(operationCtx, bundle.RestConfig, bundle.HTTPClient, "owned")
			require.NoError(t, err)
			unrelated, err := newActionConfig(testCtx, bundle.RestConfig, bundle.HTTPClient, "owned")
			require.NoError(t, err)
			invoke := func(cfg *action.Configuration) error {
				if operation == "reachability" {
					return cfg.KubeClient.IsReachable()
				}
				_, err := cfg.Releases.List(func(*helmrelease.Release) bool { return true })
				return err
			}
			finished := make(chan error, 1)
			go func() { finished <- invoke(first) }()
			select {
			case <-entered:
			case <-testCtx.Done():
				t.Fatal("native Helm request did not enter owned TLS server: ", testCtx.Err())
			}
			// A separate operation sharing the original auth-aware client can
			// complete while the first operation's native Background call is held.
			require.NoError(t, invoke(unrelated))
			cancelOperation()
			select {
			case err := <-finished:
				require.Error(t, err, "Helm Background request survived operation cancellation")
			case <-testCtx.Done():
				t.Fatal("operation cancellation did not abort native Helm request: ", testCtx.Err())
			}
			select {
			case <-serverCanceled:
			case <-testCtx.Done():
				t.Fatal("owned TLS server did not observe Helm cancellation: ", testCtx.Err())
			}
			later, err := newActionConfig(testCtx, bundle.RestConfig, bundle.HTTPClient, "owned")
			require.NoError(t, err)
			require.NoError(t, later.KubeClient.IsReachable())
			_, err = later.Releases.List(func(*helmrelease.Release) bool { return true })
			require.NoError(t, err)
			require.NoError(t, invoke(unrelated), "canceled operation poisoned unrelated configuration")
			require.Same(t, existingTransport, bundle.HTTPClient.Transport, "original auth-aware transport mutated")
			require.Same(t, execConfig, bundle.RestConfig.ExecProvider, "original exec config mutated")
			require.Equal(t, originalTLS, bundle.RestConfig.TLSClientConfig, "original TLS config mutated")
			require.Equal(t, originalTimeout, bundle.HTTPClient.Timeout)
			require.Equal(t, originalExec, *bundle.RestConfig.ExecProvider, "original exec config fields mutated")
			require.Equal(t, "kubeconfig-token-must-not-replace-transport", bundle.RestConfig.BearerToken)
		})
	}
}

type helmMetadataFill struct{}

func (helmMetadataFill) Read(p []byte) (int, error) {
	for i := range p {
		p[i] = 'x'
	}
	return len(p), nil
}

// This enters through the actual targeted ancillary API and Helm Secrets storage.
// Only release-qualified metadata is read; no whole-route release scan occurs.
func TestHelmTargetSchemaReusesExistingMetadataAuthLimitsAndLifetimes(t *testing.T) {
	t.Setenv("HELM_DRIVER", "secrets")
	testCtx, finish := context.WithTimeout(context.Background(), 20*time.Second)
	t.Cleanup(finish)
	document := []byte(`{"$schema":"http://json-schema.org/draft-07/schema#","type":"object","properties":{"replicas":{"type":"integer"}}}`)
	installed := &helmrelease.Release{
		Name: "installed", Namespace: "selected", Version: 1,
		Info:  &helmrelease.Info{FirstDeployed: helmtime.Date(2026, time.November, 1, 10, 0, 0, 123, time.UTC)},
		Chart: &chart.Chart{Metadata: &chart.Metadata{Name: "installed-chart", Version: "1.0.0"}, Schema: document},
	}
	raw, err := json.Marshal(installed)
	require.NoError(t, err)
	var compressed bytes.Buffer
	compressor := gzip.NewWriter(&compressed)
	_, err = compressor.Write(raw)
	require.NoError(t, err)
	require.NoError(t, compressor.Close())
	labels := map[string]string{"owner": "helm", "name": "installed", "version": "1", "status": "deployed"}
	metadata := metav1.ObjectMeta{Name: "sh.helm.release.v1.installed.v1", Namespace: "selected", UID: "installed-storage-uid", Labels: labels}
	secret := corev1.Secret{TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "Secret"}, ObjectMeta: metadata, Type: "helm.sh/release.v1", Data: map[string][]byte{"release": []byte(base64.StdEncoding.EncodeToString(compressed.Bytes()))}}
	var metadataCalls, namedMetadataCalls, storageGets, requests atomic.Int64
	var holdNext, oversizeNext atomic.Bool
	entered, serverCanceled := make(chan struct{}, 4), make(chan struct{}, 4)
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.Header.Get("Authorization") != "Bearer already-authenticated-transport" {
			http.Error(w, "existing EKS-like authentication transport was lost", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/version":
			fmt.Fprint(w, `{"major":"1","minor":"35","gitVersion":"v1.35.0"}`)
		case (r.URL.Path == "/api/v1/secrets" || r.URL.Path == "/api/v1/namespaces/selected/secrets") && strings.Contains(r.Header.Get("Accept"), "as=PartialObjectMetadataList"):
			metadataCalls.Add(1)
			require.Equal(t, "/api/v1/namespaces/selected/secrets", r.URL.Path, "target schema must never enumerate all releases")
			require.Contains(t, r.URL.Query().Get("labelSelector"), "name=installed")
			if strings.Contains(r.URL.Query().Get("labelSelector"), "name=installed") {
				namedMetadataCalls.Add(1)
			}
			if holdNext.CompareAndSwap(true, false) {
				entered <- struct{}{}
				<-r.Context().Done()
				serverCanceled <- struct{}{}
				return
			}
			if oversizeNext.CompareAndSwap(true, false) {
				fmt.Fprint(w, `{"apiVersion":"meta.k8s.io/v1","kind":"PartialObjectMetadataList","padding":"`)
				io.CopyN(w, helmMetadataFill{}, kubeauth.ResourceResponseLimit+1)
				fmt.Fprint(w, `"}`)
				return
			}
			json.NewEncoder(w).Encode(metav1.PartialObjectMetadataList{TypeMeta: metav1.TypeMeta{APIVersion: "meta.k8s.io/v1", Kind: "PartialObjectMetadataList"}, Items: []metav1.PartialObjectMetadata{{ObjectMeta: metadata}}})
		case r.URL.Path == "/api/v1/namespaces/selected/secrets/sh.helm.release.v1.installed.v1":
			storageGets.Add(1)
			json.NewEncoder(w).Encode(secret)
		default:
			http.Error(w, "unexpected installed-schema endpoint: "+r.URL.Path, http.StatusNotFound)
		}
	}))
	t.Cleanup(server.Close)
	lifetime, retire := context.WithCancel(testCtx)
	t.Cleanup(retire)
	makeClient := func(lifetime context.Context) *clients.ClientSet {
		dir := t.TempDir()
		ca := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})
		path := filepath.Join(dir, "kubeconfig")
		config := fmt.Sprintf("apiVersion: v1\nkind: Config\nclusters:\n- name: owned\n  cluster:\n    server: %s\n    certificate-authority-data: %s\nusers:\n- name: owned\n  user:\n    token: initial-source-token\ncontexts:\n- name: owned\n  context:\n    cluster: owned\n    user: owned\ncurrent-context: owned\n", server.URL, base64.StdEncoding.EncodeToString(ca))
		require.NoError(t, os.WriteFile(path, []byte(config), 0600))
		bundle, err := kubeauth.LoadResourceKubeClients(lifetime, path, "owned")
		require.NoError(t, err)
		require.False(t, bundle.RestConfig.Insecure)
		require.NotEmpty(t, bundle.RestConfig.CAData)
		marker := filepath.Join(dir, "exec-was-run")
		sentinel := filepath.Join(dir, "must-not-execute")
		require.NoError(t, os.WriteFile(sentinel, []byte("#!/bin/sh\nprintf executed > \"$HELM_EXEC_SENTINEL\"\nexit 97\n"), 0700))
		bundle.RestConfig.BearerToken = ""
		bundle.RestConfig.BearerTokenFile = ""
		bundle.RestConfig.ExecProvider = &clientcmdapi.ExecConfig{Command: sentinel, APIVersion: "client.authentication.k8s.io/v1", InteractiveMode: clientcmdapi.NeverExecInteractiveMode, Env: []clientcmdapi.ExecEnvVar{{Name: "HELM_EXEC_SENTINEL", Value: marker}}}
		bundle.HTTPClient.Transport = &helmExistingAuthTransport{base: bundle.HTTPClient.Transport}
		t.Cleanup(func() {
			_, err := os.Stat(marker)
			if !os.IsNotExist(err) {
				t.Errorf("metadata/schema acquisition reconstructed auth and executed sentinel: %v", err)
			}
		})
		return &clients.ClientSet{Clientset: bundle.Clientset, KubeClient: bundle.Clientset, DiscoveryClient: bundle.Discovery, DynamicClient: bundle.Dynamic, RESTConfig: bundle.RestConfig, HTTPClient: bundle.HTTPClient}
	}
	client := makeClient(lifetime)
	ancillary := NewHelmAncillary(zap.NewNop().Sugar(), nil)
	session := sdkresource.Session{Connection: &types.Connection{ID: "owned-cluster"}}
	revision := helmReleaseSourceRevision(installed.Version, string(metadata.UID), installed.Info.FirstDeployed.Time)
	target := sdkresource.SchemaRequest{
		Route: sdkresource.AccessRoute{Connection: session.Connection.ID}, Type: ReleaseType,
		Target: sdkresource.SchemaTarget{Auxiliary: &sdkresource.AuxiliarySchemaTarget{
			Key: "values", SourceRevision: revision,
			Reference: sdkresource.ResourceReference{Address: sdkresource.ResourceAddress{Provider: "kubernetes", Authority: "fixture-authority", Type: ReleaseType, ID: "installed", Scope: []sdkresource.ScopeEntry{{Dimension: "namespace", Value: "selected"}}}},
		}},
	}
	acquire := func(ctx context.Context, client *clients.ClientSet) (sdkresource.SchemaBinding, error) {
		return ancillary.ResolveSchema(sdkresource.WithSession(ctx, session), client, target)
	}
	assertInstalled := func(client *clients.ClientSet) {
		binding, err := acquire(testCtx, client)
		require.NoError(t, err)
		require.Equal(t, "available", binding.State)
		require.Equal(t, sdkresource.DialectJSONSchemaDraft07, binding.Dialect)
		require.JSONEq(t, string(document), string(binding.Document))
	}
	wait := func(event <-chan struct{}, description string) {
		select {
		case <-event:
		case <-testCtx.Done():
			t.Fatal(description, ": ", testCtx.Err())
		}
	}
	assertInstalled(client)
	require.Equal(t, int64(2), metadataCalls.Load(), "named metadata must bracket the single selected release GET")
	require.Equal(t, int64(2), namedMetadataCalls.Load())
	require.Equal(t, int64(1), storageGets.Load())

	wrong := target
	auxiliary := *target.Target.Auxiliary
	wrong.Target.Auxiliary = &auxiliary
	beforeInvalid := requests.Load()
	auxiliary.Key = "another-role"
	_, err = ancillary.ResolveSchema(sdkresource.WithSession(testCtx, session), client, wrong)
	require.Equal(t, "UNSUPPORTED", sdkresource.ErrorCode(err))
	require.Equal(t, beforeInvalid, requests.Load())
	auxiliary.Key = "values"
	auxiliary.Reference.Address.ID = "installed,owner=another"
	_, err = ancillary.ResolveSchema(sdkresource.WithSession(testCtx, session), client, wrong)
	require.Equal(t, "INVALID_REQUEST", sdkresource.ErrorCode(err))
	require.Equal(t, beforeInvalid, requests.Load(), "an exact release target cannot become a broader native label selector")
	auxiliary.Reference = target.Target.Auxiliary.Reference
	staleRevision := helmReleaseSourceRevision(2, string(metadata.UID), installed.Info.FirstDeployed.Time)
	auxiliary.SourceRevision = staleRevision
	_, err = ancillary.ResolveSchema(sdkresource.WithSession(testCtx, session), client, wrong)
	require.Equal(t, "RESET_REQUIRED", sdkresource.ErrorCode(err))
	require.Equal(t, int64(1), storageGets.Load(), "wrong source revision must fail before storage payload access")

	// Hold the metadata LIST itself, not the subsequent action.Get storage GET.
	holdNext.Store(true)
	operationCtx, cancelOperation := context.WithCancel(testCtx)
	t.Cleanup(cancelOperation)
	finished := make(chan error, 1)
	go func() { _, err := acquire(operationCtx, client); finished <- err }()
	wait(entered, "metadata LIST did not enter server")
	assertInstalled(client) // An unrelated operation shares the same source client.
	cancelOperation()
	select {
	case err := <-finished:
		require.Error(t, err)
	case <-testCtx.Done():
		t.Fatal("metadata LIST ignored operation cancellation")
	}
	wait(serverCanceled, "server did not observe metadata LIST cancellation")
	assertInstalled(client)

	beforeMetadata, beforeStorage := metadataCalls.Load(), storageGets.Load()
	oversizeNext.Store(true)
	_, err = acquire(testCtx, client)
	require.Equal(t, "RESOURCE_LIMIT", sdkresource.ErrorCode(err), "metadata must reuse the pre-materialization source guard: %v", err)
	require.Equal(t, beforeMetadata+1, metadataCalls.Load(), "oversized metadata must not retry or fall back")
	require.Equal(t, beforeStorage, storageGets.Load(), "oversized metadata must not proceed to storage Get")
	assertInstalled(client)

	holdNext.Store(true)
	go func() { _, err := acquire(testCtx, client); finished <- err }()
	wait(entered, "slot-lifetime metadata request did not enter server")
	retire()
	select {
	case err := <-finished:
		require.Error(t, err)
	case <-testCtx.Done():
		t.Fatal("metadata LIST ignored source slot cancellation")
	}
	wait(serverCanceled, "server did not observe source slot cancellation")
	beforeRequests := requests.Load()
	_, err = acquire(testCtx, client)
	require.Error(t, err)
	require.Equal(t, beforeRequests, requests.Load(), "retired source issued additional metadata HTTP")
	assertInstalled(makeClient(testCtx)) // A distinct source lifetime remains usable.
}

func TestHelmTargetSchemaRejectsChangedRelease(t *testing.T) {
	for _, change := range []string{"upgrade during get", "reinstall during get", "reinstall before request", "storage replacement before request"} {
		t.Run(change, func(t *testing.T) {
			t.Setenv("HELM_DRIVER", "secrets")
			firstDeployed := helmtime.Date(2026, time.November, 1, 10, 0, 0, 123, time.UTC)
			installed := &helmrelease.Release{
				Name: "installed", Namespace: "selected", Version: 1,
				Info:  &helmrelease.Info{FirstDeployed: firstDeployed},
				Chart: &chart.Chart{Schema: []byte(`{"type":"object","properties":{"old":{"type":"string"}}}`)},
			}
			next := *installed
			next.Info = &helmrelease.Info{FirstDeployed: firstDeployed}
			next.Chart = &chart.Chart{Schema: []byte(`{"type":"object","properties":{"new":{"type":"integer"}}}`)}
			if change == "upgrade during get" {
				next.Version = 2
			} else if change != "storage replacement before request" {
				next.Info.FirstDeployed = firstDeployed.Add(time.Hour)
			}
			type snapshot struct {
				metadata metav1.ObjectMeta
				secret   corev1.Secret
			}
			store := func(rel *helmrelease.Release, uid string) *snapshot {
				raw, err := json.Marshal(rel)
				require.NoError(t, err)
				var compressed bytes.Buffer
				compressor := gzip.NewWriter(&compressed)
				_, err = compressor.Write(raw)
				require.NoError(t, err)
				require.NoError(t, compressor.Close())
				metadata := metav1.ObjectMeta{
					Name: fmt.Sprintf("sh.helm.release.v1.%s.v%d", rel.Name, rel.Version), Namespace: rel.Namespace, UID: k8stypes.UID(uid),
					Labels: map[string]string{"owner": "helm", "name": rel.Name, "version": fmt.Sprint(rel.Version), "status": "deployed"},
				}
				return &snapshot{metadata: metadata, secret: corev1.Secret{
					TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "Secret"}, ObjectMeta: metadata,
					Type: "helm.sh/release.v1", Data: map[string][]byte{"release": []byte(base64.StdEncoding.EncodeToString(compressed.Bytes()))},
				}}
			}
			before, after := store(installed, "original-storage-uid"), store(&next, "replacement-storage-uid")
			var current atomic.Pointer[snapshot]
			current.Store(before)
			var metadataCalls, storageGets atomic.Int64
			var changeOnGet atomic.Bool
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				switch {
				case r.URL.Path == "/version":
					fmt.Fprint(w, `{"major":"1","minor":"35","gitVersion":"v1.35.0"}`)
				case r.URL.Path == "/api/v1/namespaces/selected/secrets" && strings.Contains(r.Header.Get("Accept"), "as=PartialObjectMetadataList"):
					metadataCalls.Add(1)
					require.Contains(t, []string{"owner=helm", "owner=helm,name=installed"}, r.URL.Query().Get("labelSelector"))
					require.Equal(t, "256", r.URL.Query().Get("limit"))
					json.NewEncoder(w).Encode(metav1.PartialObjectMetadataList{
						TypeMeta: metav1.TypeMeta{APIVersion: "meta.k8s.io/v1", Kind: "PartialObjectMetadataList"},
						Items:    []metav1.PartialObjectMetadata{{ObjectMeta: current.Load().metadata}},
					})
				case strings.HasPrefix(r.URL.Path, "/api/v1/namespaces/selected/secrets/sh.helm.release.v1.installed.v"):
					storageGets.Add(1)
					fetched := current.Load()
					if changeOnGet.CompareAndSwap(true, false) {
						current.Store(after)
					}
					json.NewEncoder(w).Encode(fetched.secret)
				default:
					http.Error(w, "unexpected named-release endpoint: "+r.URL.Path, http.StatusNotFound)
				}
			}))
			t.Cleanup(server.Close)
			client := &clients.ClientSet{RESTConfig: &rest.Config{Host: server.URL}, HTTPClient: &http.Client{Transport: http.DefaultTransport}}
			ref := sdkresource.ResourceReference{Address: sdkresource.ResourceAddress{
				Provider: "kubernetes", Authority: "fixture-authority", Type: ReleaseType, ID: "installed",
				Scope: []sdkresource.ScopeEntry{{Dimension: "namespace", Value: "selected"}},
			}}
			session := sdkresource.Session{Connection: &types.Connection{ID: "owned-cluster"}}
			ctx := sdkresource.WithSession(context.Background(), session)
			ancillary := NewHelmAncillary(zap.NewNop().Sugar(), nil)
			record, err := ancillary.Get(ctx, client, sdkresource.GetRequest{Reference: ref})
			require.NoError(t, err)
			require.NotNil(t, record.SourceRevision)
			namespaces := []string{"selected"}
			page, err := ancillary.Enumerate(ctx, client, sdkresource.EnumerateRequest{
				Target: sdkresource.ReadTarget{
					Provider: ref.Address.Provider, Authority: ref.Address.Authority, Type: ReleaseType,
					Scope: []sdkresource.ScopeConstraint{{Dimension: "namespace", Match: sdkresource.ScopeOneOf, Values: &namespaces}},
				},
			})
			require.NoError(t, err)
			require.Len(t, page.Records, 1)
			require.Equal(t, record.SourceRevision, page.Records[0].SourceRevision, "Get and enumeration must share release revision evidence")
			if change == "reinstall before request" || change == "storage replacement before request" {
				current.Store(after)
			} else {
				changeOnGet.Store(true)
			}
			beforeMetadata, beforeStorage := metadataCalls.Load(), storageGets.Load()
			_, err = NewReleaseResourcer(zap.NewNop().Sugar()).ResolveSchema(ctx, client, sdkresource.AuxiliarySchemaTarget{
				Key: "values", Reference: ref, SourceRevision: record.SourceRevision,
			})
			require.Equal(t, "RESET_REQUIRED", sdkresource.ErrorCode(err), "changed release must not return another revision's schema: %v", err)
			if change == "upgrade during get" || change == "reinstall during get" {
				require.Equal(t, beforeStorage+1, storageGets.Load(), "only the selected release body may be read")
				require.Equal(t, beforeMetadata+2, metadataCalls.Load(), "named metadata must bracket the fixed-version GET")
			} else {
				require.Equal(t, beforeStorage, storageGets.Load(), "stale storage identity must fail before release payload access")
			}
		})
	}
}

func TestHelmTargetSchemaNativeNamedLookup(t *testing.T) {
	t.Setenv("HELM_DRIVER", "memory")
	memory := driver.NewMemory()
	memory.SetNamespace("selected")
	cfg := &action.Configuration{Releases: storage.Init(memory), KubeClient: &kubefake.PrintingKubeClient{Out: io.Discard}}
	deployed := helmtime.Date(2026, time.November, 1, 10, 0, 0, 123, time.UTC)
	firstDocument := []byte(`{"type":"object","properties":{"old":{"type":"string"}}}`)
	nextDocument := []byte(`{"type":"object","properties":{"new":{"type":"integer"}}}`)
	installed := &helmrelease.Release{
		Name: "installed", Namespace: "selected", Version: 1,
		Info: &helmrelease.Info{FirstDeployed: deployed}, Chart: &chart.Chart{Schema: firstDocument},
	}
	require.NoError(t, cfg.Releases.Create(installed))
	require.NoError(t, cfg.Releases.Create(&helmrelease.Release{
		Name: "unrelated", Namespace: "selected", Version: 99,
		Info: &helmrelease.Info{FirstDeployed: deployed}, Chart: &chart.Chart{Schema: []byte(`{`)},
	}))
	target := sdkresource.AuxiliarySchemaTarget{
		Key: "values",
		Reference: sdkresource.ResourceReference{Address: sdkresource.ResourceAddress{
			Provider: "kubernetes", Authority: "fixture-authority", Type: ReleaseType, ID: "installed",
			Scope: []sdkresource.ScopeEntry{{Dimension: "namespace", Value: "selected"}},
		}},
	}
	ctx := context.Background()
	assertCurrent := func(document []byte) *string {
		t.Helper()
		snapshot, err := getNamedRelease(ctx, nil, cfg, "selected", "installed", nil)
		require.NoError(t, err)
		record, err := helmReleaseRecord(target.Reference, snapshot)
		require.NoError(t, err)
		require.NotNil(t, record.SourceRevision)
		target.SourceRevision = record.SourceRevision
		binding, err := resolveNamedReleaseSchema(ctx, nil, cfg, target)
		require.NoError(t, err)
		require.Equal(t, "available", binding.State)
		require.JSONEq(t, string(document), string(binding.Document))
		return record.SourceRevision
	}
	firstRevision := assertCurrent(firstDocument)

	upgraded := *installed
	upgraded.Version = 2
	upgraded.Chart = &chart.Chart{Schema: nextDocument}
	require.NoError(t, cfg.Releases.Create(&upgraded))
	_, err := resolveNamedReleaseSchema(ctx, nil, cfg, target)
	require.Equal(t, "RESET_REQUIRED", sdkresource.ErrorCode(err))
	assertCurrent(nextDocument)

	_, err = cfg.Releases.Delete("installed", 1)
	require.NoError(t, err)
	_, err = cfg.Releases.Delete("installed", 2)
	require.NoError(t, err)
	reinstalled := *installed
	reinstalled.Info = &helmrelease.Info{FirstDeployed: deployed.Add(time.Hour)}
	reinstalled.Chart = &chart.Chart{Schema: nextDocument}
	require.NoError(t, cfg.Releases.Create(&reinstalled))
	target.SourceRevision = firstRevision
	_, err = resolveNamedReleaseSchema(ctx, nil, cfg, target)
	require.Equal(t, "RESET_REQUIRED", sdkresource.ErrorCode(err), "native driver reinstall must not reuse version 1 evidence")
	assertCurrent(nextDocument)

	reinstalled.Info = &helmrelease.Info{}
	require.NoError(t, cfg.Releases.Update(&reinstalled))
	target.SourceRevision = nil
	binding, err := resolveNamedReleaseSchema(ctx, nil, cfg, target)
	require.NoError(t, err)
	require.Equal(t, "unavailable", binding.State, "missing native generation cannot become schema evidence")
}
