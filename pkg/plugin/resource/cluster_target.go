package resource

import (
	"crypto/sha256"
	"fmt"
	"path/filepath"
	"sync"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

// A context can lead to another cluster under the same names: a cluster made anew, a file written again. The data of its connection is then what it was, and
// the clients that run still lead to the old one. What tells the two apart is where the kubeconfig says the context leads.
const (
	// privateClusterTarget holds, in the private data of a connection as it is read from its file, where its context leads. It goes no further than the
	// provider, which takes it out again.
	privateClusterTarget = "clusterTarget"
	// DataClusterChanged counts, in the data of a connection, how often its context was pointed at another cluster while the plugin ran. A change of it is a
	// change of what the clients are built from: the SDK ends the ones that run, and the host shows the connection as not connected.
	DataClusterChanged = "clusterChanged"
)

// errClusterChanged refuses a write of clients that lead to another cluster than the kubeconfig now does.
var errClusterChanged = resource.NewError("CONFLICT", "This connection now points at another cluster. Reconnect.")

// clusterTargetOf is where a cluster entry leads: the server, the authority it is checked by and the name it is checked for.
func clusterTargetOf(kubeconfigDir string, cluster *clientcmdapi.Cluster) string {
	if cluster == nil {
		return ""
	}
	return fmt.Sprintf("%s\n%x\n%s\n%t", cluster.Server, sha256.Sum256(authorityOf(kubeconfigDir, cluster)), cluster.TLSServerName, cluster.InsecureSkipTLSVerify)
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

// writeGuard says, for clients that are built now, why they may no longer write. It is nil where the connection names no cluster that could be compared.
func writeGuard(conn *types.Connection) func() error {
	path, contextName, err := kubeconfigOf(conn)
	if err != nil {
		return nil
	}
	built, ok := readClusterTarget(path, contextName)
	if !ok {
		return nil
	}
	return func() error {
		if now, ok := readClusterTarget(path, contextName); ok && now != built {
			return errClusterChanged
		}
		return nil
	}
}

// clusterChanges remembers where each listed connection led, to say in its data when that changed.
type clusterChanges struct {
	mu      sync.Mutex
	targets map[string]string
	times   map[string]int
}

func (c *clusterChanges) mark(connections []types.Connection) []types.Connection {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.targets == nil {
		c.targets, c.times = map[string]string{}, map[string]int{}
	}
	for i := range connections {
		connection := &connections[i]
		value, _ := connection.GetSensitiveDataKey(privateClusterTarget)
		connection.SetSensitiveData(nil)
		target, _ := value.(string)
		if target == "" {
			continue
		}
		if before, seen := c.targets[connection.ID]; seen && before != target {
			c.times[connection.ID]++
		}
		c.targets[connection.ID] = target
		if times := c.times[connection.ID]; times > 0 {
			connection.Data[DataClusterChanged] = times
		}
	}
	return connections
}
