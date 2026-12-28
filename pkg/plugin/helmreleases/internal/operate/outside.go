package operate

import (
	"cmp"
	"context"
	"net/http"
	"slices"
	"sync/atomic"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/way"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

const (
	// outsideWithin is the time to read who wrote to the objects of a release. What has no answer by then is not read.
	outsideWithin = 5 * time.Second
	maxWrites     = 200
	maxStored     = 100
	// aheadOfUs is how far a time may lie after now.
	aheadOfUs = time.Minute
	// sameClock is a difference between two clocks that nobody can tell, as an answer has its time in whole seconds.
	sameClock = 2 * time.Second
)

// ofCluster are the names that the parts of Kubernetes itself write under. The controllers for claims, for the number of Pods and for
// endpoints have that of the program that they run in.
var ofCluster = []string{"kube-controller-manager", "cloud-controller-manager", "kube-scheduler", "kube-apiserver", "kubelet", "k3s", "clusterrole-aggregation-controller"}

// clock is how far the clock of the API server goes before this one. The host has the times of the Pods by its own clock.
type clock struct{ ahead atomic.Int64 }

func (c *clock) hear(head http.Header) {
	at, err := http.ParseTime(head.Get("Date"))
	if err != nil {
		return
	}
	ahead := time.Until(at.Add(time.Second / 2))
	if ahead.Abs() < sameClock {
		ahead = 0
	}
	c.ahead.Store(int64(ahead))
}

// here is a time of the cluster by the clock of this machine.
func (c *clock) here(at time.Time) time.Time { return at.Add(-time.Duration(c.ahead.Load())) }

// write is the last time that one program wrote to one object.
type write struct {
	manifests.Object
	id, by string
	at     time.Time // zero, where the time cannot be true
	places []string
	more   int
	// cluster says that a part of Kubernetes wrote it, and nobody from outside.
	cluster bool
}

// Outside answers which programs beside Helm wrote to the objects of a stored revision, as the cluster keeps it: the last
// write of each program to each object, where it still holds a field. It reads each object once and writes nothing. The name
// is what a program says of itself.
func (o *Operations) Outside(ctx context.Context, from host.Connection, key Key, revision int, storage string) (answer map[string]any, err error) {
	err = within(ctx, from, func(ctx context.Context, access way.Looking) error {
		ends, cancel := context.WithTimeout(ctx, outsideWithin)
		defer cancel()
		by := new(clock)
		w := &work{ctx: ends, from: access.Hearing(by.hear), key: key, op: rollbacks, Options: Options{To: revision, Storage: storage}}
		if err := w.open(); err != nil {
			return err
		}
		defer context.AfterFunc(ends, func() { w.dry.close(ends.Err()) })()
		if w.target == nil {
			return notReadable(revision)
		}
		all, err := w.comparable()
		if err != nil {
			return err
		}
		found := make([][]write, len(all))
		_ = each(ends, len(all), func(i int) { found[i] = w.outside(all[i], by) })
		if ctx.Err() != nil {
			return ctx.Err()
		}
		answer = outsideAnswer(all, slices.Concat(found...), revision)
		stored := make([]any, min(len(w.stored), maxStored))
		for i := range stored {
			stored[i] = map[string]any{"revision": int64(w.stored[i].revision), "at": stamp(by.here(w.stored[i].made))}
		}
		answer["stored"] = stored
		return nil
	})
	return answer, err
}

// outside reads one object, and leaves a state behind only where it was read.
func (w *work) outside(c *compared, by *clock) (out []write) {
	if c.info == nil {
		return nil
	}
	live, err := read(c.info)
	switch {
	case apierrors.IsNotFound(err):
		c.state = absent
		return nil
	case err != nil:
		if at := whereIs(&object{Object: c.Object, gvr: c.info.Mapping.Resource}); explain(err, at).denied {
			c.needs = "get " + at
		}
		return nil
	}
	c.is, c.state = live, asStored
	if other, _ := owner(live, w.key.Name, w.key.Namespace); other != "" {
		c.state = taken // What happens to it is no part of this release.
		return nil
	}
	born, _ := metadataIn(live)["creationTimestamp"].(string)
	made, _ := time.Parse(time.RFC3339, born)
	for _, writer := range manifests.WritersOf(live) {
		if manifests.WritesForHelm(writer.Name) {
			continue
		}
		places, more := manifests.Written(c.Object, writer)
		if len(places) == 0 {
			continue
		}
		if at := writer.At; at.Before(made) || by.here(at).After(time.Now().Add(aheadOfUs)) {
			writer.At = time.Time{}
		} else {
			writer.At = by.here(at)
		}
		out = append(out, write{c.Object, c.id, writer.Name, writer.At, places, more, slices.Contains(ofCluster, writer.Name)})
	}
	return out
}

func outsideAnswer(all []*compared, writes []write, revision int) map[string]any {
	slices.SortStableFunc(writes, func(a, b write) int {
		return cmp.Or(b.at.Compare(a.at), a.Compare(b.Object), cmp.Compare(a.by, b.by))
	})
	// Where there are too many, what the cluster wrote goes first.
	if len(writes) > maxWrites {
		slices.SortStableFunc(writes, func(a, b write) int {
			switch {
			case a.cluster == b.cluster:
				return 0
			case a.cluster:
				return 1
			}
			return -1
		})
	}
	told := make([]any, min(len(writes), maxWrites))
	for i := range told {
		it := writes[i]
		one := map[string]any{"id": it.id, "apiVersion": it.APIVersion, "kind": it.Kind, "name": it.Name, "namespace": it.Namespace, "by": it.by, "fields": manifests.List(it.places), "moreFields": int64(it.more)}
		if it.cluster {
			one["cluster"] = true
		}
		if !it.at.IsZero() {
			one["at"] = stamp(it.at)
		}
		told[i] = one
	}
	missing, unread, needs := int64(0), int64(0), []string{}
	for _, c := range all {
		if c.state == absent {
			missing++
		}
		if c.state != "" && c.state != unknown {
			continue
		}
		if unread++; c.needs != "" && !slices.Contains(needs, c.needs) && len(needs) < maxLiveOf {
			needs = append(needs, c.needs)
		}
	}
	return map[string]any{"revision": int64(revision), "writes": told, "moreWrites": int64(len(writes) - len(told)), "missing": missing, "unread": unread, "needs": manifests.List(needs)}
}
