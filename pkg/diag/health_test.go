package diag

import (
	"testing"
	"time"

	"github.com/omniviewdev/plugin-sdk/pkg/telemetry"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
)

func healthReasons(t *testing.T) map[telemetry.HealthCode]telemetry.HealthReason {
	t.Helper()
	out := map[telemetry.HealthCode]telemetry.HealthReason{}
	for _, r := range telemetry.Health().Snapshot().Reasons {
		out[r.Code] = r
	}
	return out
}

// An unreachable cluster degrades the plugin until every connection that failed answers again or stops.
func TestUnreachableConnectionsDegradeHealthUntilTheLastRecovers(t *testing.T) {
	t.Cleanup(func() { ConnectionRetired("a"); ConnectionRetired("b") })
	ConnectionChecked("a", types.ConnectionStatusTimeout)
	ConnectionChecked("b", types.ConnectionStatusUnavailable)
	reason, ok := healthReasons(t)[telemetry.HealthEndpointUnreachable]
	if !ok || reason.Scope != telemetry.HealthScopeConnection || reason.Failing {
		t.Fatalf("two unreachable connections: reason = %+v, present = %v", reason, ok)
	}
	if got := telemetry.Health().Snapshot().Readiness; got != telemetry.ReadinessDegraded {
		t.Fatalf("readiness = %v, want degraded", got)
	}

	ConnectionChecked("a", types.ConnectionStatusConnected)
	if _, ok := healthReasons(t)[telemetry.HealthEndpointUnreachable]; !ok {
		t.Fatal("connection b is still unreachable, but the reason cleared")
	}
	ConnectionRetired("b") // a stopped connection no longer counts
	if _, ok := healthReasons(t)[telemetry.HealthEndpointUnreachable]; ok {
		t.Fatal("no connection is unreachable, but the reason stayed")
	}
}

func TestRejectedCredentialIsAuthFailedAndAnAnsweringClusterClearsIt(t *testing.T) {
	t.Cleanup(func() { ConnectionRetired("a") })
	ConnectionChecked("a", types.ConnectionStatusUnauthorized)
	if _, ok := healthReasons(t)[telemetry.HealthAuthFailed]; !ok {
		t.Fatal("unauthorized connection did not report auth_failed")
	}
	ConnectionChecked("a", types.ConnectionStatusConnected)
	if _, ok := healthReasons(t)[telemetry.HealthAuthFailed]; ok {
		t.Fatal("auth_failed stayed after the connection recovered")
	}
}

func TestSourceHealthFollowsOverflowAndSyncOutcome(t *testing.T) {
	t.Cleanup(func() { SourceSync(time.Millisecond, "success") })
	SourceEventDropped(DropQueueOverflow)
	SourceSync(time.Millisecond, "failure")
	reasons := healthReasons(t)
	if reasons[telemetry.HealthQueueOverflow].Scope != telemetry.HealthScopePlugin || reasons[telemetry.HealthQueueOverflow].Count == 0 {
		t.Errorf("queue overflow not reported: %+v", reasons)
	}
	if reasons[telemetry.HealthSyncBacklog].Count == 0 {
		t.Errorf("a failed snapshot did not report sync_backlog: %+v", reasons)
	}
	SourceSync(time.Millisecond, "success")
	if reasons = healthReasons(t); len(reasons) != 0 {
		t.Errorf("a finished snapshot left reasons: %+v", reasons)
	}
	SourceEventDropped(DropUnexpectedType) // a type mismatch is not an overflow
	if _, ok := healthReasons(t)[telemetry.HealthQueueOverflow]; ok {
		t.Error("an unexpected object type reported queue_overflow")
	}
}
