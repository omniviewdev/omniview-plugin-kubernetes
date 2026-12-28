package metric

import (
	"context"
	"sync/atomic"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
)

var movedCheck atomic.Pointer[clients.Borrower]

// RefuseMovedWith has the metrics of a connection ask it before they are read from clients that are built from the kubeconfig: what is built leads where the
// file says, which can be another cluster than the one the connection reads and a page shows. Nil removes the question.
func RefuseMovedWith(borrow clients.Borrower) {
	if borrow == nil {
		movedCheck.Store(nil)
		return
	}
	movedCheck.Store(&borrow)
}

func refuseMoved(ctx context.Context, connectionID string) error {
	borrow := movedCheck.Load()
	if borrow == nil {
		return nil
	}
	return borrow.RefuseMoved(ctx, connectionID)
}
