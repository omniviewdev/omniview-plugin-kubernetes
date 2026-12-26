//go:build race

package kubeauth

// The orders run in one goroutine at a time, so there is little for the detector to find in many of them, and it is slow.
func init() { lawDepth, lawOrders = 2, 2_000 }
