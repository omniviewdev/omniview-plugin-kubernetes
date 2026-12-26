//go:build unix

package confined

import (
	"os/exec"

	"golang.org/x/sys/unix"
)

func start(cmd *exec.Cmd, _ Limits) (release func(), err error) { return func() {}, cmd.Start() }

// confine has the system limit this process. It writes no file, also none with its memory in it.
func confine(limits greeting) error {
	for _, l := range []struct {
		what int
		to   uint64
	}{{unix.RLIMIT_CORE, 0}, {unix.RLIMIT_FSIZE, 0}, {unix.RLIMIT_CPU, uint64(limits.Time.Seconds())*4 + 1}} {
		if err := unix.Setrlimit(l.what, &unix.Rlimit{Cur: l.to, Max: l.to}); err != nil {
			return err
		}
	}
	return confineMemory(limits.Memory + reserve)
}

// Seal has the system refuse this process to open a file or a connection and to start a program from now on: each needs a
// new descriptor. What is open stays open, and what needs no descriptor, such as removing a file, is not refused.
func Seal() error { return unix.Setrlimit(unix.RLIMIT_NOFILE, &unix.Rlimit{}) }
