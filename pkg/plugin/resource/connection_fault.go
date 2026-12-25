package resource

import (
	"context"
	"errors"
	"net"
	"net/http/httptrace"
	"strings"
	"sync/atomic"
	"time"
	"unicode"

	"k8s.io/client-go/rest"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	"github.com/omniview/kubernetes/pkg/utils/tie"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// signInAgain is what a fault of the login asks of the person, in the words of the pages; loginPending is the fault of a login command that does not end.
const (
	signInAgain  = "The connection needs you to sign in."
	loginPending = "The login command has not finished. "
)

// beforeTheCallerStops is ctx with its deadline brought forward by a second, so that there is time to say why a request has no answer.
func beforeTheCallerStops(ctx context.Context) (context.Context, context.CancelFunc) {
	if deadline, ok := ctx.Deadline(); ok {
		return context.WithDeadline(ctx, deadline.Add(-time.Second))
	}
	return context.WithCancel(ctx)
}

// ask sends request and reports false where the time for an answer ran out while the request still waited for its login command: client-go runs the command
// before it sends, and waits for it whatever becomes of the request, which is left to end with the command.
func (p *kubeConnectionProvider) ask(ctx context.Context, config *rest.Config, request func(context.Context) rest.Result) (rest.Result, bool) {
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
	done := make(chan rest.Result, 1)
	go func() { done <- request(traced) }()
	select {
	case result := <-done:
		return result, true
	case <-own.Done():
	}
	if !sent.Load() && ctx.Err() == nil {
		return rest.Result{}, false
	}
	return <-done, true
}

// loginFault says that a request failed for want of a login: none could be had, or the server refused what was offered in the handshake (a TLS alert). Such a
// request is often never sent, and reaches its caller like one that got no answer.
func loginFault(err error) bool {
	var alert *net.OpError
	return resourcev2.ErrorCode(err) == "UNAUTHORIZED" || errors.As(err, &alert) && alert.Op == "remote error" ||
		strings.Contains(err.Error(), "getting credentials") || strings.Contains(err.Error(), "failed to generate EKS token")
}

// networkFailure is what kept a request from the cluster, where that is all that happened: not a login, and not a request that this plugin refused or cut.
func networkFailure(err error) (diag.TransportFailure, bool) {
	failure, ok := diag.ClassifyTransport(err)
	if !ok || failure.Class != diag.ClassNetwork || loginFault(err) || tie.RequestRefused(err) || tie.RequestCut(err) {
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
	if loginFault(err) {
		return &resourcev2.ResourceOperationError{Code: "UNAUTHORIZED", Message: signInAgain, Err: err}
	}
	if failure, ok := networkFailure(err); ok {
		return &resourcev2.ResourceOperationError{Code: failure.Code, Message: sentenceOf(failure), Err: err}
	}
	return err
}
