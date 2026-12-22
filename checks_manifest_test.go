package kubernetes_test

import (
	"io"
	"os"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
	"github.com/omniview/kubernetes/pkg/pluginid"
	"github.com/omniviewdev/plugin-sdk/pkg/check"
	"github.com/omniviewdev/plugin-sdk/pkg/config"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types/capability"
	"github.com/stretchr/testify/require"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

func TestWorkloadChecksManifest(t *testing.T) {
	manifest, err := os.Open("plugin.yaml")
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, manifest.Close()) })
	var meta config.PluginMeta
	require.NoError(t, meta.Load(manifest))
	require.Contains(t, meta.Capabilities, string(capability.Checks))
	require.NotNil(t, meta.Checks)
	require.Equal(t, []string{"checks/workloads.yaml"}, meta.Checks.Packs)

	file, err := os.OpenInRoot(".", meta.Checks.Packs[0])
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, file.Close()) })
	info, err := file.Stat()
	require.NoError(t, err)
	require.True(t, info.Mode().IsRegular())
	data, err := io.ReadAll(file)
	require.NoError(t, err)
	pack, err := check.DecodePack(data)
	require.NoError(t, err)
	require.Empty(t, check.Validate(meta.ID, pack))
	require.Len(t, pack.Checks, 1)

	rule := pack.Checks[0]
	require.Equal(t, meta.ID+"/pod.restarts", rule.ID)
	require.Equal(t, check.MaturityStable, rule.Maturity)
	require.Equal(t, check.Target{Provider: pluginid.ResourceProvider, Type: "k8s:/pods"}, rule.Target)
	require.Empty(t, rule.Needs)
	require.Empty(t, rule.Clock)
	require.Nil(t, rule.Each, "restarts is a Pod total, not a per-container fact")
	require.Equal(t, "self.facts."+facts.Restarts+" > 5.0", rule.When)

	// Neither container crosses the threshold on its own. The check must be
	// able to read the numeric total directly from the admitted Pod facts.
	extractor := facts.NewNative("", "pods", "Pod", facts.NewKinds(0)).For(rule.Target.Provider, "cluster")
	pod := &unstructured.Unstructured{Object: map[string]any{
		"status": map[string]any{"containerStatuses": []any{
			map[string]any{"name": "app", "restartCount": int64(3)},
			map[string]any{"name": "sidecar", "restartCount": int64(3)},
		}},
	}}
	derived := resource.Derive[*unstructured.Unstructured](extractor, pod)
	require.NotNil(t, derived)
	descriptor := resource.ResourceType{Type: rule.Target.Type, Facts: extractor.Fields()}
	require.NoError(t, resource.ValidateDerivedFacts(descriptor, *derived))
	require.Equal(t, resource.NumberFact(6), derived.Facts[facts.Restarts])
}
