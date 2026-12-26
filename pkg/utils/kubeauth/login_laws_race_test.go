//go:build race

package kubeauth

import "os"

// The orders run in one goroutine at a time, so there is little for the detector to find in many of them, and it is slow.
func init() { lawDepth, lawOrders = 2, 2_000 }

// The launcher of the login programs is this binary here, and one with the detector waits a second before it ends.
func init() { _ = os.Setenv("GORACE", "atexit_sleep_ms=0") }
