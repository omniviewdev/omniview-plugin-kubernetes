package resource

import (
	"crypto/sha256"
	"encoding/hex"
	"net/url"
	"path/filepath"
	"strings"

	"github.com/omniviewdev/plugin-sdk/pkg/link"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

// A context can lead to another cluster under the same names: a cluster made anew, a file written again. The data of its connection is then what it was. What
// tells the two apart is where the kubeconfig says the context leads, which the connection says of itself as its Target.
// errClusterChanged refuses a write of clients that lead to another cluster than the kubeconfig now does.
var errClusterChanged = resource.NewError("CONFLICT", "This connection now points at another cluster. Reconnect.")

// clusterTargetOf is the Target of a cluster entry, as the SDK builds it for a kubeconfig context (docs/connections.md): a digest of the server's origin and
// path, the name the server is checked for and the public keys of its authority; where no authority is stated, also the proxy it is reached through, without the
// proxy's login. It names no user and no namespace. It is empty where the entry does not say
// for certain which cluster it is: there is none, its server is no origin, or an authority is stated and none can be read from it.
func clusterTargetOf(kubeconfigDir string, cluster *clientcmdapi.Cluster) string {
	if cluster == nil {
		return ""
	}
	kind, _ := link.Core().Lookup(link.KindHTTPOrigin)
	origin, ok := kind.Normalize(cluster.Server)
	server, err := url.Parse(cluster.Server)
	if !ok || err != nil {
		return ""
	}
	parts := []string{origin, strings.TrimRight(server.EscapedPath(), "/"), cluster.TLSServerName}
	if authority := authorityOf(kubeconfigDir, cluster); len(authority) != 0 || cluster.CertificateAuthority != "" {
		digests := link.SPKIDigests(authority)
		if len(digests) == 0 {
			return ""
		}
		parts = append(parts, digests...)
	} else if cluster.ProxyURL != "" {
		proxy, err := url.Parse(cluster.ProxyURL)
		if err != nil {
			return ""
		}
		parts = append(parts, proxy.Scheme+"://"+strings.ToLower(proxy.Host))
	}
	sum := sha256.Sum256([]byte(strings.Join(parts, "\n")))
	return "sha256:" + hex.EncodeToString(sum[:])
}

// readClusterTarget is where the context of the file leads now. It is not told where the file cannot be read or says nothing of the context's cluster.
func readClusterTarget(path, contextName string) (string, bool) {
	config, err := clientcmd.LoadFromFile(path)
	if err != nil {
		return "", false
	}
	named := config.Contexts[contextName]
	if named == nil {
		return "", false
	}
	target := clusterTargetOf(filepath.Dir(path), config.Clusters[named.Cluster])
	return target, target != ""
}

// writeGuard says, for clients that are built now, which cluster they are built for and why they may no longer write. It is empty and nil where the connection
// names no cluster that could be compared.
func writeGuard(conn *types.Connection) (string, func() error) {
	path, contextName, err := kubeconfigOf(conn)
	if err != nil {
		return "", nil
	}
	built, ok := readClusterTarget(path, contextName)
	if !ok {
		return "", nil
	}
	return built, func() error {
		if now, ok := readClusterTarget(path, contextName); ok && now != built {
			return errClusterChanged
		}
		return nil
	}
}
