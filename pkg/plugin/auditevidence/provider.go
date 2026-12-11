package auditevidence

import (
	"context"
	"crypto/rand"
	"errors"
	"slices"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/pluginid"
	audit "github.com/omniviewdev/plugin-sdk/pkg/audit/v1"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/sdk"
	"github.com/omniviewdev/plugin-sdk/settings"
	"google.golang.org/grpc/status"
)

const (
	sourceID    = "kubernetes-audit"
	maxRange    = 24 * time.Hour
	maxRows     = 100
	readTimeout = 4 * time.Second
	maxActive   = 4
)

type provider struct {
	settings    settings.Provider
	borrower    clients.Borrower
	revisionKey [32]byte
	active      chan struct{}
}

func newProvider(settings settings.Provider, borrower clients.Borrower) *provider {
	p := &provider{settings: settings, borrower: borrower, active: make(chan struct{}, maxActive)}
	rand.Read(p.revisionKey[:])
	return p
}

// Register installs Kubernetes' optional evidence adapter on the managed SDK
// transport. Its owner lease is only for lifecycle and endpoint metadata.
func Register(plugin *sdk.Plugin, borrower clients.Borrower) error {
	return audit.RegisterPlugin(plugin, newProvider(plugin.SettingsProvider, borrower))
}

func modes() []audit.Mode {
	return []audit.Mode{audit.Mode_RESOURCE, audit.Mode_ACTOR_REF, audit.Mode_LITERAL_EXACT}
}

func (p *provider) Describe(ctx context.Context, req *audit.DescribeRequest) (*audit.Description, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !slices.Contains(req.GetSupportedMajors(), uint32(1)) {
		return nil, audit.ErrIncompatible
	}
	if req.Profile == nil {
		source := &audit.Source{
			Id: sourceID, Label: "Kubernetes API audit", Modes: modes(), ResourceMatch: audit.MatchPrecision_INCARNATION,
			MaxRangeSeconds: uint32(maxRange.Seconds()), MaxRows: maxRows,
		}
		if localFilesSupported {
			source.SetupConnectors, source.SetupEnabledKey = setupConnectors(), enabledSetting
		}
		return &audit.Description{Major: 1, Sources: []*audit.Source{source}}, nil
	}
	if req.Profile.SourceId != sourceID {
		return nil, audit.ErrNotConfigured
	}
	cfg, err := p.profile(req.Profile.ProfileId)
	if err != nil {
		return nil, err
	}
	label := fileLabel
	if cfg.mode == minikubeSource {
		label = apiLabel
	}
	return &audit.Description{Major: 1, Profile: &audit.ProfileReceipt{
		SourceId: sourceID, ProfileId: cfg.id, Revision: cfg.revision, Label: label, ActorRealm: cfg.realm, Modes: modes(),
		Scope: cfg.scope, ResourceMatch: audit.MatchPrecision_INCARNATION, MaxRangeSeconds: uint32(maxRange.Seconds()), MaxRows: maxRows,
	}}, nil
}

func (p *provider) Query(ctx context.Context, req *audit.QueryRequest, out *audit.PageWriter) error {
	if req == nil || req.Major != 1 || req.SourceId != sourceID || req.ProfileRevision == "" ||
		req.Limit == 0 || req.Limit > maxRows || req.Window.GetFrom() == nil || req.Window.GetTo() == nil ||
		req.Window.From.CheckValid() != nil || req.Window.To.CheckValid() != nil {
		return audit.ErrInvalidRequest
	}
	if req.SnapshotId != "" || len(req.Continuation) != 0 {
		return audit.ErrResetRequired
	}
	from, to := req.Window.From.AsTime(), req.Window.To.AsTime()
	if !from.Before(to) || to.Sub(from) > maxRange {
		return audit.ErrInvalidRequest
	}
	cfg, err := p.profile(req.ProfileId)
	if err != nil {
		return err
	}
	if cfg.revision != req.ProfileRevision {
		return audit.ErrResetRequired
	}
	if !containsScope(cfg.scope, req.Scope) {
		return audit.ErrForbidden
	}
	if err = validSelector(cfg, req); err != nil {
		return err
	}
	capture := newCollector(req, cfg.realm, from, to)
	err = p.withSource(ctx, cfg.id, func(ctx context.Context, owner *clients.ClientSet) error {
		if err := p.checkCurrent(cfg); err != nil {
			return err
		}
		var err error
		switch cfg.mode {
		case kindSource:
			err = captureKind(ctx, cfg, capture)
		case minikubeSource:
			err = captureMinikube(ctx, cfg, owner, capture)
		}
		if guard := p.checkCurrent(cfg); guard != nil {
			return guard
		}
		return err
	})
	if err != nil {
		return err
	}
	if err := out.Begin(rand.Text(), capture.coverage()); err != nil {
		return err
	}
	for _, row := range capture.rows {
		if !out.Add(row, audit.Unresumable()) {
			return nil
		}
	}
	out.Finish()
	return nil
}

func (p *provider) withSource(ctx context.Context, connection string, run func(context.Context, *clients.ClientSet) error) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case p.active <- struct{}{}:
		defer func() { <-p.active }()
	default:
		return audit.ErrResourceLimit
	}
	ctx, cancel := context.WithTimeout(ctx, readTimeout)
	defer cancel()
	err := p.borrower(ctx, resourcev2.AccessRoute{Connection: connection}, func(ctx context.Context, owner *clients.ClientSet) error {
		if owner == nil {
			return audit.ErrUnavailable
		}
		ctx, done := owner.StreamContext(ctx)
		defer done()
		if err := ctx.Err(); err != nil {
			return err
		}
		err := run(ctx, owner)
		if guard := ctx.Err(); guard != nil {
			return guard
		}
		return err
	})
	if guard := ctx.Err(); guard != nil {
		return guard
	}
	if err != nil {
		if _, typed := status.FromError(err); !typed && !errors.Is(err, context.Canceled) && !errors.Is(err, context.DeadlineExceeded) {
			return audit.ErrUnavailable
		}
	}
	return err
}

func (p *provider) checkCurrent(pinned profile) error {
	current, err := p.profile(pinned.id)
	if errors.Is(err, audit.ErrNotConfigured) {
		return audit.ErrResetRequired
	}
	if err != nil {
		return err
	}
	if current.revision != pinned.revision {
		return audit.ErrResetRequired
	}
	return nil
}

func containsScope(allowed, requested *audit.Scope) bool {
	if !validScope(requested) || allowed.Authority != requested.Authority || (requested.IncludeUnscoped && !allowed.IncludeUnscoped) {
		return false
	}
	for _, t := range requested.Types {
		if !slices.Contains(allowed.Types, t) {
			return false
		}
	}
	for _, s := range requested.Scopes {
		if !slices.Contains(allowed.Scopes, s) {
			return false
		}
	}
	return true
}

func allowsTarget(s *audit.Scope, typ, scope string) bool {
	return slices.Contains(s.Types, typ) && ((scope == "" && s.IncludeUnscoped) || (scope != "" && slices.Contains(s.Scopes, scope)))
}

func validSelector(cfg profile, req *audit.QueryRequest) error {
	switch selector := req.Selector.(type) {
	case *audit.QueryRequest_Resource:
		r := selector.Resource
		if r == nil || !identifier(r.Id) || (r.Incarnation != "" && !identifier(r.Incarnation)) {
			return audit.ErrInvalidRequest
		}
		if r.Provider != pluginid.ResourceProvider || r.Authority != cfg.scope.Authority || !allowsTarget(req.Scope, r.Type, r.Scope) {
			return audit.ErrForbidden
		}
	case *audit.QueryRequest_Actor:
		a := selector.Actor
		if a == nil || !identifier(a.Subject) || !actorRole(a.Role) {
			return audit.ErrInvalidRequest
		}
		if a.Realm != cfg.realm {
			return audit.ErrForbidden
		}
	case *audit.QueryRequest_Literal:
		a := selector.Literal
		if a == nil || !identifier(a.Value) || !actorRole(a.Role) {
			return audit.ErrInvalidRequest
		}
	default:
		return audit.ErrInvalidRequest
	}
	return nil
}

func actorRole(role audit.ActorRole) bool {
	return role == 0 || role == audit.ActorRole_AUTHENTICATED || role == audit.ActorRole_EFFECTIVE
}
