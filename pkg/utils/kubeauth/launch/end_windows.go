package launch

import (
	"os"
	"os/exec"
	"unsafe"

	"golang.org/x/sys/windows"
)

var ending = []os.Signal{os.Interrupt}

func apart(*exec.Cmd) {}

// end ends the program with what is the login going on. One without a window cannot be asked to end here.
func end(program int) {
	for _, pid := range going(processes(), program) {
		process, err := windows.OpenProcess(windows.PROCESS_TERMINATE, false, uint32(pid))
		if err != nil {
			continue
		}
		_ = windows.TerminateProcess(process, 1)
		_ = windows.CloseHandle(process)
	}
}

func processes() []process {
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil
	}
	defer func() { _ = windows.CloseHandle(snapshot) }()
	var all []process
	entry := windows.ProcessEntry32{}
	entry.Size = uint32(unsafe.Sizeof(entry))
	for err = windows.Process32First(snapshot, &entry); err == nil; err = windows.Process32Next(snapshot, &entry) {
		all = append(all, process{pid: int(entry.ProcessID), parent: int(entry.ParentProcessID), command: []string{windows.UTF16ToString(entry.ExeFile[:])}})
	}
	return all
}

func codeOf(state *os.ProcessState) int { return state.ExitCode() }
