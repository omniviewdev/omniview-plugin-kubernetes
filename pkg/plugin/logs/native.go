package logs

import (
	"context"
	"errors"
	"fmt"
	"io"
	"sync"

	"k8s.io/client-go/kubernetes"

	"github.com/omniview/kubernetes/pkg/diag"
	logging "github.com/omniviewdev/plugin-sdk/log"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
)

// ClientBorrower holds the selected native client until its callback returns.
type ClientBorrower func(context.Context, resourcev2.AccessRoute, func(context.Context, *kubernetes.Clientset) error) error

func logRoute(ctx *types.PluginContext, route *resourcev2.AccessRoute) resourcev2.AccessRoute {
	if route != nil {
		return *route
	}
	if ctx.Connection != nil {
		return resourcev2.AccessRoute{Connection: ctx.Connection.ID}
	}
	return resourcev2.AccessRoute{}
}

// safeLogError logs a classified Warn for err and returns a sanitized error
// that never carries Kubernetes error text, and none of the plugin's own: it
// carries the class and an empty message, so that the SDK says the sentence it
// has for the class (what a failed source shows is its message when the plugin
// gives one, and a fixed text of the plugin's would hide the sentence of every
// class). The raw error text is never logged.
// The returned error keeps the reviewed class of the failure (FORBIDDEN,
// NOT_FOUND, INVALID_REQUEST, UNAVAILABLE, ...) so a caller can tell a
// permanent failure from a transient one; only an unrecognized failure is INTERNAL.
func safeLogError(ctx context.Context, log logging.Logger, operation string, err error) error {
	if err == nil {
		return nil
	}
	if log == nil {
		log = logging.Default()
	}
	// A read that ends because its own context was cancelled is the source being closed on purpose,
	// whatever words the transport has for it: it is not a failure.
	if ctx != nil && ctx.Err() != nil && errors.Is(ctx.Err(), context.Canceled) && !errors.Is(err, context.Canceled) {
		err = fmt.Errorf("%w: %w", context.Canceled, err)
	}
	class := diag.ClassifyError(err, false)
	if class.Outcome == "canceled" || class.Outcome == "timeout" {
		log.Debugw(ctx, "native log operation canceled", append([]any{"operation", operation}, class.LogFields()...)...)
	} else {
		log.Warnw(ctx, "native log operation failed", append([]any{"operation", operation}, class.LogFields()...)...)
	}
	if errors.Is(err, context.Canceled) {
		return context.Canceled
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return context.DeadlineExceeded
	}
	return resourcev2.NewError(logErrorCode(err, class), "")
}

// logErrorCode returns the SDK code that reports err: the reviewed code it
// already carries, else the one its classification maps to, else INTERNAL.
func logErrorCode(err error, class diag.Classification) string {
	var coded *resourcev2.ResourceOperationError
	if errors.As(err, &coded) && coded != nil && resourcev2.IsErrorCode(coded.Code) {
		return coded.Code
	}
	if code := class.ResourceCode(); code != "" {
		return code
	}
	return "INTERNAL"
}

// borrowedReader is the stream of a log as the SDK reads it: the body of the response, which the lease of
// the client lasts as long as, and what the plugin makes of how it ends.
type borrowedReader struct {
	// reader is where it reads: the body, through the guard that ends it when the body is the sentence of a
	// log that is gone (see goneGuard).
	reader io.Reader
	body   io.ReadCloser
	stop   chan struct{}
	done   chan struct{}
	once   sync.Once
	err    error
	// mu keeps a new body from being attached to a stream that is closed.
	mu     sync.Mutex
	closed bool
	ctx    context.Context
	log    logging.Logger
	// goesOn, when set, says whether the clean end of the stream is not the end of its source. The end
	// is then a failure of the class UNAVAILABLE, which the SDK answers by opening the source again
	// while it keeps the slot of the source. It is asked while the client is still lent.
	goesOn func() bool
}

func (r *borrowedReader) Read(p []byte) (int, error) {
	n, err := r.reader.Read(p)
	if err == nil {
		return n, nil
	}
	goesOn := err == io.EOF && r.goesOn != nil && r.goesOn()
	_ = r.Close()
	switch {
	case goesOn:
		r.log.Debugw(r.ctx, "native log stream ended while its container goes on")
		err = resourcev2.NewError("UNAVAILABLE", "")
	case errors.Is(err, errLogGone):
		r.log.Debugw(r.ctx, "native log of the container is gone")
	case errors.Is(err, errAnotherContainer):
		r.log.Debugw(r.ctx, "native log stream ended while its container goes on")
	case err != io.EOF:
		err = safeLogError(r.ctx, r.log, "read", err)
	}
	return n, err
}

// attach puts another body of the same source in the place of the one that is read, and refuses one once the stream is closed.
func (r *borrowedReader) attach(body io.ReadCloser) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		_ = body.Close()
		return false
	}
	_ = r.body.Close()
	r.body = body
	return true
}

func (r *borrowedReader) shut() {
	r.once.Do(func() {
		r.mu.Lock()
		defer r.mu.Unlock()
		r.closed = true
		r.err = r.body.Close()
		close(r.stop)
	})
}

func (r *borrowedReader) Close() error {
	r.shut()
	<-r.done
	return safeLogError(r.ctx, r.log, "close", r.err)
}
