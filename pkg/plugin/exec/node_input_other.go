//go:build !unix

package exec

import "os"

// dropTyped has nothing to do here: the SDK makes no terminal for a session on this platform.
func dropTyped(*os.File) (stop func()) { return func() {} }
