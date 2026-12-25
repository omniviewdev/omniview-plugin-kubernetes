package helm

import (
	"context"
	"encoding/base64"
	"maps"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"helm.sh/helm/v3/pkg/cli"
	"helm.sh/helm/v3/pkg/repo"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

	"github.com/omniview/kubernetes/pkg/plugin/helmsources"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
)

func TestALoginThatAnotherServerAnsweredWasNotTried(t *testing.T) {
	act := sourceFixture(t)
	var got atomic.Int64
	elsewhere := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" {
			got.Add(1)
		}
		_, _ = w.Write([]byte(oneChart))
	}))
	defer elsewhere.Close()
	for name, asks := range map[string]bool{"at once": false, "after the login": true} {
		home := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if asks && r.Header.Get("Authorization") == "" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			http.Redirect(w, r, elsewhere.URL+"/index.yaml", http.StatusTemporaryRedirect)
		}))
		out, err := act("helm.source.probe", map[string]any{"address": home.URL, "username": "u", "password": "p4ss"})
		home.Close()
		require.NoError(t, err)
		require.NotContains(t, out, "check", name)
		require.Zero(t, got.Load(), name)
	}
}

func TestANameWithAPublicAddressDoesNotOpenTheNetwork(t *testing.T) {
	act := sourceFixture(t)
	var asked atomic.Int64
	inside := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { asked.Add(1); _, _ = w.Write([]byte(oneChart)) }))
	defer inside.Close()
	outside := httptest.NewServer(http.RedirectHandler(inside.URL+"/admin/index.yaml", http.StatusFound))
	defer outside.Close()
	former := resolveHost
	defer func() { resolveHost = former }()
	resolveHost = func(context.Context, string, string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("203.0.113.9"), netip.MustParseAddr("10.0.0.1")}, nil
	}
	out, err := act("helm.source.probe", map[string]any{"address": strings.Replace(outside.URL, "127.0.0.1", "localhost", 1)})
	require.NoError(t, err)
	require.Equal(t, "private", out["cause"])
	require.Zero(t, asked.Load())
}

func TestAddressesWhereACloudAnswersWithItsLogins(t *testing.T) {
	for _, address := range []string{"169.254.169.254", "::ffff:169.254.169.254", "fd00:ec2::254", "64:ff9b::a9fe:a9fe", "168.63.129.16", "192.0.0.192", "100.100.100.200", "fe80::1"} {
		require.True(t, linkLocal(address), address)
	}
	for _, address := range []string{"93.184.216.34", "64:ff9b::5db8:d822", "2606:4700::1111"} {
		require.True(t, !linkLocal(address) && isPublic(netip.MustParseAddr(address)), address)
	}
	require.False(t, isPublic(netip.MustParseAddr("64:ff9b::a00:1")), "10.0.0.1")
}

func TestTheLoginOfARepositoryStaysBelowItsAddress(t *testing.T) {
	var got []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" {
			got = append(got, r.URL.Path)
		}
		if r.URL.Path == "/charts/moved.tgz" {
			http.Redirect(w, r, "/other/web.tgz", http.StatusFound)
			return
		}
		if strings.HasSuffix(r.URL.Path, ".prov") {
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	for _, path := range []string{"/charts/web.tgz", "/charts/moved.tgz", "/charts2/web.tgz", "/charts/../other/web.tgz", "/other/web.tgz"} {
		_, err := fetchPackage(t.Context(), &repo.Entry{URL: server.URL + "/charts", Username: "u", Password: "p4ss", PassCredentialsAll: true}, server.URL+path)
		require.NoError(t, err, path)
	}
	require.Equal(t, []string{"/charts/web.tgz", "/charts/web.tgz.prov", "/charts/moved.tgz", "/charts/moved.tgz.prov"}, got)
	_, _ = fetchPackage(t.Context(), &repo.Entry{URL: "https://127.0.0.1/charts", Username: "u", Password: "p4ss", PassCredentialsAll: true}, server.URL+"/charts/web.tgz")
	require.Len(t, got, 4, "the index of a repository over https names an address over http")
}

func TestAChartAtAnotherAddressAsksThePerson(t *testing.T) {
	act := sourceFixture(t)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, ".prov") {
			http.NotFound(w, r)
			return
		}
		if _, _, ok := r.BasicAuth(); !ok {
			w.WriteHeader(http.StatusUnauthorized)
		}
	}))
	defer server.Close()
	entry := &repo.Entry{Name: "lab", URL: server.URL + "/artifactory/api/helm/team", Username: "u", Password: "p4ss"}
	file := repo.NewFile()
	file.Add(entry)
	require.NoError(t, file.WriteFile(repoFile(), 0o600))
	fetch := func(path string) error {
		_, err := fetchPackage(t.Context(), entry, server.URL+path)
		return err
	}
	require.ErrorContains(t, fetch("/artifactory/team/web-1.0.0.tgz"), "Login not sent: other address")
	do := func(action string, input map[string]any) (resource.Value, error) {
		about := map[string]any{"source": "repo:lab", "name": "lab"}
		maps.Copy(about, input)
		value, err := resource.ValueFromNative(about)
		require.NoError(t, err)
		return helmsources.Registration[clients.ClientSet](sourceList).Action(t.Context(), nil, resource.ActionRequest{Action: action, Input: value, TypeTarget: &resource.TypeActionTarget{
			Type: helmsources.Type, Scope: resource.QueryScope{{Dimension: "domain", Match: resource.ScopeAny}},
		}})
	}
	_, err := do("helm.source.login.allow", map[string]any{"address": server.URL})
	require.Error(t, err, "nobody asked for this address")
	_, err = do("helm.source.login.allow", map[string]any{"address": server.URL + "/artifactory/team"})
	require.NoError(t, err)
	require.NoError(t, fetch("/artifactory/team/web-1.0.0.tgz"))
	require.Error(t, fetch("/artifactory/other/web-1.0.0.tgz"), "the yes was for one address")
	_, err = act("helm.source.refresh", nil)
	require.NoError(t, err)
	_, err = do("helm.source.logout", nil)
	require.NoError(t, err)
	require.Error(t, fetch("/artifactory/team/web-1.0.0.tgz"), "a log out takes the yes back")
}

func TestAChartIsPulledInTheClearWithoutTheStoredLogin(t *testing.T) {
	act := sourceFixture(t)
	// A name of another machine: the address of this one in its network.
	addresses, err := net.InterfaceAddrs()
	require.NoError(t, err)
	var here string
	for _, one := range addresses {
		if at, err := netip.ParsePrefix(one.String()); err == nil && at.Addr().Is4() && !at.Addr().IsLoopback() && !linkLocal(at.Addr().String()) {
			here = at.Addr().String()
		}
	}
	if here == "" {
		t.Skip("this machine has no network")
	}
	var asked, got atomic.Int64
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked.Add(1)
		if r.Header.Get("Authorization") != "" {
			got.Add(1)
		}
		w.Header().Set("WWW-Authenticate", `Basic realm="x"`)
		w.WriteHeader(http.StatusUnauthorized)
	}))
	_ = server.Listener.Close()
	server.Listener, err = new(net.ListenConfig).Listen(t.Context(), "tcp", net.JoinHostPort(here, "0"))
	require.NoError(t, err)
	server.Start()
	defer server.Close()
	at := server.Listener.Addr().String()
	path := cli.New().RegistryConfig
	require.NoError(t, os.MkdirAll(filepath.Dir(path), 0o700))
	require.NoError(t, os.WriteFile(path, []byte(`{"auths":{"`+at+`":{"auth":"`+base64.StdEncoding.EncodeToString([]byte("u:p4ss"))+`"}}}`), 0o600))
	_, err = act("helm.source.add", map[string]any{"address": "oci://" + at + "/team", "name": "team", "plainHttp": true, "untested": true})
	require.NoError(t, err)
	access := sourceList.Access("oci://" + at + "/team/web")
	require.True(t, access.PlainHTTP)
	require.False(t, access.Login)
	file, err := loadRepoFile()
	require.NoError(t, err)
	_, err = fetchFromRegistry(t.Context(), file, nil, nil, "oci://"+at+"/team/web", "1.0.0", "")
	require.Error(t, err)
	require.NotZero(t, asked.Load())
	require.Zero(t, got.Load())
}

func TestAgentsDoNotRefreshARepository(t *testing.T) {
	list, err := NewRepoResourcerWithActions(zap.NewNop().Sugar()).GetActions(t.Context(), nil)
	require.NoError(t, err)
	for _, one := range list {
		require.Equal(t, one.ID == "list-charts", one.AgentEligible(), one.ID)
	}
}
