//go:build !windows && !linux

package launch

import (
	"os/exec"
	"strconv"
	"strings"
)

func processes() []process {
	list, err := exec.Command("/bin/ps", "-axo", "pid=,ppid=,pgid=,command=").Output()
	if err != nil {
		return nil
	}
	var all []process
	for line := range strings.Lines(string(list)) {
		fields := strings.Fields(line)
		if len(fields) < 4 {
			continue
		}
		pid, _ := strconv.Atoi(fields[0])
		parent, _ := strconv.Atoi(fields[1])
		group, _ := strconv.Atoi(fields[2])
		all = append(all, process{pid: pid, parent: parent, group: group, command: fields[3:]})
	}
	return all
}
