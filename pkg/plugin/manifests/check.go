package manifests

import (
	"context"
	"errors"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
)

const (
	// maxCheckWait is how long one look at a cluster waits for each of its two rounds.
	maxCheckWait = 20 * time.Second
	// checkAgain is the pause before the one other try of a list that failed.
	checkAgain = 300 * time.Millisecond
)

// ErrSilent says that nothing that was asked for gave an answer.
var ErrSilent = errors.New("the cluster gave no answer")

// Check judges Sets once, as an Overview does while it is open. It lists each kind of workload that a Set has, and the
// Pods only where something is wrong. It leaves no watch behind. It answers what gave nothing too: a verdict that needs
// one of those is unknown.
func Check(ctx context.Context, from cluster.Connection, wide bool, sets []Set) (health map[Key]map[string]any, silent []string, err error) {
	return check(ctx, from, wide, sets, maxCheckWait)
}

func check(ctx context.Context, from cluster.Connection, wide bool, sets []Set, limit time.Duration) (health map[Key]map[string]any, silent []string, err error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	never := func(int) time.Duration { return time.Hour } // once has tried again already.
	v := OpenOverview(ctx, once{from}, wide, never, func() {})
	defer v.Close()
	v.board.once = true
	v.Observe(ctx, sets, nil)
	for range 2 { // The second round has the Pods of what the first one found.
		v.board.wait(ctx, limit)
		if ctx.Err() != nil {
			return nil, nil, ctx.Err()
		}
		answered := v.board.settled()
		v.Observe(ctx, nil, nil) // This can open more, so what it opens is no part of the question before.
		if !answered {
			break
		}
	}
	silent, asked := v.board.silent()
	if asked > 0 && len(silent) == asked {
		return nil, nil, ErrSilent
	}
	health = make(map[Key]map[string]any, len(v.rows))
	for k, row := range v.rows {
		health[k] = row.health
	}
	return health, silent, nil
}

// once is a connection that follows nothing: what a watch would begin with, it reads and leaves.
type once struct{ cluster.Connection }

var errAnswered = errors.New("the first answer is whole")

func (c once) Follow(ctx context.Context, query cluster.Query, emit func(cluster.Event) error) error {
	err := c.read(ctx, query, emit)
	// A login helper can renew an expired login after the first refusal, and a server can be busy for a moment.
	if err != nil && ctx.Err() == nil && !apierrors.IsForbidden(err) && !errors.Is(err, cluster.ErrNotServed) && !errors.Is(err, cluster.ErrMoved) && wait(ctx, checkAgain) {
		err = c.read(ctx, query, emit)
	}
	if err != nil {
		return err
	}
	<-ctx.Done() // The answer stands for as long as somebody judges by it.
	return ctx.Err()
}

func (c once) read(ctx context.Context, query cluster.Query, emit func(cluster.Event) error) error {
	// Who holds the kind already has the answer of now.
	err := c.Join(ctx, query, func(event cluster.Event) error {
		if err := emit(event); err != nil {
			return err
		}
		if event.Synced {
			return errAnswered
		}
		return nil
	})
	if errors.Is(err, cluster.ErrNotShared) {
		err = c.List(ctx, query, func(object *unstructured.Unstructured) error { return emit(cluster.Event{Set: object}) })
		if err == nil {
			err = emit(cluster.Event{Synced: true})
		}
	}
	if errors.Is(err, errAnswered) {
		return nil
	}
	return err
}
