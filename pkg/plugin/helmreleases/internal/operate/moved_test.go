package operate

import (
	"context"
	"testing"
	"testing/synctest"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
)

// mayNotWrite is a connection whose kubeconfig now leads to another cluster: it hands out no clients for a change, and says why.
type mayNotWrite struct{ *api }

func (mayNotWrite) Operate(context.Context, func(context.Context, host.Access)) error {
	return sdk.NewError("CONFLICT", "This connection now points at another cluster. Reconnect.")
}

func TestARunOnClientsThatMayNotWriteSaysWhy(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l, given := hardAway(t, false)
		_, _ = l.Uninstall(t.Context(), mayNotWrite{l.api}, shop, given) // the run is refused, which its outcome says
		<-l.Run(shop).done
		outcome := outcomeOf(l.seen())
		expect(t, []any{outcome["code"], outcome["text"]}, []any{"clusterLost", "This connection now points at another cluster. Reconnect."})
	})
}
