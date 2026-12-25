package helm

import (
	"context"
	"crypto/tls"
	"encoding/pem"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"helm.sh/helm/v3/pkg/cli"

	"github.com/omniview/kubernetes/pkg/plugin/helmsources"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
)

const oneChart = "apiVersion: v1\nentries:\n  web:\n  - {name: web, version: 1.0.0, urls: [web-1.0.0.tgz]}\n"

// sourceFixture is a list of sources in files of its own, with the client that the plugin has.
func sourceFixture(t *testing.T) func(action string, input map[string]any) (map[string]any, error) {
	t.Helper()
	cache := helmCacheFixture(t)
	t.Setenv("HELM_REGISTRY_CONFIG", filepath.Join(cache, "registry.json"))
	t.Setenv("DOCKER_CONFIG", cache)
	t.Setenv("PATH", cache) // No credential helper of this machine.
	own := t.TempDir()
	list := helmsources.New(helmsources.Options{Client: repositoryClient, Refusal: refusedAddress, MaxIndex: maxIndexBytes, Store: func() (*os.Root, error) { return os.OpenRoot(own) }})
	former := sourceList
	sourceList = list
	t.Cleanup(func() { sourceList = former })
	return func(action string, input map[string]any) (map[string]any, error) {
		value, err := resource.ValueFromNative(input)
		require.NoError(t, err)
		values := []string{helmLocalDomain}
		answer, err := helmsources.Registration[clients.ClientSet](list).Action(t.Context(), nil, resource.ActionRequest{
			Action: action, Input: value, TypeTarget: &resource.TypeActionTarget{Type: helmsources.Type, Scope: resource.QueryScope{{Dimension: "domain", Match: resource.ScopeOneOf, Values: &values}}},
		})
		if err != nil {
			return nil, err
		}
		native, err := resource.NativeFromValue(answer)
		body, _ := native.(map[string]any)
		return body, err
	}
}

func TestWhereASourceMayNotLead(t *testing.T) {
	act := sourceFixture(t)
	causeOf := func(address string, more map[string]any) string {
		input := map[string]any{"address": address}
		for name, value := range more {
			input[name] = value
		}
		out, err := act("helm.source.probe", input)
		require.NoError(t, err)
		cause, _ := out["cause"].(string)
		return cause
	}
	inside, asked := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(oneChart)) })), 0
	defer inside.Close()
	next := ""
	outside := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { asked++; http.Redirect(w, r, next, http.StatusFound) }))
	defer outside.Close()
	closed := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if next != "" {
			http.Redirect(w, r, next, http.StatusFound)
			return
		}
		_, _ = w.Write([]byte(oneChart))
	}))
	defer closed.Close()
	closed.Config.ErrorLog = nil

	for _, address := range []string{"http://169.254.169.254/latest", "https://[fe80::1]/x", "oci://169.254.169.254/x"} {
		require.Equal(t, "linkLocal", causeOf(address, nil), address)
	}
	former := resolveHost
	defer func() { resolveHost = former }()
	resolveHost = func(context.Context, string, string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("203.0.113.9")}, nil
	}
	next = inside.URL + "/index.yaml"
	require.Equal(t, "private", causeOf(strings.Replace(outside.URL, "127.0.0.1", "localhost", 1), nil), "a public name leads inside")
	next = "http://169.254.169.254/index.yaml"
	require.Equal(t, "linkLocal", causeOf(outside.URL, nil))
	next, asked = outside.URL+"/again", 0
	require.Equal(t, "redirect", causeOf(outside.URL, nil))
	require.LessOrEqual(t, asked, 11)

	next = ""
	authority := filepath.Join(t.TempDir(), "ca.pem")
	require.NoError(t, os.WriteFile(authority, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: closed.Certificate().Raw}), 0o600))
	require.Equal(t, "certificate", causeOf(closed.URL, nil))
	require.Empty(t, causeOf(closed.URL, map[string]any{"caFile": authority}))
	require.Empty(t, causeOf(closed.URL, map[string]any{"insecure": true}))
	require.NoError(t, os.WriteFile(authority, []byte("nothing"), 0o600))
	require.Equal(t, "clientCertificate", causeOf(closed.URL, map[string]any{"caFile": authority}))
	next = inside.URL + "/index.yaml"
	require.Equal(t, "redirect", causeOf(closed.URL, map[string]any{"insecure": true}), "from https to http")
}

// A registry names the server of its tokens, and that one gets the login.
func TestARegistryDoesNotSendALoginInTheClear(t *testing.T) {
	act := sourceFixture(t)
	got := 0
	tokens := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, _ *http.Request) { got++ }))
	defer tokens.Close()
	registry := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("WWW-Authenticate", `Bearer realm="`+tokens.URL+`/token",service="x"`)
		w.WriteHeader(http.StatusUnauthorized)
	}))
	registry.TLS = &tls.Config{MinVersion: tls.VersionTLS12}
	registry.StartTLS()
	defer registry.Close()
	out, err := act("helm.source.probe", map[string]any{"address": strings.Replace(registry.URL, "https", "oci", 1), "insecure": true, "username": "u", "password": "p"})
	require.NoError(t, err)
	require.Equal(t, "redirect", out["cause"])
	require.Zero(t, got)
	require.NotContains(t, out, "check")
}

// Who skips the verification of a registry does not skip that of the server of its tokens, which gets the login.
func TestAnotherServerIsAlwaysVerified(t *testing.T) {
	act := sourceFixture(t)
	var got atomic.Int64
	tokens := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		got.Add(1)
		_, _ = w.Write([]byte(`{"token":"t"}`))
	}))
	defer tokens.Close()
	asked := false
	registry := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		asked = true
		w.Header().Set("WWW-Authenticate", `Bearer realm="`+tokens.URL+`/token",service="x"`)
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer registry.Close()
	out, err := act("helm.source.probe", map[string]any{"address": strings.Replace(registry.URL, "https", "oci", 1), "insecure": true, "username": "u", "password": "p"})
	require.NoError(t, err)
	require.True(t, asked)
	require.Zero(t, got.Load())
	require.NotContains(t, out, "check")
}

func TestTheAddressDecidesTheKind(t *testing.T) {
	act := sourceFixture(t)
	index := true
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case index && r.URL.Path == "/team/index.yaml":
			_, _ = w.Write([]byte(oneChart))
		case !index && strings.HasPrefix(r.URL.Path, "/v2/"):
			w.Header().Set("Docker-Distribution-Api-Version", "registry/2.0")
			if r.URL.Path != "/v2/" {
				http.NotFound(w, r)
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	for want, address := range map[string]string{"repository": server.URL + "/team", "registry": strings.TrimPrefix(server.URL, "https") + "/team"} {
		index = want == "repository"
		address = "https" + strings.TrimPrefix(address, "https")
		out, err := act("helm.source.probe", map[string]any{"address": address, "insecure": true})
		require.NoError(t, err)
		require.Equal(t, want, out["kind"])
		require.Empty(t, out["cause"])
	}
}

func TestTheOldRefreshGoesThroughTheSources(t *testing.T) {
	act := sourceFixture(t)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(oneChart)) }))
	defer server.Close()
	_, err := act("helm.source.add", map[string]any{"address": server.URL, "name": "lab", "untested": true})
	require.NoError(t, err)
	refresh := func() error {
		_, err := NewHelmAncillary(zap.NewNop().Sugar()).Action(t.Context(), nil, resource.ActionRequest{
			Action: "refresh-repository", Input: resource.Value{Kind: "map"},
			Reference: resource.ResourceReference{Address: resource.ResourceAddress{Type: RepositoryType, ID: "lab", Scope: []resource.ScopeEntry{{Dimension: "domain", Value: helmLocalDomain}}}},
		})
		return err
	}
	require.NoError(t, refresh())
	index, err := loadIndex(t.Context(), "lab")
	require.NoError(t, err)
	require.Contains(t, index.Entries, "web")
	require.FileExists(t, filepath.Join(cli.New().RepositoryCache, "lab-charts.txt"))
	server.Close()
	require.Equal(t, "UNAVAILABLE", resource.ErrorCode(refresh()))
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	require.Error(t, sourceList.Fetch(ctx, "repo:none"))
}
