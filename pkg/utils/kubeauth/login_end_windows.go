package kubeauth

import (
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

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
		all = append(all, process{
			pid: int(entry.ProcessID), parent: int(entry.ParentProcessID), age: ageOf(entry.ProcessID), command: windows.UTF16ToString(entry.ExeFile[:]),
		})
	}
	return all
}

// ageOf is 0 for a process that cannot be asked, which is none that the plugin started.
func ageOf(pid uint32) time.Duration {
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return 0
	}
	defer func() { _ = windows.CloseHandle(handle) }()
	var created, exited, kernel, user windows.Filetime
	if windows.GetProcessTimes(handle, &created, &exited, &kernel, &user) != nil {
		return 0
	}
	return time.Since(time.Unix(0, created.Nanoseconds()))
}

// A program without a window cannot be asked to end here.
func askToEnd(pid int) { endNow(pid) }

func endNow(pid int) {
	handle, err := windows.OpenProcess(windows.PROCESS_TERMINATE, false, uint32(pid))
	if err != nil {
		return
	}
	defer func() { _ = windows.CloseHandle(handle) }()
	_ = windows.TerminateProcess(handle, 1)
}
