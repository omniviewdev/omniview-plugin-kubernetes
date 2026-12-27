// Package helm adapts native Helm operations to the canonical resource boundary.
// Release identity uses exact namespace scope. Repository and chart identity use
// the local Helm client domain. Type and ID tokens stay opaque outside this adapter.
// Source cursors belong to native acquisition and provide best-effort paging,
// never host query continuation or atomic update continuity.
//
// Package helmreleases replaces this package step by step. It answers every list, page and update of a
// release already, wherever the cluster stores it. Until their step comes, these files serve the rest:
//
//   - release_resourcer.go: the values schema, and the masked get-* actions.
//   - service.go, storage.go, request.go, value.go, observability.go: what those need, such as the storage
//     that holds the release they are about.
//   - release_facts.go, release_membership.go: the facts and member links of a release, for both packages.
//   - repo_resourcer.go, chart_resourcer.go, fetch.go, read.go: repositories and charts. Package helmsources changes and
//     refreshes the repositories.
//   - chart_search.go: the search in the charts of a repository.
//   - source.go: the package of a chart, for the install and the upgrade of the other package.
//   - register.go, catalog.go, operations.go: the types and the way in. They go last.
package helm

import (
	"context"
	"sync/atomic"

	"github.com/omniview/kubernetes/pkg/plugin/helmsources"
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

// sourceList holds the sources of this machine, whatever connection asks.
var sourceList = helmsources.New(helmsources.Options{Client: repositoryClient, Refusal: refusedAddress, MaxIndex: maxIndexBytes, Listed: func(ctx context.Context, reference string) {
	if list := listVersions.Load(); list != nil {
		(*list)(ctx, reference)
	}
}})

var listVersions atomic.Pointer[func(context.Context, string)]

// ListVersions sets what lists the versions of a chart in a registry, when that is refreshed.
func ListVersions(list func(ctx context.Context, reference string)) { listVersions.Store(&list) }

// Registries are those of the list of chart sources, with an address to show, and whether that list is whole.
func Registries() ([]helmsources.Registry, bool) { return sourceList.Registries() }

// KnowChart asks a registry of the list whether its address is that of one chart.
func KnowChart(ctx context.Context, id string) bool { return sourceList.KnowChart(ctx, id) }

// SourceActions are what a person does with the list of chart sources. No connection is needed for them.
func SourceActions() *resource.PluginActionRegistration { return sourceList.Actions() }

// HubListed says that a person did not remove Artifact Hub.
func HubListed() bool { return sourceList.Hub() }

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
	out := make([]resource.Registration[clients.ClientSet], 0, 4)
	for _, t := range []string{ReleaseType, RepositoryType, ChartType} {
		registration := resource.Registration[clients.ClientSet]{Type: t, Get: h.Get, Enumerate: h.Enumerate, Action: h.Action}
		registration.Actions, _ = h.GetActions(context.Background(), nil, t)
		out = append(out, registration)
	}
	return append(out, helmsources.Registration[clients.ClientSet](sourceList))
}
