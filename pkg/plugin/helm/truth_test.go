package helm

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"helm.sh/helm/v3/pkg/action"
	"helm.sh/helm/v3/pkg/chart"
	"helm.sh/helm/v3/pkg/chartutil"
	kubefake "helm.sh/helm/v3/pkg/kube/fake"
	"helm.sh/helm/v3/pkg/release"
	"helm.sh/helm/v3/pkg/repo"
	"helm.sh/helm/v3/pkg/storage"
	"helm.sh/helm/v3/pkg/storage/driver"
)

func TestAnUpgradeSaysWhatBecomesOfTheOtherValues(t *testing.T) {
	given := map[string]interface{}{"replicas": 2}
	_, _, err := upgradeValues(map[string]interface{}{"values": given})
	require.Equal(t, "INVALID_INPUT", resource.ErrorCode(err))
	require.ErrorContains(t, err, "reuse_values")
	for _, stated := range []bool{true, false} {
		values, reuse, err := upgradeValues(map[string]interface{}{"values": given, "reuse_values": stated})
		require.NoError(t, err)
		require.Equal(t, stated, reuse)
		require.Equal(t, given, values)
	}
	// Helm keeps all of them when none is given.
	_, _, err = upgradeValues(map[string]interface{}{})
	require.NoError(t, err)
	_, _, err = upgradeValues(map[string]interface{}{"values": map[string]interface{}{"password": "<hidden>"}, "reuse_values": true})
	require.Equal(t, "INVALID_INPUT", resource.ErrorCode(err))
	require.ErrorContains(t, err, "set reuse_values")
}

func TestAnAddressIsToldWithoutItsLogin(t *testing.T) {
	for given, want := range map[string]string{
		"https://bob:hunter2@charts.example.com/stable":   "https://charts.example.com/stable",
		"https://charts.example.com/stable?token=hunter2": "https://charts.example.com/stable",
		"oci://registry.example.com/charts":               "oci://registry.example.com/charts",
		"https://bob:hunter2%zz@charts.example.com":       "",
	} {
		require.Equal(t, want, repoEntryToMap(&repo.Entry{Name: "a", URL: given})["url"], given)
	}
}

func TestAFailedRenderQuotesNoValue(t *testing.T) {
	for template, want := range map[string]string{
		`{{ fail (printf "password %s is too short" .Values.password) }}`: "execution error at",
		`{{ required .Values.password .Values.missing }}`:                 "execution error at",
	} {
		dir := t.TempDir()
		require.NoError(t, os.MkdirAll(filepath.Join(dir, "templates"), 0o700))
		require.NoError(t, os.WriteFile(filepath.Join(dir, "Chart.yaml"), []byte("apiVersion: v2\nname: demo\nversion: 1.0.0\n"), 0o600))
		require.NoError(t, os.WriteFile(filepath.Join(dir, "templates", "a.yaml"), []byte(template), 0o600))
		input, err := resource.ValueFromNative(map[string]interface{}{"chart": dir, "name": "x", "values": map[string]interface{}{"password": "hunter2"}})
		require.NoError(t, err)
		namespaces := []string{"team"}
		_, err = NewHelmAncillary(zap.NewNop().Sugar()).release.executeDryRunInstall(context.Background(), &action.Configuration{Log: func(string, ...interface{}) {}}, resource.ActionRequest{
			TypeTarget: &resource.TypeActionTarget{Type: ReleaseType, Scope: resource.QueryScope{{Dimension: "namespace", Match: resource.ScopeOneOf, Values: &namespaces}}}, Input: input,
		})
		require.ErrorContains(t, err, want)
		require.NotContains(t, err.Error(), "hunter2")
		require.Equal(t, "PROVIDER_ERROR", resource.ErrorCode(err))
	}
}

// Helm would look for the objects in the namespace of the records.
func TestAReleaseOfAnotherNamespaceIsNotChanged(t *testing.T) {
	releases := storage.Init(driver.NewMemory())
	require.NoError(t, releases.Create(&release.Release{Name: "web", Namespace: "apps", Version: 1, Info: &release.Info{Status: release.StatusDeployed}, Chart: &chart.Chart{Metadata: &chart.Metadata{Name: "web", Version: "1.0.0"}}}))
	cfg := &action.Configuration{Releases: releases, KubeClient: &kubefake.PrintingKubeClient{Out: io.Discard}, Capabilities: chartutil.DefaultCapabilities, Log: func(string, ...interface{}) {}}
	stored, err := cfg.Releases.Last("web")
	require.NoError(t, err)
	require.NoError(t, installedWhereStored(stored, "apps"))
	require.Equal(t, "UNSUPPORTED", resource.ErrorCode(installedWhereStored(stored, "flux-system")))
}

// The type has a dimension for names. A new release has none to select yet, so the host says any.
func TestANewReleaseIsPlacedByItsNamespaceAlone(t *testing.T) {
	in := resource.ScopeConstraint{Dimension: "namespace", Match: resource.ScopeOneOf, Values: &[]string{"team"}}
	action := func(scope ...resource.ScopeConstraint) resource.ActionRequest {
		return resource.ActionRequest{Action: "install", TypeTarget: &resource.TypeActionTarget{Type: ReleaseType, Scope: scope}}
	}
	for _, scope := range [][]resource.ScopeConstraint{{in}, {in, {Dimension: "name", Match: resource.ScopeAny}}} {
		namespace, err := actionNamespace(action(scope...))
		require.NoError(t, err)
		require.Equal(t, "team", namespace)
	}
	_, err := actionNamespace(action(in, resource.ScopeConstraint{Dimension: "name", Match: resource.ScopeOneOf, Values: &[]string{"web"}}))
	require.Equal(t, "INVALID_REQUEST", resource.ErrorCode(err))
}
