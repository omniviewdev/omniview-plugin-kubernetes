package launch

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// processes reads them from the system itself: a small one has no ps.
func processes() []process {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil
	}
	var all []process
	for _, entry := range entries {
		pid, err := strconv.Atoi(entry.Name())
		if err != nil {
			continue
		}
		stat, err := os.ReadFile(filepath.Join("/proc", entry.Name(), "stat"))
		if err != nil {
			continue
		}
		// The name of the program is in brackets, and can hold any character.
		fields := strings.Fields(string(stat[strings.LastIndexByte(string(stat), ')')+1:]))
		if len(fields) < 3 {
			continue
		}
		parent, _ := strconv.Atoi(fields[1])
		group, _ := strconv.Atoi(fields[2])
		line, _ := os.ReadFile(filepath.Join("/proc", entry.Name(), "cmdline"))
		all = append(all, process{pid: pid, parent: parent, group: group, command: strings.Split(strings.TrimRight(string(line), "\x00"), "\x00")})
	}
	return all
}
