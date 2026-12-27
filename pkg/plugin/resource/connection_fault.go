package resource

import (
	"context"
	"errors"
	"net/http/httptrace"
	"sync/atomic"
	"time"
	"unicode"

	"k8s.io/client-go/rest"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	"github.com/omniview/kubernetes/pkg/utils/tie"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
)

// signInAgain is what a fault of the login asks of the person, in the words of the pages; loginPending is the fault of a login command that does not end.
const (
	signInAgain  = "The connection needs you to sign in."
	loginPending = "The login command has not finished. "
	// loggingIn is the Details of a check that is PENDING for a login. A host that does not read WaitsFor tells it by this word from a connection that starts.
	loggingIn = "Logging in"
)

// beforeTheCallerStops is ctx with its deadline brought forward by a second, so that there is time to say why a request has no answer.
func beforeTheCallerStops(ctx context.Context) (context.Context, context.CancelFunc) {
	if deadline, ok := ctx.Deadline(); ok {
		return context.WithDeadline(ctx, deadline.Add(-time.Second))
	}
	return context.WithCancel(ctx)
}

// ask sends request and reports false where the time for an answer ran out while the request still waited for its login command: client-go runs the command
// before it sends, and once more where the cluster refuses the login that it had. It waits for it whatever becomes of the request, which is left to end with
// the command.
func (p *kubeConnectionProvider) ask(ctx context.Context, conn *types.Connection, config *rest.Config, request func(context.Context) rest.Result) (rest.Result, bool) {
	if !kubeauth.RunsLoginCommand(config) {
		return request(ctx), true
	}
	patience := p.answerBy
	if patience == nil {
		patience = beforeTheCallerStops
	}
	own, cancel := patience(ctx)
	defer cancel()
	var sent atomic.Bool
	traced := httptrace.WithClientTrace(own, &httptrace.ClientTrace{GetConn: func(string) { sent.Store(true) }})
	waits := func() bool {
		if ctx.Err() != nil {
			return false
		}
		path, name, ok := contextOf(conn)
		return !sent.Load() || ok && kubeauth.MakesLogin(path, name)
	}
	done := make(chan rest.Result, 1)
	go func() { done <- request(traced) }()
	select {
	case result := <-done:
		if own.Err() != nil && waits() {
			return rest.Result{}, false
		}
		return result, true
	case <-own.Done():
	}
	if waits() {
		return rest.Result{}, false
	}
	return <-done, true
}

// networkFailure is what kept a request from the cluster, where that is all that happened: not a login, and not a request that this plugin refused or cut.
func networkFailure(err error) (diag.TransportFailure, bool) {
	failure, ok := diag.ClassifyTransport(err)
	if !ok || failure.Class != diag.ClassNetwork || diag.LoginFailed(err) || tie.RequestRefused(err) || tie.RequestCut(err) {
		return diag.TransportFailure{}, false
	}
	return failure, true
}

// sentenceOf is the fixed phrase of a failure as a line of its own.
func sentenceOf(failure diag.TransportFailure) string {
	first := []rune(failure.Text)
	first[0] = unicode.ToUpper(first[0])
	return string(first) + "."
}

// startFault words a start that got no client. The host shows a class's own sentence for a failure it is not told more of, so a fault of the login and one of
// the network say which they are; an answer of the server and a refused certificate say it by themselves.
func startFault(err error) error {
	if err == nil {
		return nil
	}
	var program *kubeauth.NotStarted
	if errors.As(err, &program) {
		said := program.Name + " can't be run."
		if program.Missing {
			said = program.Name + " not found."
		}
		// Neither the code of a login, since no person could make one, nor NOT_FOUND: that is a connection that is gone, and its pages offer no Retry.
		return &resourcev2.ResourceOperationError{Code: "INVALID_REQUEST", Message: said, Err: err}
	}
	if diag.LoginFailed(err) {
		return &resourcev2.ResourceOperationError{Code: "UNAUTHORIZED", Message: signInAgain, Err: err}
	}
	if failure, ok := networkFailure(err); ok {
		return &resourcev2.ResourceOperationError{Code: failure.Code, Message: sentenceOf(failure), Err: err}
	}
	return err
}
