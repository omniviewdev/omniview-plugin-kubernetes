//go:build !windows

package launch

import (
	"os"
	"os/exec"
	"slices"
	"syscall"
	"time"
)

var ending = []os.Signal{syscall.SIGTERM, syscall.SIGINT, syscall.SIGHUP}

// apart gives the program a group, by which a process that leaves it for one of its own is told.
func apart(cmd *exec.Cmd) { cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true} }

// end ends the program with what is the login going on.
func end(program int) {
	left := going(processes(), program)
	for _, pid := range left {
		_ = syscall.Kill(pid, syscall.SIGTERM)
	}
	for began := time.Now(); time.Since(began) < patience; time.Sleep(20 * time.Millisecond) {
		left = slices.DeleteFunc(left, func(pid int) bool { return syscall.Kill(pid, 0) != nil })
		if len(left) == 0 {
			return
		}
	}
	for _, pid := range left {
		_ = syscall.Kill(pid, syscall.SIGKILL)
	}
}

func codeOf(state *os.ProcessState) int {
	if status, ok := state.Sys().(syscall.WaitStatus); ok && status.Signaled() {
		return 128 + int(status.Signal())
	}
	return state.ExitCode()
}
