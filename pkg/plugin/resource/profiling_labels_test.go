package resource

import (
	"context"
	"errors"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
)

// The phase wrappers hand the callee's error back and its context unchanged: telemetry.Phase labels only while the SDK profiler runs.
func TestProfilingLabelWrappersPassTheErrorThrough(t *testing.T) {
	sentinel := errors.New("next failed")
	start := labelConnectStart(func(context.Context, types.Connection, *clients.ClientSet) error { return sentinel })
	source := labelSource(func(context.Context, *clients.ClientSet, resourcev2.SourceRequest, resourcev2.SourceEmitter) error {
		return sentinel
	})
	if err := start(context.Background(), types.Connection{ID: "ctx-a"}, nil); err != sentinel {
		t.Fatalf("connect: err=%v", err)
	}
	if err := source(context.Background(), nil, resourcev2.SourceRequest{}, nil); err != sentinel {
		t.Fatalf("source: err=%v", err)
	}
}
