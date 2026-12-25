package exec

import "syscall"

// machineID is the hardware UUID of the Mac, and empty when it cannot be read.
func machineID() string {
	id, _ := syscall.Sysctl("kern.uuid")
	return id
}
