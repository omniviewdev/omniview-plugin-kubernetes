package exec

import (
	"fmt"
	"syscall"
	"unsafe"
)

// hostUUID is the hardware UUID of the Mac (IOPlatformUUID, by gethostuuid(2)), and empty when it cannot be read.
func hostUUID() string {
	var id [16]byte
	wait := syscall.Timespec{Sec: 5}
	if _, _, errno := syscall.Syscall(syscall.SYS_GETHOSTUUID, uintptr(unsafe.Pointer(&id)), uintptr(unsafe.Pointer(&wait)), 0); errno != 0 { //nolint:gosec // G103: the call fills the 16 bytes
		return ""
	}
	return fmt.Sprintf("%X-%X-%X-%X-%X", id[:4], id[4:6], id[6:8], id[8:10], id[10:])
}
