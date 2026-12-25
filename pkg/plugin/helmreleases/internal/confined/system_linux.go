package confined

import "golang.org/x/sys/unix"

// itself is the binary that runs, also when an update has replaced it.
func itself(string) string { return "/proc/self/exe" }

// confineMemory limits what the process may write to. The kernel counts it with every mapping.
func confineMemory(limit uint64) error {
	return unix.Setrlimit(unix.RLIMIT_DATA, &unix.Rlimit{Cur: limit, Max: limit})
}
