// Package helm adapts native Helm operations to the canonical resource boundary.
// Release identity uses exact namespace scope. Repository and chart identity use
// the local Helm client domain. Type and ID tokens stay opaque outside this adapter.
// Source cursors belong to native acquisition and provide best-effort paging,
// never host query continuation or atomic update continuity.
// Type actions use exact query scope and take the new resource name in input;
// they never construct an instance reference to authorize creation.
//
// Package helmreleases replaces this package step by step. It answers every list, page and update of a
// release already, wherever the cluster stores it. Until their step comes, these files serve the rest:
//
//   - release_resourcer.go: every write, their dry runs, the values schema, and the masked get-* actions.
//   - service.go, storage.go, request.go, value.go, observability.go: what those need, such as the storage
//     that holds the release they are about.
//   - release_facts.go, release_membership.go: the facts and member links of a release, for both packages.
//   - repo_resourcer.go, chart_resourcer.go, fetch.go, read.go: repositories and charts.
//   - register.go, catalog.go, operations.go: the types and the way in. They go last.
package helm

import (
	"context"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"go.uber.org/zap"
)

const (
	ReleaseType        = "helm:releases"
	RepositoryType     = "helm:repositories"
	ChartType          = "helm:charts"
	helmRepresentation = "helm-native-v1"
	helmLocalDomain    = "helm-client"
)

type HelmAncillary struct {
	release    *ReleaseResourcer
	repository *RepoResourcerWithActions
	chart      *ChartResourcerWithActions
}

// NewHelmAncillary returns the Helm types.
func NewHelmAncillary(log *zap.SugaredLogger) *HelmAncillary {
	return &HelmAncillary{NewReleaseResourcer(log), NewRepoResourcerWithActions(log), NewChartResourcerWithActions(log)}
}
func (h *HelmAncillary) Registrations() []resource.Registration[clients.ClientSet] {
	out := make([]resource.Registration[clients.ClientSet], 0, 3)
	for _, t := range []string{ReleaseType, RepositoryType, ChartType} {
		registration := resource.Registration[clients.ClientSet]{Type: t, Get: h.Get, Enumerate: h.Enumerate, Action: h.Action}
		registration.Actions, _ = h.GetActions(context.Background(), nil, t)
		if t != ChartType {
			registration.Mutate = h.Mutate
		}
		out = append(out, registration)
	}
	return out
}
