package operate

import (
	"context"
	"os"
	"sync"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/confined"
)

// The process that a plan starts for the chart runs from this binary.
func TestMain(m *testing.M) {
	if Worker() {
		return
	}
	runConfined = withoutProcess
	os.Exit(m.Run())
}

// withoutProcess does the work of the process in this one. Starting one takes a second with the race detector, and most tests are
// about something else. The limits are for inProcesses.
func withoutProcess(ctx context.Context, _ confined.Limits, input []byte, answers func(context.Context, []byte) ([]byte, error)) (out []byte, err error) {
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if known, ok := answered.Load(string(input)); ok {
		return known.([]byte), nil
	}
	p := &insider{ctx: ctx, answers: answers}
	if out = makes(p, input); p.refused != nil {
		return p.last, p.refused
	}
	if !p.asked { // Without the cluster, the same input has the same answer.
		answered.Store(string(input), out)
	}
	return out, nil
}

// answered are the answers of withoutProcess. Hundreds of cases have the same chart.
var answered sync.Map

type insider struct {
	ctx     context.Context
	answers func(context.Context, []byte) ([]byte, error)
	last    []byte
	refused error
	asked   bool
}

func (p *insider) Note(body []byte) {
	if p.refused == nil {
		p.last = body
	}
}

// Ask gives a refusal to the template, which ends the work. The process would be ended here.
func (p *insider) Ask(question []byte) []byte {
	if p.asked = true; p.refused == nil {
		var out []byte
		if out, p.refused = p.answers(p.ctx, question); p.refused == nil {
			return out
		}
	}
	return []byte(`{"Refused":"ended"}`)
}

// inProcesses has every chart of a test opened as the plugin does it.
func inProcesses(t *testing.T) {
	runConfined = confined.Run
	t.Cleanup(func() { runConfined = withoutProcess })
}
