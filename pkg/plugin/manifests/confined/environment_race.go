//go:build race

package confined

// The race detector makes every process sleep for a second at its end.
var environment = []string{"GOTRACEBACK=none", "GOMAXPROCS=4", "GORACE=atexit_sleep_ms=0"}
