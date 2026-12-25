//go:build unix

package exec

import (
	"context"
	"errors"
	"os"
	"time"

	"golang.org/x/sys/unix"
)

const (
	inputPoll  = 10                     // how long, in milliseconds, one look for typed input waits for it
	inputQuiet = 500 * time.Millisecond // how long nothing must be typed, as the shell opens, before it takes what comes
)

// inputNow is the clock of the quiet; a test has its own.
var inputNow = time.Now

// dropTyped reads and throws away what is typed into tty. quiet goes on until nothing has been typed for inputQuiet, so that
// the rest of a line that is being typed goes too, or until ctx ends; stop ends the drop at once. Both return once nothing
// more is read. It reads all the while, and not only at the end: what the kernel has no room for waits in the session's
// writer, and would arrive after a single flush.
func dropTyped(tty *os.File) (quiet func(context.Context), stop func()) {
	until, done := make(chan context.Context, 1), make(chan struct{})
	go func() {
		defer close(done)
		var ctx context.Context // set once the input has to fall quiet
		var last time.Time
		for {
			var at time.Time // before the look: an empty one says that nothing had come by then
			if ctx != nil {
				at = inputNow()
			}
			n, ok := readTyped(tty)
			switch {
			case !ok:
				return
			case ctx == nil:
				select {
				case ctx = <-until:
					last = inputNow()
				default:
				}
			case ctx.Err() != nil:
				return
			case n > 0:
				last = at
			case at.Sub(last) >= inputQuiet:
				return
			}
		}
	}()
	quiet = func(ctx context.Context) {
		select {
		case until <- ctx:
		default:
		}
		<-done
	}
	ended, end := context.WithCancel(context.Background())
	end()
	return quiet, func() { quiet(ended) }
}

// readTyped looks once for typed input and discards it: how much there was, and false when tty is nothing that can be read.
func readTyped(tty *os.File) (n int, ok bool) {
	raw, err := tty.SyscallConn()
	if err != nil {
		return 0, false
	}
	var buf [512]byte
	controlled := raw.Control(func(fd uintptr) {
		polled := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLIN}}
		ready, pollErr := unix.Poll(polled, inputPoll)
		switch {
		case errors.Is(pollErr, unix.EINTR) || pollErr == nil && ready == 0:
			ok = true
		case pollErr == nil && polled[0].Revents&unix.POLLIN != 0:
			read, readErr := unix.Read(int(fd), buf[:])
			n, ok = max(read, 0), readErr == nil && read > 0 || errors.Is(readErr, unix.EAGAIN)
		}
	})
	return n, ok && controlled == nil
}
