package launch

import (
	"os"
	"os/exec"

	"golang.org/x/sys/windows"
)

var ending = []os.Signal{os.Interrupt}

// group is a job, which holds a process and all that it starts.
type group struct {
	job     windows.Handle
	process *os.Process
}

func start(cmd *exec.Cmd) (group, error) {
	if err := cmd.Start(); err != nil {
		return group{}, err
	}
	g := group{process: cmd.Process}
	// Without the job only the process itself can be ended. The job does not end with the launcher: a browser may be in it.
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return g, nil
	}
	process, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, uint32(cmd.Process.Pid))
	if err == nil {
		err = windows.AssignProcessToJobObject(job, process)
		_ = windows.CloseHandle(process)
	}
	if err != nil {
		_ = windows.CloseHandle(job)
		return g, nil
	}
	g.job = job
	return g, nil
}

// ask does nothing: a program without a window cannot be asked here.
func (g group) ask() {}

func (g group) end() {
	if g.job != 0 {
		_ = windows.TerminateJobObject(g.job, 1)
	}
	_ = g.process.Kill()
}

func codeOf(state *os.ProcessState) int { return state.ExitCode() }
