//go:build !windows

package launch

import (
	"io/fs"
	"os"
	"syscall"
)

// errNobody is what a socket answers that nobody listens at.
const errNobody = syscall.ECONNREFUSED

// mine says whether the user of this process owns the file.
func mine(info fs.FileInfo) bool {
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && int(stat.Uid) == os.Getuid()
}
