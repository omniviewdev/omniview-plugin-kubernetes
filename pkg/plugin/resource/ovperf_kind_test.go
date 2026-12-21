//go:build ovperf_kind

package resource

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/connid"
	v2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"k8s.io/client-go/tools/clientcmd"
)

// TestOvperfKind measures the native plugin boundary, not UI search or rendering.
func TestOvperfKind(t *testing.T) {
	path, id := os.Getenv("KUBECONFIG"), os.Getenv("OVPERF_KIND")
	if id == "" {
		t.Skip("requires an isolated ovperf kind cluster")
	}
	require.Regexp(t, `^kind-ovperf-[a-f0-9]{12}$`, id)
	require.True(t, filepath.IsAbs(path))
	config, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)
	require.Equal(t, id, config.CurrentContext)
	require.Len(t, config.Contexts, 1)
	require.Len(t, config.Clusters, 1)
	require.Len(t, config.AuthInfos, 1)
	require.Equal(t, id, config.Contexts[id].Cluster)
	require.Equal(t, id, config.Contexts[id].AuthInfo)
	cluster, user := config.Clusters[id], config.AuthInfos[id]
	require.NotNil(t, cluster)
	require.NotNil(t, user)
	require.Regexp(t, `^https://127\.0\.0\.1:[0-9]+$`, cluster.Server)
	require.True(t, cluster.ProxyURL == "" && !cluster.InsecureSkipTLSVerify && len(cluster.CertificateAuthorityData) > 0)
	require.True(t, user.Exec == nil && user.AuthProvider == nil && len(user.ClientCertificateData) > 0 && len(user.ClientKeyData) > 0)

	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	provider, err := newKubernetesProvider(zap.NewNop().Sugar(), func(string) {})
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, provider.Close()) })
	connection := types.Connection{ID: id, Name: "Disposable kind", Data: map[string]any{"kubeconfig": path, connid.DataKeyContext: id, "watchScopeMode": "all"}}
	require.NoError(t, provider.ApplyConnections(ctx, []types.Connection{connection}))
	start := time.Now()
	status, err := provider.StartConnection(ctx, id)
	require.NoError(t, err)
	require.Equal(t, types.ConnectionStatusConnected, status.Status)
	connect := time.Since(start).Microseconds()
	client := nativeBoundaryGRPCClient(t, provider)
	route := v2.AccessRoute{Connection: id}
	catalog, err := client.Catalog(ctx, v2.CatalogRequest{Route: route})
	require.NoError(t, err)
	ctx = v2.WithCatalogRevisionForRoute(ctx, catalog.Provider, route, catalog.Revision)
	samples := map[string][]int64{}
	for _, item := range []struct {
		key          string
		perNamespace int
	}{{"k8s:/pods", 32}, {"k8s:apps/deployments", 8}, {"k8s:/configmaps", 8}} {
		target := v2.ReadTarget{Route: route, Provider: catalog.Provider, Authority: "ovperf", Type: item.key}
		for _, descriptor := range catalog.Types {
			if descriptor.Type == item.key {
				target.Representation = descriptor.DefaultRepresentation
			}
		}
		require.NotEmpty(t, target.Representation)
		fixture := regexp.MustCompile(`^ovperf-[0-3]$`)
		for round := -1; round < 20; round++ {
			measure := func(op string, at time.Time) {
				if round >= 0 {
					key := item.key + "/" + op
					samples[key] = append(samples[key], time.Since(at).Microseconds())
				}
			}
			ns := fmt.Sprintf("ovperf-%d", (round+1)%4)
			for _, op := range []string{"list", "namespace"} {
				target.Scope = v2.QueryScope{{Dimension: "namespace", Match: v2.ScopeAny}, {Dimension: nativeNameDimension.Name, Match: v2.ScopeAny}}
				want := 4 * item.perNamespace
				if op == "namespace" {
					values := []string{ns}
					target.Scope[0] = v2.ScopeConstraint{Dimension: "namespace", Match: v2.ScopeOneOf, Values: &values}
					want = item.perNamespace
				}
				start = time.Now()
				page, err := client.Enumerate(ctx, v2.EnumerateRequest{Target: target, PageSize: 256})
				measure(op, start)
				require.NoError(t, err)
				seen := map[string]bool{}
				var ref v2.ResourceReference
				for _, record := range page.Records {
					addr := record.Reference.Address
					space := addr.Scope[0].Value
					if op == "namespace" {
						require.Equal(t, ns, space)
					}
					if fixture.MatchString(space) && strings.HasPrefix(addr.ID, "orders-") {
						seen[space+"/"+addr.ID] = true
						ref = record.Reference
					}
				}
				require.Len(t, seen, want)
				if op == "namespace" {
					start = time.Now()
					record, err := client.Get(ctx, v2.GetRequest{Route: route, Reference: ref, Representation: target.Representation})
					measure("get", start)
					require.NoError(t, err)
					require.Equal(t, ref.Address.ID, record.Body.Map["metadata"].Map["name"].String)
					require.Equal(t, ns, record.Body.Map["metadata"].Map["namespace"].String)
				}
			}
		}
	}
	encoded, err := json.Marshal(map[string]any{"connect_us": connect, "samples_us": samples})
	require.NoError(t, err)
	t.Logf("OVPERF_KIND %s", encoded)
}
