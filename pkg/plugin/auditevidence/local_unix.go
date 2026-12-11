//go:build darwin || linux

package auditevidence

import (
	"errors"
	"os"
	"strings"

	audit "github.com/omniviewdev/plugin-sdk/pkg/audit/v1"
	"golang.org/x/sys/unix"
)

const dirFlags = unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC | unix.O_NOFOLLOW | unix.O_NONBLOCK
const localFilesSupported = true

func localError(err error) error {
	if errors.Is(err, unix.EACCES) || errors.Is(err, unix.EPERM) || errors.Is(err, unix.ELOOP) || errors.Is(err, unix.ENOTDIR) {
		return audit.ErrForbidden
	}
	return audit.ErrUnavailable
}

// Walk from the true root with O_NOFOLLOW at every component. In particular,
// a race between validation and the native open cannot traverse a symlink.
// Only the named regular, singly-linked file is opened; a FIFO cannot block.
func openLocalFile(dir, name, expectedDirectory string) (*os.File, fileStamp, error) {
	fd, err := unix.Open("/", dirFlags, 0)
	if err != nil {
		return nil, fileStamp{}, localError(err)
	}
	for component := range strings.SplitSeq(strings.TrimPrefix(dir, "/"), "/") {
		if component == "" {
			continue
		}
		next, err := unix.Openat(fd, component, dirFlags, 0)
		_ = unix.Close(fd)
		if err != nil {
			return nil, fileStamp{}, localError(err)
		}
		fd = next
	}
	defer func() { _ = unix.Close(fd) }()
	var stat unix.Stat_t
	if unix.Fstat(fd, &stat) != nil {
		return nil, fileStamp{}, audit.ErrUnavailable
	}
	parentDev, parentInode := uint64(stat.Dev), stat.Ino
	if expectedDirectory != "" && fileID(parentDev, parentInode) != expectedDirectory {
		return nil, fileStamp{}, audit.ErrResetRequired
	}
	native, err := unix.Openat(fd, name, unix.O_RDONLY|unix.O_CLOEXEC|unix.O_NOFOLLOW|unix.O_NONBLOCK, 0)
	if err != nil {
		return nil, fileStamp{}, localError(err)
	}
	if unix.Fstat(native, &stat) != nil {
		_ = unix.Close(native)
		return nil, fileStamp{}, audit.ErrUnavailable
	}
	if stat.Mode&unix.S_IFMT != unix.S_IFREG || stat.Nlink != 1 {
		_ = unix.Close(native)
		return nil, fileStamp{}, audit.ErrForbidden
	}
	stamp := fileStamp{dev: uint64(stat.Dev), inode: stat.Ino, owner: uint64(stat.Uid), size: stat.Size,
		parentDev: parentDev, parentInode: parentInode, mtime: stat.Mtim.Nano(), ctime: stat.Ctim.Nano(), permissions: uint32(stat.Mode & 0o777)}
	return os.NewFile(uintptr(native), "audit-source"), stamp, nil
}
