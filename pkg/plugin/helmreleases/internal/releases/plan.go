package releases

import (
	"encoding/json"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// Plan is what the manifest of a revision runs: the objects that decide the health of the release.
type Plan struct {
	Workloads []manifests.Planned
	// More counts those beyond manifests.MaxObjects, Skipped what names no object, and Cut says that the rest of
	// the manifest was not read. Each can hide a workload.
	More, Skipped int
	Cut           bool
}

// read answers what the manifest of a record runs, and what the plugin keeps for the facts of the release. Both come
// from one walk of the manifest.
func (r *Reader) read(body []byte, texts *manifests.Documents) (*Plan, any) {
	var stored struct{ Manifest string }
	if json.Unmarshal(body, &stored) != nil {
		return &Plan{Cut: true}, nil
	}
	out := &Plan{}
	var entries []manifests.Entry
	out.Skipped, out.Cut = texts.Each(stored.Manifest, func(e manifests.Entry) {
		entries = append(entries, e)
		switch {
		case !e.Decides():
		case len(out.Workloads) == manifests.MaxObjects:
			out.More++
		default:
			out.Workloads = append(out.Workloads, manifests.Planned{Object: e.Object, Expires: e.Expires})
		}
	})
	if out.Cut {
		entries = nil
	}
	return out, r.from.Keep(body, entries)
}
