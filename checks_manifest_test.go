package kubernetes_test

import (
	"io"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
	"github.com/omniview/kubernetes/pkg/plugin/resource/resourcers"
	"github.com/omniview/kubernetes/pkg/pluginid"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	"github.com/omniviewdev/plugin-sdk/pkg/check"
	"github.com/omniviewdev/plugin-sdk/pkg/check/checktest"
	"github.com/omniviewdev/plugin-sdk/pkg/config"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/severity"
	"github.com/omniviewdev/plugin-sdk/pkg/types/capability"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

func checkNamed(t *testing.T, pack check.Pack, id string) check.Check {
	t.Helper()
	index := slices.IndexFunc(pack.Checks, func(c check.Check) bool { return c.ID == id })
	require.GreaterOrEqual(t, index, 0, "no check %s", id)
	return pack.Checks[index]
}

func workloadPack(t *testing.T) check.Pack {
	t.Helper()
	data, err := os.ReadFile("checks/workloads.yaml")
	require.NoError(t, err)
	pack, err := check.DecodePack(data)
	require.NoError(t, err)
	return pack
}

// The fixtures: a paused Deployment fires, one that is not paused is clear, and one whose body was not read is unknown.
func TestDeploymentPausedCheck(t *testing.T) {
	paused := checkNamed(t, workloadPack(t), "kubernetes/deployment.paused")
	require.Equal(t, check.MaturityStable, paused.Maturity)
	require.Equal(t, severity.Info, paused.Severity)
	require.Equal(t, check.Target{Provider: pluginid.ResourceProvider, Type: "k8s:apps/deployments"}, paused.Target)
	require.Equal(t, []check.Need{check.NeedBody}, paused.Needs)

}

// Every check of the pack against its fixtures. What keeps a Pod from running is listed by its cause, each cause a check of its own, so that a host can put
// the rows of one cause and owner together; nothing is said of the first moments of a start.
func TestWorkloadChecks(t *testing.T) {
	checktest.Run(t, packsOfManifest(t), "checks")
}

// A host runs a fix only with a dry run of it, and binds its rollback from the pack: both actions are ones that this
// plugin's Deployments have and that answer a preview.
func TestDeploymentPausedFixResumesAndCanBeUndone(t *testing.T) {
	paused := checkNamed(t, workloadPack(t), "kubernetes/deployment.paused")
	require.Len(t, paused.Fixes, 1)
	fix := paused.Fixes[0]
	require.Equal(t, "resume", fix.ID)
	require.Equal(t, &check.ActionRef{Plugin: pluginid.ID, ID: "resume"}, fix.Action)
	require.Empty(t, fix.Target, "the Deployment the finding is of")
	require.Equal(t, &check.Verify{Within: "2m"}, fix.Verify)
	require.Equal(t, &check.Rollback{Action: &check.ActionRef{Plugin: pluginid.ID, ID: "pause"}}, fix.Rollback)
	require.NotEqual(t, check.AutomationEligible, fix.Automation, "it waits for a person")

	actions, err := resourcers.NewDeploymentResourcer(zap.NewNop().Sugar()).GetActions(t.Context(), nil)
	require.NoError(t, err)
	for _, id := range []string{fix.Action.ID, fix.Rollback.Action.ID} {
		index := slices.IndexFunc(actions, func(a sdkaction.Descriptor) bool { return a.ID == id })
		require.GreaterOrEqual(t, index, 0, "no action %s", id)
		require.NotEmpty(t, actions[index].Preview, "%s answers no dry run", id)
		require.False(t, actions[index].Streaming)
	}
}

// Pod Security and the memory limits are off until a person turns them on: over public charts they are true nearly everywhere.
func TestPostureChecksAreOff(t *testing.T) {
	var off []string
	for _, pack := range packsOfManifest(t) {
		for _, c := range pack.Checks {
			if strings.HasSuffix(c.ID, ".pod-security") || strings.HasSuffix(c.ID, ".no-memory-limit") {
				off = append(off, c.ID)
				require.Equal(t, check.MaturityIncubating, c.Maturity, c.ID)
			}
		}
	}
	require.Len(t, off, 7)
}

func TestWorkloadChecksManifest(t *testing.T) {
	manifest, err := os.Open("plugin.yaml")
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, manifest.Close()) })
	var meta config.PluginMeta
	require.NoError(t, meta.Load(manifest))
	require.Contains(t, meta.Capabilities, string(capability.Checks))
	require.NotNil(t, meta.Checks)
	require.Equal(t, []string{"checks/workloads.yaml", "checks/cluster.yaml", "checks/security.yaml", "checks/risks.yaml"}, meta.Checks.Packs)
	for _, path := range meta.Checks.Packs {
		data, err := os.ReadFile(path)
		require.NoError(t, err)
		pack, err := check.DecodePack(data)
		require.NoError(t, err)
		require.Empty(t, check.Validate(meta.ID, pack), path)
	}
	require.Len(t, clusterPack(t).Checks, 8)
	require.Len(t, packsOfManifest(t)[2].Checks, 10)
	require.Len(t, packsOfManifest(t)[3].Checks, 8)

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
	require.Len(t, pack.Checks, 20)

	rule := checkNamed(t, pack, meta.ID+"/pod.restarts")
	require.Equal(t, meta.ID+"/pod.restarts", rule.ID)
	require.Equal(t, check.MaturityStable, rule.Maturity)
	require.Equal(t, check.Target{Provider: pluginid.ResourceProvider, Type: "k8s:/pods"}, rule.Target)
	require.Nil(t, rule.Each, "restarts is a Pod total, not a per-container fact")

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
