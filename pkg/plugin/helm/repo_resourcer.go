package helm

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/helmsources"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"go.uber.org/zap"
	"helm.sh/helm/v3/pkg/cli"
	"helm.sh/helm/v3/pkg/registry"
	"helm.sh/helm/v3/pkg/repo"
)

// RepoResourcer supplies the repositories of Helm for the install and the upgrade. Package helmsources changes them.
type RepoResourcer struct {
	log *zap.SugaredLogger
}

// NewRepoResourcer creates a new RepoResourcer.
func NewRepoResourcer(logger *zap.SugaredLogger) *RepoResourcer {
	return &RepoResourcer{
		log: logger.Named("HelmRepoResourcer"),
	}
}

func repoFile() string {
	settings := cli.New()
	return settings.RepositoryConfig
}

// loadRepoFile answers the repositories of the Helm client, and after them those of the plugin's own list. It is only read:
// what is written into Helm's file is read by package helmsources.
func loadRepoFile() (*repo.File, error) {
	file, err := loadHelmFile()
	if err == nil {
		file.Repositories = append(file.Repositories, sourceList.Own(file.Repositories)...)
	}
	return file, err
}

func loadHelmFile() (*repo.File, error) {
	path := repoFile()
	info, err := os.Stat(path)
	if os.IsNotExist(err) {
		return repo.NewFile(), nil
	}
	if err != nil {
		return nil, err
	}
	if info.Size() > 16<<20 {
		return nil, fmt.Errorf("Helm repositories exceed 16 MiB")
	}
	f, err := repo.LoadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return repo.NewFile(), nil
		}
		return nil, fmt.Errorf("failed to load repo file: %w", err)
	}
	return f, nil
}

// publicURL is the address of a repository without the login, the query and the tokens that a person can have put into it.
func publicURL(address string) string { return helmsources.PublicAddress(address) }

// repoEntryToMap has no login, no user name and no path of a file.
func repoEntryToMap(entry *repo.Entry) map[string]interface{} {
	repoType := "default"
	if registry.IsOCI(entry.URL) {
		repoType = "oci"
	}
	return map[string]interface{}{
		"name":                     entry.Name,
		"label":                    sourceList.Title(entry),
		"url":                      publicURL(entry.URL),
		"mark":                     helmsources.AddressMark(entry.URL),
		"type":                     repoType,
		"insecure_skip_tls_verify": entry.InsecureSkipTLSverify,
		"pass_credentials_all":     entry.PassCredentialsAll,
	}
}

// RepoResourcerWithActions combines RepoResourcer with action support.
type RepoResourcerWithActions struct {
	RepoResourcer
}

func NewRepoResourcerWithActions(logger *zap.SugaredLogger) *RepoResourcerWithActions {
	return &RepoResourcerWithActions{
		RepoResourcer: *NewRepoResourcer(logger),
	}
}

func (r *RepoResourcerWithActions) GetActions(
	_ context.Context,
	_ *clients.ClientSet,
) ([]sdkaction.Descriptor, error) {
	return []sdkaction.Descriptor{
		{
			ID:           "refresh-repository",
			Label:        "Refresh Repository",
			Description:  "Re-download the repository index",
			Icon:         "refresh",
			Scope:        sdkaction.ScopeInstance,
			Effect:       sdkaction.EffectWrite,
			Group:        "helm",
			Order:        10,
			OpenWorld:    true,
			Presentation: &sdkaction.Presentation{Primary: true, Agent: new(false)},
			ParamsSchema: &sdkaction.Schema{AdditionalProperties: new(false)},
		},
		{
			ID:          "list-charts",
			Label:       "List Charts",
			Description: "List the charts of this repository that match a search, from the index on this machine",
			Icon:        "layout-list",
			Scope:       sdkaction.ScopeInstance,
			Effect:      sdkaction.EffectRead,
			Group:       "inspection",
			Order:       10,
			ParamsSchema: &sdkaction.Schema{
				Properties: map[string]sdkaction.SchemaProperty{
					"search":      {Type: sdkaction.SchemaString, Description: "Words that the name, the description or the keywords have"},
					"kubeVersion": {Type: sdkaction.SchemaString, Description: "The Kubernetes of the cluster, to propose a version that it allows"},
					"limit":       {Type: sdkaction.SchemaInteger, Minimum: sdkaction.Number("1"), Maximum: sdkaction.Number("256"), Default: json.RawMessage(`100`), Description: "Maximum number of charts to return"},
				},
				AdditionalProperties: new(false),
			},
		},
	}, nil
}

func (r *RepoResourcerWithActions) Action(
	ctx context.Context,
	_ *clients.ClientSet,
	input resource.ActionRequest,
) (resource.Value, error) {
	switch input.Action {
	case "refresh-repository":
		return r.executeRefresh(ctx, input)
	case "list-charts":
		return r.executeListCharts(ctx, input)
	default:
		return resource.Value{}, fmt.Errorf("unknown action: %s", input.Action)
	}
}

func (r *RepoResourcerWithActions) executeRefresh(ctx context.Context, input resource.ActionRequest) (resource.Value, error) {
	file, err := loadRepoFile()
	if err != nil {
		return resource.Value{}, err
	}
	name, kind := input.Reference.Address.ID, "index"
	entry := file.Get(name)
	if entry == nil {
		return resource.Value{}, resource.NewError("NOT_FOUND", "No repository of this name is configured.")
	}
	if registry.IsOCI(entry.URL) {
		kind = "oci"
	}
	if err := traceRepoIndex(ctx, r.log, name, kind, func() error { return sourceList.Fetch(ctx, helmsources.IDOf(entry)) }); err != nil {
		return resource.Value{}, err
	}
	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"data":    map[string]interface{}{"refreshedAt": time.Now().Format(time.RFC3339)},
	})
}
