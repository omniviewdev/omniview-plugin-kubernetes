//go:build !unix

package exec

import (
	"context"
	"os"
)

// dropTyped has nothing to do here: the SDK makes no terminal for a session on this platform.
func dropTyped(*os.File) (quiet func(context.Context), stop func()) {
	return func(context.Context) {}, func() {}
}
