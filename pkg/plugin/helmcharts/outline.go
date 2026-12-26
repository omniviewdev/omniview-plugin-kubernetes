package helmcharts

import (
	"context"
	"slices"
	"sync"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// maxOutlines are held. One is small, but rendering a large chart takes a second.
const maxOutlines = 32

type outlineKey struct{ sum, kube string }

type heldOutline struct {
	outlineKey
	*chartOutline
}

// outlines holds what the last charts make. The same package makes the same for one Kubernetes.
type outlines struct {
	mu   sync.Mutex
	held []heldOutline // the newest at the end
}

func (o *outlines) of(ctx context.Context, p *opened, kube string) (map[string]any, error) {
	key := outlineKey{p.sum, kube}
	o.mu.Lock()
	at := slices.IndexFunc(o.held, func(h heldOutline) bool { return h.outlineKey == key })
	if at >= 0 {
		found := o.held[at].chartOutline
		o.mu.Unlock()
		return outlineAnswer(found), nil
	}
	o.mu.Unlock()
	found, err := helmreleases.OutlineChart(ctx, p.Data, p.what.Name, p.what.Version, kube)
	if err != nil {
		return nil, err
	}
	o.keep(key, found)
	return outlineAnswer(found), nil
}

// keep holds an answer. Nobody pays twice for a chart that is too large. One that failed for another reason can do better
// the next time, as when the machine was busy.
func (o *outlines) keep(key outlineKey, found *chartOutline) {
	if found.State == "failed" && found.Limit != "size" {
		return
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.held = append(o.held, heldOutline{key, found}); len(o.held) > maxOutlines {
		o.held = slices.Delete(o.held, 0, 1)
	}
}

func outlineAnswer(o *chartOutline) map[string]any {
	d, r := o.Data, o.Requests
	return map[string]any{
		"state": o.State, "where": o.Where, "limit": o.Limit, "needs": manifests.List(o.Needs), "kube": o.Kube, "objects": int64(o.Objects),
		"kinds": each(o.Kinds, func(k chartKind) map[string]any {
			return map[string]any{"kind": k.Kind, "group": k.Group, "count": int64(k.Count), "cluster": k.Cluster, "file": k.File}
		}),
		"data":     map[string]any{"places": manifests.List(d.Places), "claims": int64(d.Claims), "bytes": d.Bytes, "unsized": int64(d.Unsized), "kept": int64(d.Kept)},
		"requests": map[string]any{"cpu": r.CPU, "memory": r.Memory, "nodeCpu": r.NodeCPU, "nodeMemory": r.NodeMemory, "containers": int64(r.Containers), "bare": int64(r.Bare), "jobs": r.Jobs},
		"images":   manifests.List(o.Images), "cluster": int64(o.Cluster), "grants": manifests.List(o.Grants), "unknown": o.Unknown, "strange": manifests.List(o.Strange),
		"others": each(o.Others, func(s chartSpace) map[string]any { return map[string]any{"name": s.Name, "count": int64(s.Count)} }),
	}
}
