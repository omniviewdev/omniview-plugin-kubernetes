package operate

import (
	"errors"
	"net/http"
	"testing"

	"helm.sh/helm/v4/pkg/release/common"
)

// A recovery whose write failed says that its outcome is not known, unless the cluster refused it.
func TestARecoveryWhoseWriteFailedSaysWhetherItMayHaveBeenMade(t *testing.T) {
	for status, unknown := range map[int]bool{http.StatusInternalServerError: true, http.StatusForbidden: false} {
		l := newLab(t)
		l.record(3, common.StatusPendingRollback, first)
		plan, err := l.PlanRecovery(t.Context(), l.api, shop, "")
		if err != nil {
			t.Fatal(err)
		}
		l.on = func(w http.ResponseWriter, _ *http.Request, c call) bool {
			if c.String() != "update secrets "+keyOf("web", 3) {
				return false
			}
			w.WriteHeader(status)
			return true
		}
		_, err = l.Recover(t.Context(), l.api, shop, input(t, plan))
		var marked interface{ ActionOutcomeUnknown() bool }
		if err == nil || (errors.As(err, &marked) && marked.ActionOutcomeUnknown()) != unknown {
			t.Errorf("%d: err = %v, want unknown %v", status, err, unknown)
		}
	}
}
