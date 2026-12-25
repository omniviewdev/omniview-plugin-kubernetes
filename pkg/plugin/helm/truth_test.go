package helm

import (
	"io"
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	"helm.sh/helm/v3/pkg/action"
	"helm.sh/helm/v3/pkg/chart"
	"helm.sh/helm/v3/pkg/chartutil"
	kubefake "helm.sh/helm/v3/pkg/kube/fake"
	"helm.sh/helm/v3/pkg/release"
	"helm.sh/helm/v3/pkg/repo"
	"helm.sh/helm/v3/pkg/storage"
	"helm.sh/helm/v3/pkg/storage/driver"
)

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
