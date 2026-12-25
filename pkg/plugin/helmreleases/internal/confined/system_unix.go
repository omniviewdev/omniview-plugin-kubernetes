//go:build unix

package confined

import (
	"os/exec"

	"golang.org/x/sys/unix"
)

// reserve is the room for memory that the runtime of Go maps and does not use.
const reserve = 256 << 20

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
