//go:build !windows

package kubeauth

import (
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// processes asks ps, which says the same on macOS and Linux.
func processes() []process {
	list, err := exec.Command("ps", "-axo", "pid=,ppid=,etime=,command=").Output()
	if err != nil {
		return nil
	}
	return listed(string(list))
}

func listed(list string) []process {
	var all []process
	for line := range strings.Lines(list) {
		fields := strings.Fields(line)
		if len(fields) < 4 {
			continue
		}
		pid, err := strconv.Atoi(fields[0])
		parent, other := strconv.Atoi(fields[1])
		if err != nil || other != nil {
			continue
		}
		all = append(all, process{pid: pid, parent: parent, age: elapsed(fields[2]), command: strings.Join(fields[3:], " ")})
	}
	return all
}

// elapsed reads [[days-]hours:]minutes:seconds.
func elapsed(text string) time.Duration {
	days, clock, has := strings.Cut(text, "-")
	if !has {
		days, clock = "0", text
	}
	total, _ := strconv.Atoi(days)
	parts := strings.Split(clock, ":")
	if len(parts) == 2 {
		parts = append([]string{"0"}, parts...)
	}
	for i, part := range parts {
		count, _ := strconv.Atoi(part)
		total = total*[]int{24, 60, 60}[min(i, 2)] + count
	}
	return time.Duration(total) * time.Second
}

func askToEnd(pid int) { _ = syscall.Kill(pid, syscall.SIGTERM) }

func endNow(pid int) { _ = syscall.Kill(pid, syscall.SIGKILL) }
