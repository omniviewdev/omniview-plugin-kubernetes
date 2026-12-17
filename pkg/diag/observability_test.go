package diag

import (
	"context"
	"testing"
	"time"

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
	ClientBuild("secret_node", "secret_token")
	p := point(t, "omniview.plugin.self.client.builds", map[string]string{"operation": "other", "outcome": "other"})
	if p == nil || p.Value < 1 {
		t.Fatal("invalid attributes were not classified as other")
	}
	if point(t, "omniview.plugin.self.client.builds", map[string]string{"operation": "secret_node", "outcome": "secret_token"}) != nil {
		t.Fatal("identifier was recorded in metric attributes")
	}
}
