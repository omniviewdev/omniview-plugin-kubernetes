package logs

import (
	"context"
	"errors"

	logging "github.com/omniviewdev/plugin-sdk/log"
	"github.com/omniviewdev/plugin-sdk/pkg/utils/timeutil"
	logsv2 "github.com/omniviewdev/plugin-sdk/pkg/v2/logs"
	"k8s.io/client-go/kubernetes"
)

// subject is what a session reads the logs of: a resource of the cluster.
type subject struct {
	resource  string
	name      string
	namespace string
}

// engine lists, and follows, the sources of a subject.
type engine struct {
	log   logging.Logger
	clock timeutil.Clock
}

// following is the sources of a subject as they are now, and the means to follow them.
type following struct {
	// sources is the catalog at the time of the list.
	sources []logsv2.LogSource
	// run follows the cluster, and sends what changes to out, until ctx ends. It closes out.
	run func(ctx context.Context, out chan<- logsv2.SourceEvent)
}

// open lists the sources of the subject. It does not follow them: run does.
func (e *engine) open(ctx context.Context, client kubernetes.Interface, s subject) (*following, error) {
	return nil, errors.New("not implemented")
}
