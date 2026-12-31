package utils

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// Everything in the plugin that opens a connection to a cluster, or a stream to a Pod, builds something from the client-go packages (or from
// Helm's, which sit on them) or reads the credential of a client that was built from the kubeconfig. This test reads every non-test file of
// the plugin and decides by what the file USES, and not by what it names: a selector of one of those packages that is a constructor of a
// client, a configuration, a transport, an executor, a dialer or a getter (typed clientsets and Helm's getters included), and a read of
// the credential or the transport of a configuration (BearerToken, Transport, ...). A reference to a type (portforward.ForwardedPort) is
// not a use. A use that is not in the lists below fails the test, and so does an entry that is not used any more.
//
//   - Upgraded streams belong to their executor and end with its context. They exist only through NewTerminalExecutor,
//     NewFiniteExecExecutor and NewPortForwarder (tied_streams.go), which require a context tied to the connection's identity.
//     Nothing else may use the packages that open them.
//   - Clients are built in the places listed under "clients", each with the reason that what it builds is tied: from the kubeconfig file
//     through KubeClientsFromContext (every request of it asks whether the identity of the connection is still the one it was built
//     under), or by the connection's generation, whose lifetime and whose credential end its clients.
//   - The credential or the transport of a configuration is read only where the list says.
//
// The limit: this is go/ast without type information (golang.org/x/tools/go/packages is not a dependency of the module). The names that a
// file selects are known, and the types of what they are selected from are not, so a client that is built from a package that is in none of
// the prefixes below, and a plain net/http request that carries a token that it got by another way than the fields named here, are not seen.
// The prefixes are those of everything the plugin builds clients from today.

// prefixes are the import paths of the packages whose constructors build a client, a configuration, a transport, an executor, a dialer or
// a getter for a cluster.
var prefixes = []string{
	"k8s.io/client-go/",
	"k8s.io/cli-runtime/",
	"k8s.io/kubectl/",
	"k8s.io/metrics/",
	"github.com/omniview/kubernetes/pkg/utils/kubeauth",
}

// helmConstructors are the packages of Helm that build what talks to a cluster, and the names that build it (Helm's constructors are
// named New): the Kubernetes client, and the settings that carry a getter of the cluster's configuration.
var helmConstructors = map[string]*regexp.Regexp{
	"helm.sh/helm/v3/pkg/kube": regexp.MustCompile(`^New`),
	"helm.sh/helm/v3/pkg/cli":  regexp.MustCompile(`^New$`),
	"helm.sh/helm/v4/pkg/kube": regexp.MustCompile(`^New`),
	"helm.sh/helm/v4/pkg/cli":  regexp.MustCompile(`^New$`),
}

// constructor is a name that builds something that talks to a cluster: a constructor of a client, a clientset, a configuration, a dialer, an
// executor, a transport, a getter or a factory (NewForConfig and the typed clientsets', NewNonInteractiveDeferredLoadingClientConfig), a
// function that is made for a configuration (RESTClientFor, HTTPClientFor, RoundTripperFor, HTTPWrappersForConfig), and the loaders of a
// kubeconfig.
var constructor = regexp.MustCompile(`^(New|Build|Load)\w*(Client|Clientset|Config|ForConfig|Dialer|Executor|RoundTripper|Transport|Getter|Factory)\w*$|^(BuildConfigFromFlags|LoadFromFile|InClusterConfig)$|^\w*(Client|Config|Transport|RoundTripper|Wrappers)For\w*$`)

// getters are the methods that hand out a cluster's configuration or client from a getter (Helm's RESTClientGetter, and the interface of
// cli-runtime): whatever reaches a cluster through one has built its own client.
var getters = map[string]bool{"RESTClientGetter": true, "ToRESTConfig": true, "ToDiscoveryClient": true, "ToRESTMapper": true, "ToRawKubeConfigLoader": true}

// credentialFields are the fields of a configuration (rest.Config) or of a bundle of clients that carry the credential or the transport of
// the clients, and that a request made by hand would be signed or sent with. The Client of a REST client is one too: a file that selects
// both rest.RESTClient and a field Client counts, as Client alone is also a name of Helm's.
var credentialFields = map[string]bool{
	"BearerToken": true, "BearerTokenFile": true, "WrapTransport": true, "Transport": true, "Dial": true,
	"HTTPClient": true, "StreamingHTTPClient": true, "AuthProvider": true, "ExecProvider": true,
}

const (
	streamsFile  = "utils/tied_streams.go"
	buildersDir  = "utils/kubeauth/"
	engine       = "plugin/helmreleases/internal/operate/"
	engineWhy    = "plans and runs changes of releases through the transport that package way hands it: that of the connection's generation, whose end closes every client that is built here"
	buildersWhy  = "the layer that builds the clients of a connection: the tie to the identity is installed here (WithRequestWrap), and so is the leased credential (WithBoundAuth)"
	helmSettings = "Helm's settings, for the paths of its repositories and caches: the cluster it acts on is the generation's (Helm's own getter, restClientGetter), and the getters are listed below"
	generationOf = "uses the clients, the configuration and the HTTP client of the connection's generation, which its lifetime and its credential tie"
)

// streamPackages are the packages that open an upgraded stream; every selector of them counts, and only streamsFile may use them.
var streamPackages = map[string]bool{
	"k8s.io/client-go/transport":                   true,
	"k8s.io/client-go/transport/spdy":              true,
	"k8s.io/client-go/transport/websocket":         true,
	"k8s.io/streaming/pkg/httpstream/spdy":         true,
	"k8s.io/apimachinery/pkg/util/httpstream/spdy": true,
}

// streamConstructors are the packages of which the constructors open a stream; only streamsFile may call them.
var streamConstructors = map[string]bool{
	"k8s.io/client-go/tools/remotecommand": true,
	"k8s.io/client-go/tools/portforward":   true,
}

// allowed is, for each use, the files that may make it and why. A key that ends in a slash is a directory.
var allowed = map[string]map[string]string{
	"streams": {
		streamsFile:                    "NewTerminalExecutor, NewFiniteExecExecutor, NewPortForwarder",
		buildersDir + "login_kinds.go": "opens no stream: the transport of the one request that asks whether the API server takes the login of the connection",
	},
	"clients": {
		streamsFile:                                "the finite Pod exec upgrade applies the TLS configuration and auth wrappers of the connection",
		buildersDir:                                buildersWhy,
		"utils/client.go":                          "KubeClientsFromContext: the one place that builds clients from the file for a side path, tied by tieToIdentity",
		"plugin/resource/client_transport.go":      "the clients of a connection's generation: tied by its lifetime and by its credential",
		"plugin/exec/native_command.go":            "the plan of a native terminal (kubectl runs in the host and the plugin cannot end it: a documented limit), refused for a connection that does not run as the file's identity",
		"plugin/resource/connections.go":           "reads the kubeconfig to list the connections: opens none",
		"plugin/resource/cluster_target.go":        "reads the kubeconfig to tell which cluster a context leads to, ahead of a write: opens none",
		"plugin/manifests/kubetest/connection.go":  "connects the tests of the modules to the API server that the same package serves: no code of the plugin imports it",
		"connid/connidtest/connidtest.go":          "builds an in-memory kubeconfig for the tests of other packages: opens nothing",
		"plugin/helm/service.go":                   "Helm " + generationOf,
		engine + "access.go":                       engineWhy,
		engine + "affected.go":                     engineWhy,
		engine + "chart.go":                        engineWhy,
		engine + "choices.go":                      engineWhy,
		engine + "compare.go":                      engineWhy,
		engine + "data.go":                         engineWhy,
		engine + "helm.go":                         engineWhy,
		engine + "install.go":                      engineWhy,
		engine + "installing.go":                   engineWhy,
		engine + "logs.go":                         engineWhy,
		engine + "object.go":                       engineWhy,
		engine + "plan.go":                         engineWhy,
		engine + "reach.go":                        engineWhy,
		engine + "recover.go":                      engineWhy,
		engine + "rights.go":                       engineWhy,
		engine + "room.go":                         engineWhy,
		engine + "starts.go":                       engineWhy,
		engine + "store.go":                        engineWhy,
		engine + "uninstall.go":                    engineWhy,
		engine + "upgrade.go":                      engineWhy,
		engine + "workshop.go":                     engineWhy,
		"plugin/helmreleases/helmtest/helmtest.go": "connects the tests of the module to a fake API server: no code of the plugin imports it",
		"plugin/helm/read.go":                      helmSettings,
		"plugin/helm/chart_search.go":              helmSettings,
		"plugin/helm/source.go":                    helmSettings,
		"plugin/helm/repo_resourcer.go":            helmSettings,
		"plugin/helm/configured.go":                helmSettings,
		"plugin/helmsources/actions.go":            helmSettings,
		"plugin/helmsources/ask.go":                helmSettings,
		"plugin/helmsources/follow.go":             helmSettings,
		"plugin/helmsources/logins.go":             helmSettings,
		"plugin/helmsources/sources.go":            helmSettings,
	},
	"credentials": {
		buildersDir:                               buildersWhy,
		streamsFile:                               "dials with the configuration's own dialer the connections of a tied upgrade, which the end of its session closes",
		"plugin/exec/pod_shell_session.go":        "refuses a generation whose configuration has a custom transport or dialer that the upgrade cannot reproduce",
		"plugin/exec/native_command.go":           "reads the kubeconfig's user to refuse an authentication that the plan of a native terminal cannot hand to kubectl",
		"plugin/resource/editor_references.go":    generationOf,
		"plugin/resource/resourcers/base.go":      generationOf,
		"plugin/resource/connection_provider.go":  "builds the generation's clients, and keeps their HTTP clients and transports",
		"plugin/metric/prometheus_read.go":        "sends its bounded reads with the HTTP client of a clientset of KubeClientsFromContext, which is tied (handler.go and cache.go)",
		"plugin/resource/native_server_tls.go":    "sends the one request that reads the TLS chain it verifies, with the HTTP client that the catalog start and refresh are handed: it " + generationOf,
		"plugin/helm/service.go":                  "Helm " + generationOf,
		"plugin/helm/release_resourcer.go":        "Helm " + generationOf,
		"plugin/helm/storage.go":                  "Helm " + generationOf,
		"plugin/helm/source.go":                   "the transport of a chart repository or a registry, with the login of that repository: it never asks a cluster",
		"plugin/helmsources/ask.go":               "refuses a request in the clear on the client of a chart registry: it never asks a cluster",
		"plugin/resource/helm_releases.go":        "leases the generation's streaming client to a change of a release, for as long as the generation lives",
		"plugin/helmreleases/internal/way/way.go": "hands the leased transport to a plan or to a run, without the login in its configuration, and refuses the writes of a plan",
		engine + "choices.go":                     engineWhy,
		engine + "data.go":                        engineWhy,
		engine + "access.go":                      engineWhy,
		engine + "affected.go":                    engineWhy,
		engine + "starts.go":                      engineWhy,
		engine + "store.go":                       engineWhy,

		"plugin/resource/resourcers/native_write_outcome.go": "looks at the client of a write to tell whether it was sent: sends nothing",
	},
}

// needs are the names that a file has to use as well, as the proof of what it, or a file that it hands clients to, is listed for.
var needs = map[string]string{
	"plugin/metric/handler.go": "KubeClientsFromContext",
	"plugin/metric/cache.go":   "KubeClientsFromContext",
}

func isAllowed(class, file string) bool {
	for entry := range allowed[class] {
		if entry == file || (strings.HasSuffix(entry, "/") && strings.HasPrefix(file, entry)) {
			return true
		}
	}
	return false
}

func hasPrefix(importPath string) bool {
	return slices.ContainsFunc(prefixes, func(prefix string) bool { return strings.HasPrefix(importPath, prefix) })
}

// uses reads the non-test files under root and returns, for each class of use, the files that make it and what they use.
func uses(t *testing.T, root string) (map[string]map[string][]string, map[string][]string) {
	t.Helper()
	found := map[string]map[string][]string{"streams": {}, "clients": {}, "credentials": {}}
	selectors := map[string][]string{} // file -> every name it selects
	record := func(class, file, name string) {
		if !slices.Contains(found[class][file], name) {
			found[class][file] = append(found[class][file], name)
		}
	}
	require.NoError(t, filepath.WalkDir(root, func(file string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() || !strings.HasSuffix(file, ".go") || strings.HasSuffix(file, "_test.go") {
			return nil
		}
		parsed, err := parser.ParseFile(token.NewFileSet(), file, nil, 0)
		require.NoError(t, err)
		local := map[string]string{} // the name an import has in this file -> its path
		for _, spec := range parsed.Imports {
			importPath := strings.Trim(spec.Path.Value, `"`)
			name := path.Base(importPath)
			if strings.HasPrefix(name, "v") && len(name) <= 3 { // a version suffix
				name = path.Base(path.Dir(importPath))
			}
			if spec.Name != nil {
				name = spec.Name.Name
			}
			local[name] = importPath
		}
		rel, err := filepath.Rel(root, file)
		require.NoError(t, err)
		rel = filepath.ToSlash(rel)
		client, restClient := false, false // whether it selects a field Client, and rest.RESTClient
		ast.Inspect(parsed, func(node ast.Node) bool {
			selector, ok := node.(*ast.SelectorExpr)
			if !ok {
				return true
			}
			name := selector.Sel.Name
			selectors[rel] = append(selectors[rel], name)
			if ident, isIdent := selector.X.(*ast.Ident); isIdent {
				if importPath, isPackage := local[ident.Name]; isPackage {
					restClient = restClient || importPath == "k8s.io/client-go/rest" && name == "RESTClient"
					switch {
					case streamPackages[importPath], streamConstructors[importPath] && strings.HasPrefix(name, "New"):
						record("streams", rel, path.Base(importPath)+"."+name)
					case hasPrefix(importPath) && constructor.MatchString(name):
						record("clients", rel, path.Base(importPath)+"."+name)
					case helmConstructors[importPath] != nil && helmConstructors[importPath].MatchString(name):
						record("clients", rel, path.Base(importPath)+"."+name)
					}
					return true
				}
			}
			if getters[name] {
				record("clients", rel, name)
			}
			if credentialFields[name] {
				record("credentials", rel, name)
			}
			client = client || name == "Client"
			return true
		})
		if client && restClient {
			record("credentials", rel, "Client")
		}
		return nil
	}))
	return found, selectors
}

func TestNoClientIsBuiltAndNoStreamOpenedAndNoCredentialReadOutsideThePlacesThatTieThem(t *testing.T) {
	found, selectors := uses(t, "..") // pkg
	for class, files := range found {
		for file, names := range files {
			sort.Strings(names)
			assert.True(t, isAllowed(class, file), "%s uses %v (%s), which builds a client, opens a stream or reads the credential of one: take what it needs from KubeClientsFromContext, and open a stream through a constructor in tied_streams.go with a context from FileIdentitySession or ClientSet.StreamContext; if this is a place whose clients something else ties, list it in allowed with why", file, names, class)
		}
		for entry := range allowed[class] {
			used := false
			for file := range files {
				used = used || entry == file || (strings.HasSuffix(entry, "/") && strings.HasPrefix(file, entry))
			}
			assert.True(t, used, "%s is allowed to use %s and does not: take it off the list", entry, class)
		}
	}
	for file, name := range needs {
		assert.Contains(t, selectors[file], name, "%s no longer uses %s, which is what ties what it builds", file, name)
	}
}

// What the guard decides by is use, and these are the files of a new side path that it has to tell apart.
func TestTheGuardDecidesByUseAndNotByName(t *testing.T) {
	dir := t.TempDir()
	write := func(name, source string) {
		require.NoError(t, writeFile(filepath.Join(dir, name), source))
	}
	write("named.go", `package p
import "k8s.io/client-go/tools/portforward"
func ports(p []portforward.ForwardedPort) int { return len(p) }`)
	write("plain.go", `package p
import (
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/remotecommand"
)
func plain(c kubernetes.Interface, r *rest.Config, o remotecommand.StreamOptions) {}`)
	write("typed.go", `package p
import corev1 "k8s.io/client-go/kubernetes/typed/core/v1"
func typed(c *rest.Config) { _, _ = corev1.NewForConfig(c) }`)
	write("helm.go", `package p
import "helm.sh/helm/v3/pkg/cli"
func getter() { _ = cli.New().RESTClientGetter() }`)
	write("token.go", `package p
func raw(b struct{ RestConfig struct{ BearerToken string } }) string { return b.RestConfig.BearerToken }`)
	write("rest.go", `package p
import "k8s.io/client-go/rest"
func signed(c rest.Interface) any { return c.(*rest.RESTClient).Client }`)
	write("stream.go", `package p
import "k8s.io/client-go/tools/portforward"
func forward() { _, _ = portforward.NewOnAddresses(nil, nil, nil, nil, nil, nil, nil) }`)

	found, _ := uses(t, dir)

	assert.Empty(t, found["clients"]["named.go"], "a file that only names a type uses nothing")
	assert.Empty(t, found["streams"]["named.go"])
	assert.Empty(t, found["clients"]["plain.go"], "and neither does one that uses the plain types")
	assert.Empty(t, found["streams"]["plain.go"])
	assert.Equal(t, []string{"v1.NewForConfig"}, found["clients"]["typed.go"], "a typed clientset is built from a package that is not k8s.io/client-go/kubernetes")
	assert.ElementsMatch(t, []string{"cli.New", "RESTClientGetter"}, found["clients"]["helm.go"], "a Helm getter builds clients")
	assert.Equal(t, []string{"BearerToken"}, found["credentials"]["token.go"], "the credential of a configuration is read")
	assert.Equal(t, []string{"Client"}, found["credentials"]["rest.go"], "and so is the HTTP client of a REST client")
	assert.Equal(t, []string{"portforward.NewOnAddresses"}, found["streams"]["stream.go"])
}

func writeFile(name, source string) error { return os.WriteFile(name, []byte(source), 0o600) }
