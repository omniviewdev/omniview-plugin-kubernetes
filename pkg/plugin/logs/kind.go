package logs

import (
	"errors"
	"io"
	"time"

	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/omniviewdev/plugin-sdk/pkg/utils/timeutil"
	logsv2 "github.com/omniviewdev/plugin-sdk/pkg/v2/logs"
)

// logKind opens the logs of a container source: the one kind of source of the plugin.
type logKind struct {
	lend  lender
	clock timeutil.Clock
	// bound is the longest a replay count may take.
	bound time.Duration
}

// sourceKind is the kind as the SDK registers it.
func (k *logKind) sourceKind() logsv2.SourceKind {
	return logsv2.SourceKind{Open: k.open, ReplayCount: k.replayCount}
}

// open opens the stream of the container of a source.
func (k *logKind) open(ctx *types.PluginContext, req logsv2.OpenRequest) (io.ReadCloser, error) {
	return nil, errors.New("not implemented")
}

// replayCount counts the lines at the head of the stream that open opens for req.
func (k *logKind) replayCount(ctx *types.PluginContext, req logsv2.OpenRequest) (int64, error) {
	return 0, errors.New("not implemented")
}
