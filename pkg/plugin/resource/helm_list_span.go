package resource

import (
	"context"
	"slices"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"
)

// helmListSpan starts the span of a list of releases. It holds counts, and no name.
func helmListSpan(ctx context.Context, target resourcev2.ReadTarget) (context.Context, trace.Span) {
	named := slices.ContainsFunc(target.Scope, func(c resourcev2.ScopeConstraint) bool {
		return c.Dimension == "name" && c.Match != resourcev2.ScopeAny
	})
	return diag.Tracer().Start(ctx, "kubernetes.helm.release.list", trace.WithAttributes(attribute.Bool("named", named)))
}

func observedHelmPage(next func(context.Context, *clients.ClientSet, resourcev2.EnumerateRequest) (resourcev2.SourcePage, error)) func(context.Context, *clients.ClientSet, resourcev2.EnumerateRequest) (resourcev2.SourcePage, error) {
	return func(ctx context.Context, client *clients.ClientSet, request resourcev2.EnumerateRequest) (resourcev2.SourcePage, error) {
		ctx, span := helmListSpan(ctx, request.Target)
		page, err := next(ctx, client, request)
		span.SetAttributes(attribute.Int("items", len(page.Records)), attribute.Int("page_size", int(request.PageSize)), attribute.Bool("continued", request.Cursor != nil))
		diag.EndSpan(span, err, false)
		return page, err
	}
}

// observedHelmSource gives the start of a source the span of a list: it ends with the snapshot, or with what kept
// the source from having one. What follows can last for days.
func observedHelmSource(next func(context.Context, *clients.ClientSet, resourcev2.SourceRequest, resourcev2.SourceEmitter) error) func(context.Context, *clients.ClientSet, resourcev2.SourceRequest, resourcev2.SourceEmitter) error {
	return func(ctx context.Context, client *clients.ClientSet, request resourcev2.SourceRequest, emit resourcev2.SourceEmitter) error {
		reading, span := helmListSpan(ctx, request.Target)
		observed := &observedSnapshot{SourceEmitter: emit, span: span}
		err := next(reading, client, request, observed)
		observed.end(err)
		return err
	}
}

type observedSnapshot struct {
	resourcev2.SourceEmitter
	span  trace.Span
	items int
	ended bool
}

func (o *observedSnapshot) end(err error) {
	if !o.ended {
		o.ended = true
		o.span.SetAttributes(attribute.Int("items", o.items))
		diag.EndSpan(o.span, err, false)
	}
}

func (o *observedSnapshot) Snapshot(ctx context.Context, rows []resourcev2.SourceObservation) error {
	o.items += len(rows)
	return o.SourceEmitter.Snapshot(ctx, rows)
}

func (o *observedSnapshot) EndSnapshot(ctx context.Context, coverage resourcev2.SourceCoverage, continuity string) error {
	err := o.SourceEmitter.EndSnapshot(ctx, coverage, continuity)
	o.end(err)
	return err
}
