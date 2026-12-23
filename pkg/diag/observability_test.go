package diag

import (
	"context"
	"testing"
	"time"

	sdkdiag "github.com/omniviewdev/plugin-sdk/pkg/diagnostics"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

func TestCatalogDiagnosticsKeepTypedOutcomesWithoutNativeText(t *testing.T) {
	for _, tc := range []struct {
		err     error
		outcome string
	}{
		{context.DeadlineExceeded, "timeout"},
		{resourcev2.NewError("RESET_REQUIRED", "private diagnostic"), "reset_required"},
		{resourcev2.NewError("private_kind", "private diagnostic"), "failed"},
	} {
		CatalogRead(time.Millisecond, false, tc.err)
		RelationshipDeclaration(tc.err)
		if p := point(t, "omniview.plugin.self.catalog.read.duration", map[string]string{"cache": "miss", "outcome": tc.outcome}); p == nil || p.Count == 0 {
			t.Errorf("missing catalog duration for %s", tc.outcome)
		}
		if p := point(t, "omniview.plugin.self.relationships.declarations", map[string]string{"outcome": tc.outcome}); p == nil || p.Value == 0 {
			t.Errorf("missing declaration outcome for %s", tc.outcome)
		}
	}
}

func TestClientBuildMetricRejectsIdentifierValues(t *testing.T) {
	before := connectionEventCounts(t, "client_build")
	ClientBuild("secret_token")
	if got := connectionEventCounts(t, "client_build")["other"] - before["other"]; got != 1 {
		t.Fatalf("invalid outcome grew other by %v, want 1", got)
	}
	metrics, _ := sdkdiag.Default().SnapshotFor(v2Host)
	for _, m := range metrics {
		for _, p := range m.Points {
			for _, a := range p.Attrs {
				if a.Value == "secret_token" {
					t.Fatal("identifier was recorded in metric attributes")
				}
			}
		}
	}
}

func TestTokenRefreshCountsAsConnectionEvent(t *testing.T) {
	before := connectionEventCounts(t, "token_refresh")
	TokenRefresh("success")
	TokenRefresh("failure")
	after := connectionEventCounts(t, "token_refresh")
	if after["success"]-before["success"] != 1 || after["failure"]-before["failure"] != 1 {
		t.Fatalf("token refreshes not counted: before %v after %v", before, after)
	}
}
