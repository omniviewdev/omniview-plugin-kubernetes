//go:build !windows

package launch

import (
	"os"
	"os/exec"
	"syscall"
)

var ending = []os.Signal{syscall.SIGTERM, syscall.SIGINT, syscall.SIGHUP}

// group is a process with all that it starts and that does not leave it.
type group int

func start(cmd *exec.Cmd) (group, error) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return 0, err
	}
	return group(cmd.Process.Pid), nil
}

func (g group) ask() { _ = syscall.Kill(-int(g), syscall.SIGTERM) }

func (g group) end() { _ = syscall.Kill(-int(g), syscall.SIGKILL) }

func codeOf(state *os.ProcessState) int {
	if status, ok := state.Sys().(syscall.WaitStatus); ok && status.Signaled() {
		return 128 + int(status.Signal())
	}
	return state.ExitCode()
}
