package diag

import (
	"sync"

	"github.com/omniviewdev/plugin-sdk/pkg/telemetry"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
)

// The plugin reports its health to the host through telemetry.Health(): a closed reason code and a scope, never an ID or text. A connection that fails a check is
// held in a set here, because the SDK keeps one slot per (code, scope): the reason clears only when no connection is left in the set. The IDs stay in this process.
type connectionSet struct {
	mu  sync.Mutex
	ids map[string]struct{}
}

var (
	unreachableConnections connectionSet
	rejectedConnections    connectionSet
)

// mark adds or removes one connection, and reports the reason to the SDK when the set goes from empty to non-empty (the SDK counts repeats) or back to empty.
func (s *connectionSet) mark(id string, bad bool, code telemetry.HealthCode) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if bad {
		if s.ids == nil {
			s.ids = map[string]struct{}{}
		}
		s.ids[id] = struct{}{}
		telemetry.Health().Degrade(code, telemetry.HealthScopeConnection)
		return
	}
	if _, ok := s.ids[id]; !ok {
		return
	}
	delete(s.ids, id)
	if len(s.ids) == 0 {
		telemetry.Health().Recover(code, telemetry.HealthScopeConnection)
	}
}

// connectionHealth maps a connection check to health: a cluster that does not answer is endpoint_unreachable, one that refuses the credential is auth_failed. A status that
// says nothing about either (a bad request, an unknown state) leaves both as they are.
func connectionHealth(id string, code types.ConnectionStatusCode) {
	switch code {
	case types.ConnectionStatusConnected:
		unreachableConnections.mark(id, false, telemetry.HealthEndpointUnreachable)
		rejectedConnections.mark(id, false, telemetry.HealthAuthFailed)
	case types.ConnectionStatusTimeout, types.ConnectionStatusUnavailable, types.ConnectionStatusDisconnected, types.ConnectionStatusFailed, types.ConnectionStatusError:
		unreachableConnections.mark(id, true, telemetry.HealthEndpointUnreachable)
		rejectedConnections.mark(id, false, telemetry.HealthAuthFailed)
	case types.ConnectionStatusUnauthorized, types.ConnectionStatusForbidden:
		rejectedConnections.mark(id, true, telemetry.HealthAuthFailed)
		unreachableConnections.mark(id, false, telemetry.HealthEndpointUnreachable)
	}
}

// ConnectionRetired forgets a connection that stopped, so that a cluster the user removed does not keep the plugin degraded.
func ConnectionRetired(id string) {
	unreachableConnections.mark(id, false, telemetry.HealthEndpointUnreachable)
	rejectedConnections.mark(id, false, telemetry.HealthAuthFailed)
}

// sourceSyncHealth reports a source snapshot: a failed one is a sync backlog of the connections, a finished one clears it and the queue overflow that forced the snapshot.
func sourceSyncHealth(outcome string) {
	switch outcome {
	case "success":
		telemetry.Health().Recover(telemetry.HealthSyncBacklog, telemetry.HealthScopeConnection)
		telemetry.Health().Recover(telemetry.HealthQueueOverflow, telemetry.HealthScopePlugin)
	case "failure":
		telemetry.Health().Degrade(telemetry.HealthSyncBacklog, telemetry.HealthScopeConnection)
	}
}
