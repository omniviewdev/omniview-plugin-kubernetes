//go:build unix

package exec

import (
	"errors"
	"os"
	"sync"

	"golang.org/x/sys/unix"
)

// inputQuiet is how long, in milliseconds, one look for typed input waits for it.
const inputQuiet = 10

// dropTyped reads and throws away what is typed into tty, from now until the returned function, which returns once what was
// typed by then is gone and nothing more is read. It reads all the while, and not only at the end: what the kernel has no
// room for waits in the session's writer, and would arrive after a single flush.
func dropTyped(tty *os.File) (stop func()) {
	quit, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		for drop(tty) {
			select {
			case <-quit:
				for dropped := true; dropped; {
					dropped = dropOne(tty)
				}
				return
			default:
			}
		}
	}()
	return sync.OnceFunc(func() {
		close(quit)
		<-done
	})
}

// drop looks once for typed input and discards it; false when tty is nothing that can be read.
func drop(tty *os.File) bool {
	_, ok := readTyped(tty)
	return ok
}

// dropOne discards what is there within one look, and says whether there was anything.
func dropOne(tty *os.File) bool {
	n, _ := readTyped(tty)
	return n > 0
}

func readTyped(tty *os.File) (n int, ok bool) {
	raw, err := tty.SyscallConn()
	if err != nil {
		return 0, false
	}
	var buf [512]byte
	controlled := raw.Control(func(fd uintptr) {
		polled := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLIN}}
		ready, pollErr := unix.Poll(polled, inputQuiet)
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
