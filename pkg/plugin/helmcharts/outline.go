package helmcharts

import (
	"context"
	"slices"
	"sync"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// outlineTurn is held by the one that renders.
var outlineTurn = make(chan struct{}, 1)

// maxOutlines are held. One is small, but rendering a large chart takes a second.
const maxOutlines = 32

type outlineKey struct {
	sum, kube string
	// former is the package that a release has, when this one takes its place.
	former string
	helmreleases.OutlineRelease
}

type heldOutline struct {
	outlineKey
	*chartOutline
	change, own *chartUpgrade
}

// outlines holds what the last charts make. The same package makes the same for one Kubernetes.
type outlines struct {
	mu   sync.Mutex
	held []heldOutline // the newest at the end
}

// of answers what a package makes, and with a former one what the upgrade from that does. Without an answer to both there
// is no change.
func (o *outlines) of(ctx context.Context, former, p *opened, kube string, release helmreleases.OutlineRelease) (heldOutline, error) {
	key := outlineKey{sum: p.sum, kube: kube}
	if former != nil {
		key.former, key.OutlineRelease = former.sum, release
	}
	if found, ok := o.has(key); ok {
		return found, nil
	}
	// They take turns anyway, and the one before can have made the same.
	select {
	case outlineTurn <- struct{}{}:
		defer func() { <-outlineTurn }()
	case <-ctx.Done():
		return heldOutline{}, ctx.Err()
	}
	if found, ok := o.has(key); ok {
		return found, nil
	}
	found := heldOutline{outlineKey: key}
	var err error
	if former == nil {
		found.chartOutline, err = helmreleases.OutlineChart(ctx, p.Data, p.what.Name, p.what.Version, kube)
	} else {
		found.chartOutline, found.change, found.own, err = helmreleases.OutlineUpgrade(ctx, helmreleases.OutlinePackage{Data: former.Data, Version: former.what.Version}, helmreleases.OutlinePackage{Data: p.Data, Version: p.what.Version}, p.what.Name, kube, release)
	}
	if err != nil {
		return found, err
	}
	o.keep(found)
	return found, nil
}

func (o *outlines) has(key outlineKey) (heldOutline, bool) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if at := slices.IndexFunc(o.held, func(h heldOutline) bool { return h.outlineKey == key }); at >= 0 {
		return o.held[at], true
	}
	return heldOutline{}, false
}

// answer tells a version, and what the upgrade from the former one does.
func (o *outlines) answer(ctx context.Context, former, p *opened, kube string, release helmreleases.OutlineRelease) (map[string]any, error) {
	found, err := o.of(ctx, former, p, kube, release)
	if err == nil && former != nil && found.change == nil { // The fault can be that of the former one.
		found, err = o.of(ctx, nil, p, kube, release)
	}
	if err != nil {
		return nil, err
	}
	out := outlineAnswer(found.chartOutline, p.what)
	if found.change != nil {
		change := changeAnswer(found.change)
		if found.own != nil {
			change["own"] = map[string]any{"name": p.what.Name, "change": changeAnswer(found.own)}
		}
		out["change"] = change
	}
	return out, nil
}

// keep holds an answer. Nobody pays twice for a chart that is too large. One that failed for another reason can do better
// the next time, as when the machine was busy.
func (o *outlines) keep(found heldOutline) {
	if found.State == "failed" && found.Limit != "size" {
		return
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.held = append(o.held, found); len(o.held) > maxOutlines {
		o.held = slices.Delete(o.held, 0, 1)
	}
}

func outlineAnswer(o *chartOutline, of *helmreleases.ChartPackage) map[string]any {
	d, r := o.Data, o.Requests
	return map[string]any{
		"appVersion": of.AppVersion, "kubeVersion": of.KubeVersion, "state": o.State, "where": o.Where, "limit": o.Limit, "needs": manifests.List(o.Needs), "kube": o.Kube, "objects": int64(o.Objects),
		"kinds": each(o.Kinds, func(k chartKind) map[string]any {
			return map[string]any{"kind": k.Kind, "group": k.Group, "count": int64(k.Count), "cluster": k.Cluster, "file": k.File}
		}),
		"data":     map[string]any{"places": manifests.List(d.Places), "claims": int64(d.Claims), "bytes": d.Bytes, "unsized": int64(d.Unsized), "kept": int64(d.Kept)},
		"requests": map[string]any{"cpu": r.CPU, "memory": r.Memory, "nodeCpu": r.NodeCPU, "nodeMemory": r.NodeMemory, "containers": int64(r.Containers), "bare": int64(r.Bare), "jobs": r.Jobs},
		"images":   manifests.List(o.Images), "cluster": int64(o.Cluster), "grants": manifests.List(o.Grants), "unknown": o.Unknown, "looks": o.Looks, "strange": manifests.List(o.Strange),
		"others": each(o.Others, func(s chartSpace) map[string]any { return map[string]any{"name": s.Name, "count": int64(s.Count)} }),
	}
}

// maxTold of a list are told, and beside it how many there are.
const maxTold = 50

func changeAnswer(c *chartUpgrade) map[string]any {
	losses := func(all []chartLoss) map[string]any {
		return map[string]any{"count": int64(len(all)), "items": each(all[:min(len(all), maxTold)], func(l chartLoss) map[string]any {
			return map[string]any{"kind": l.Kind, "name": l.Name, "claims": int64(l.Claims), "asks": l.Asks}
		})}
	}
	out := map[string]any{
		"partial": c.Partial || c.Silent, "asks": c.Asks, "notInstalled": int64(c.NotInstalled), "notUpdated": int64(c.NotUpdated), "changed": int64(c.Changed), "same": manifests.List(c.Same), "deleted": losses(c.Deleted), "unknown": losses(c.Unknown), "left": losses(c.Left),
	}
	kinds, fixed, rights := make([]any, 0, len(c.Kinds)), make([]any, 0, len(c.Fixed)), make([]any, 0, len(c.Rights))
	for _, k := range c.Kinds {
		kinds = append(kinds, map[string]any{"kind": k.Kind, "group": k.Group, "file": k.File, "added": int64(k.Added), "gone": int64(k.Gone), "names": manifests.List(k.Names)})
	}
	for _, f := range c.Fixed[:min(len(c.Fixed), maxTold)] {
		fixed = append(fixed, map[string]any{"kind": f.Kind, "name": f.Name, "parts": manifests.List(f.Parts), "loses": f.Loses})
	}
	for _, r := range c.Rights[:min(len(c.Rights), maxTold)] {
		rights = append(rights, map[string]any{"grant": r.Grant, "where": r.Where, "who": r.Who})
	}
	out["kinds"], out["fixed"], out["fixedCount"], out["rights"] = kinds, fixed, int64(len(c.Fixed)), rights
	return out
}
