package helm

import "context"

// maxIndexBytes bounds a repository index file. Refresh refuses to store a
// larger index, so every index that was refreshed successfully can be read. The
// largest public one has 28 MiB. Reading takes about thirty times the size in
// memory for a moment, so a larger bound would let one server ask for gigabytes.
const maxIndexBytes = 32 << 20

// awaitTransfer runs a blocking Helm transfer, which takes no context, and
// returns as soon as it ends or ctx is done. Whenever an error is returned,
// discard is called exactly once with whatever the transfer produced: at once
// for a failed transfer, or after an abandoned one finishes. An abandoned
// transfer is bounded by its HTTP timeout.
func awaitTransfer[T any](ctx context.Context, run func() (T, error), discard func(T)) (T, error) {
	type outcome struct {
		value T
		err   error
	}
	done := make(chan outcome, 1)
	go func() {
		value, err := run()
		done <- outcome{value, err}
	}()
	select {
	case result := <-done:
		if result.err != nil {
			discard(result.value)
		}
		return result.value, result.err
	case <-ctx.Done():
		go func() { discard((<-done).value) }()
		var zero T
		return zero, ctx.Err()
	}
}
