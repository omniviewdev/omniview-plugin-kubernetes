package confined

import "golang.org/x/sys/unix"

func itself(path string) string { return path }

// confineMemory limits the size of the address space. macOS counts hundreds of GiB that it shares with every process,
// and refuses a limit below what there is, so the smallest one that it takes is looked for first.
func confineMemory(limit uint64) error {
	const most = uint64(1) << 46
	low, high := uint64(0), most
	for high-low > 16<<20 {
		middle := low + (high-low)/2
		if unix.Setrlimit(unix.RLIMIT_AS, &unix.Rlimit{Cur: middle, Max: most}) == nil {
			high = middle
		} else {
			low = middle
		}
	}
	return unix.Setrlimit(unix.RLIMIT_AS, &unix.Rlimit{Cur: high + limit, Max: high + limit})
}
