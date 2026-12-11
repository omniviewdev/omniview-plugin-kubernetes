package auditevidence

import (
	"context"
	"path/filepath"
	"slices"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	audit "github.com/omniviewdev/plugin-sdk/pkg/audit/v1"
)

const (
	fileConnector = "audit-file"
	apiConnector  = "api-reader"
	fileLabel     = "Audit file"
	apiLabel      = "API reader"
)

func setupConnectors() []*audit.SetupConnector {
	common := func() []*audit.SetupOverrideSpec {
		return []*audit.SetupOverrideSpec{
			{Key: enabledSetting, Kind: audit.SetupOverrideKind_TOGGLE},
			{Key: sourceSetting, Kind: audit.SetupOverrideKind_TEXT},
			{Key: authoritySetting, Kind: audit.SetupOverrideKind_TEXT},
			{Key: typesSetting, Kind: audit.SetupOverrideKind_TEXT_LIST},
			{Key: namespacesSetting, Kind: audit.SetupOverrideKind_TEXT_LIST},
			{Key: unscopedSetting, Kind: audit.SetupOverrideKind_TOGGLE},
		}
	}
	return []*audit.SetupConnector{
		{Id: fileConnector, Label: fileLabel, FileKind: audit.SetupFileKind_AUDIT_LOG, OverrideSpecs: append(common(),
			&audit.SetupOverrideSpec{Key: directorySetting, Kind: audit.SetupOverrideKind_SELECTED_PARENT},
			&audit.SetupOverrideSpec{Key: filenameSetting, Kind: audit.SetupOverrideKind_SELECTED_NAME},
			&audit.SetupOverrideSpec{Key: directoryIDSetting, Kind: audit.SetupOverrideKind_TEXT},
			&audit.SetupOverrideSpec{Key: fileIDSetting, Kind: audit.SetupOverrideKind_TEXT},
		)},
		{Id: apiConnector, Label: apiLabel, FileKind: audit.SetupFileKind_API_CREDENTIAL, OverrideSpecs: append(common(),
			&audit.SetupOverrideSpec{Key: credentialSetting, Kind: audit.SetupOverrideKind_SELECTED_FILE},
			&audit.SetupOverrideSpec{Key: minikubeSetting, Kind: audit.SetupOverrideKind_TEXT},
			&audit.SetupOverrideSpec{Key: credentialIDSetting, Kind: audit.SetupOverrideKind_TEXT},
			&audit.SetupOverrideSpec{Key: podUIDSetting, Kind: audit.SetupOverrideKind_TEXT},
			&audit.SetupOverrideSpec{Key: containerSetting, Kind: audit.SetupOverrideKind_TEXT},
		)},
	}
}

func (p *provider) Materialize(ctx context.Context, req *audit.MaterializeRequest) (*audit.Materialization, error) {
	if req == nil || !identifier(req.ConnectionId) || !identifier(req.ProfileId) || !absolutePath(req.FilePath) || !baseFilename(filepath.Base(req.FilePath)) {
		return nil, audit.ErrInvalidRequest
	}
	if req.SourceId != sourceID || (req.ConnectorId != fileConnector && req.ConnectorId != apiConnector) {
		return nil, audit.ErrUnsupported
	}
	if req.ConnectionId != req.ProfileId || !validScope(req.Scope) {
		return nil, audit.ErrForbidden
	}
	var cfg profile
	err := p.withSource(ctx, req.ConnectionId, func(ctx context.Context, owner *clients.ClientSet) error {
		if req.ConnectorId == fileConnector {
			cfg.mode, cfg.directory, cfg.filename = kindSource, filepath.Dir(req.FilePath), filepath.Base(req.FilePath)
			return probeKind(&cfg)
		}
		cfg.mode, cfg.credentialPath = minikubeSource, req.FilePath
		return probeMinikube(ctx, &cfg, owner)
	})
	if err != nil {
		return nil, err
	}
	text := func(key, value string) *audit.SetupOverride {
		return &audit.SetupOverride{Key: key, Value: &audit.SetupOverride_Text{Text: value}}
	}
	toggle := func(key string, value bool) *audit.SetupOverride {
		return &audit.SetupOverride{Key: key, Value: &audit.SetupOverride_Toggle{Toggle: value}}
	}
	list := func(key string, values []string) *audit.SetupOverride {
		return &audit.SetupOverride{Key: key, Value: &audit.SetupOverride_TextList{
			TextList: &audit.SetupTextList{TextValues: slices.Sorted(slices.Values(values))},
		}}
	}
	overrides := []*audit.SetupOverride{
		toggle(enabledSetting, true), text(sourceSetting, cfg.mode), text(authoritySetting, req.Scope.Authority),
		list(typesSetting, req.Scope.Types), list(namespacesSetting, req.Scope.Scopes), toggle(unscopedSetting, req.Scope.IncludeUnscoped),
	}
	if cfg.mode == kindSource {
		overrides = append(overrides, text(directoryIDSetting, cfg.dirID), text(fileIDSetting, cfg.fileID))
	} else {
		overrides = append(overrides, text(minikubeSetting, cfg.minikube), text(credentialIDSetting, cfg.credentialID),
			text(podUIDSetting, cfg.podUID), text(containerSetting, cfg.containerID))
	}
	return &audit.Materialization{Overrides: overrides}, nil
}
