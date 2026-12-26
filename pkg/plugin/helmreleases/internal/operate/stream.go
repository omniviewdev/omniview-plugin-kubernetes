package operate

import (
	"context"
	"reflect"
	"strconv"
	"strings"
	"time"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	sdk "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/writeoutcome"
)

// Event is what the caller of a change is told: that it was taken, how far it is, and once how it ended.
type Event = sdkaction.Event[sdk.Value, sdk.ResourceOperationError, sdk.ActivityPresentation]

const (
	// progressEvery is the shortest time between two events of progress.
	progressEvery = 500 * time.Millisecond
	// lastFor is how long the last event waits for a caller that may be gone.
	lastFor = time.Second
	// maxSentence is the length of a text in an event.
	maxSentence = 1000
)

// Place is where the caller has the release.
type Place struct {
	sdk.ResourceAddress
	Route sdk.AccessRoute
	// Representation is the form in which it is opened.
	Representation string
}

// pluginID is the id of this plugin in the host.
const pluginID = "kubernetes"

// Stream takes the plan that an input names, says that it is ready, and does the plan. It answers when the run ended,
// and its last event says how. Everything that it tells is read from the run, as the pages read it.
//
// Before ready nothing began: the plan can be used again when the caller leaves. After it only a stop that was asked for
// stops the run. A caller that goes away, or a call that took too long, loses the events and nothing else.
//
// The release is where the caller has it, and what the events name is there too. The error says how the run ended as well,
// for a trace.
func (o *Operations) Stream(ctx context.Context, from host.Connection, key Key, input map[string]any, action string, release Place, out chan<- Event) error {
	var op *operation
	for _, it := range []*operation{rollbacks, upgrades, installs, uninstalls} {
		if it.action == action {
			op = it
		}
	}
	if op == nil {
		return sdk.NewError("UNSUPPORTED", "Helm has no such change.")
	}
	p, err := o.approve(key, input, op)
	if err != nil {
		return err
	}
	if op == installs {
		p.opens = []sdk.ActivityAction{{ID: "open", Kind: "navigate-resource", Label: "Open " + p.key.Name, Target: &sdk.ResourceNavigationIntent{
			PluginID: pluginID, TargetID: release.Type, Route: release.Route, Reference: sdk.ResourceReference{Address: release.ResourceAddress}, Representation: release.Representation,
		}}}
	}
	if err := ready(ctx, p, out); err != nil {
		o.giveBack(p)
		return err
	}
	return o.start(ctx, from, p).follow(ctx, release.ResourceAddress, out)
}

// ready says that the plan was taken, and answers once the caller has it. The events lie in a queue of one, and the
// caller can still refuse the first: when the third one is in the queue, the first was accepted.
func ready(ctx context.Context, p *plan, out chan<- Event) error {
	taken := p.shown("Checking the plan again. Nothing was changed yet.", 0, 1)
	for _, kind := range []sdkaction.EventType{sdkaction.EventReady, sdkaction.EventProgress, sdkaction.EventProgress} {
		select {
		case out <- Event{Type: kind, Activity: taken}:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return ctx.Err()
}

func (p *plan) shown(text string, done, all int) *sdk.ActivityPresentation {
	return &sdk.ActivityPresentation{
		Title: strings.ToUpper(p.op.name[:1]) + p.op.name[1:] + " " + p.key.Name, Message: manifests.Clip(text, maxSentence),
		Progress: &sdk.ActivityProgress{Kind: "steps", Current: strconv.Itoa(done), Total: strconv.Itoa(all), Label: "Steps"}, Actions: p.opens,
	}
}

// shown is the run in one line, and how many of its steps ended.
func (r *Run) shown(at sdk.ResourceAddress) *sdk.ActivityPresentation {
	r.mu.Lock()
	defer r.mu.Unlock()
	done, all := r.progress()
	if r.undo != nil {
		r.undo.mu.Lock()
		more, of := r.undo.progress()
		r.undo.mu.Unlock()
		done, all = done+more, all+of
	}
	out := r.plan.shown(r.sentence(), done, all)
	out.Run = r.activity(at)
	if r.over() && r.status == "" {
		out.Actions = nil // No revision is stored: there is nothing to open.
	}
	return out
}

func (r *Run) progress() (done, all int) {
	for _, s := range r.steps {
		if s.state != queued && s.state != active {
			done++
		}
	}
	return done, len(r.steps)
}

func (r *Run) follow(ctx context.Context, at sdk.ResourceAddress, out chan<- Event) error {
	changed, leave := r.from.Watch()
	defer leave()
	left := ctx.Done()
	timer := time.NewTimer(progressEvery)
	defer timer.Stop()
	due := false // Whether something changed since the last look.
	last := sdk.ActivityPresentation{}
	for {
		select {
		case <-r.done:
			return r.tellsEnd(at, out)
		case <-left:
			if !sdk.ActionStopRequested(ctx) {
				return r.loses(at, out)
			}
			left = nil
			r.stop(errByPerson) // The end is told as for any run: the result can be on its way already.
		case <-changed:
			due = true
		case <-timer.C:
			timer.Reset(progressEvery)
			if !due {
				continue
			}
			due = false
			now := r.shown(at)
			if reflect.DeepEqual(*now, last) {
				continue
			}
			select {
			case out <- Event{Type: sdkaction.EventProgress, Activity: now}:
				last = *now
			case <-r.done:
			case <-left:
				due = true // Looked at again above.
			}
		}
	}
}

// loses ends the events of a run that goes on without its caller. A connection that is being closed stops the run,
// which then ends soon, and that end is told.
func (r *Run) loses(at sdk.ResourceAddress, out chan<- Event) error {
	limit := time.After(closeFor + lastFor)
	for look := time.After(lastFor / 4); ; look = nil {
		select {
		case <-r.done:
			return r.tellsEnd(at, out)
		case <-look:
			if r.stoppedBy() != nil {
				continue
			}
		case <-limit:
		}
		// Nobody can take the lines of a log back later, when the connection ends.
		left := r.shown(at)
		if left.Run != nil {
			left.Run.Log = nil
		}
		return r.tellsLast(out, Event{Type: sdkaction.EventUnknown, Activity: left, Error: &sdk.ResourceOperationError{
			Code: "UNAVAILABLE", Message: "Omniview lost sight of the " + r.plan.op.name + ", which goes on. Open the release to see how it ends.",
		}})
	}
}

// tellsEnd says how the run ended: only a change that was done is complete.
func (r *Run) tellsEnd(at sdk.ResourceAddress, out chan<- Event) error {
	r.mu.Lock()
	state, text := r.condition, manifests.Clip(r.sentence(), maxSentence)
	r.mu.Unlock()
	end := Event{Activity: r.shown(at)}
	switch state {
	case succeeded:
		end.Type = sdkaction.EventComplete
	case stopped:
		end.Type = sdkaction.EventCancelled
	case refused:
		end.Type, end.Error = sdkaction.EventError, &sdk.ResourceOperationError{Code: "CONFLICT", Message: text}
	case failed:
		end.Type, end.Error = sdkaction.EventError, &sdk.ResourceOperationError{Code: "PARTIAL_RESULT", Message: text}
	default:
		end.Type, end.Error = sdkaction.EventUnknown, &sdk.ResourceOperationError{Code: "UNAVAILABLE", Message: text}
	}
	return r.tellsLast(out, end)
}

func (r *Run) tellsLast(out chan<- Event, end Event) error {
	select {
	case out <- end:
	case <-time.After(lastFor):
	}
	switch {
	case end.Type == sdkaction.EventUnknown:
		return writeoutcome.Unknown(end.Error)
	case end.Error != nil:
		return end.Error
	case end.Type == sdkaction.EventCancelled:
		return context.Canceled
	}
	return nil
}
