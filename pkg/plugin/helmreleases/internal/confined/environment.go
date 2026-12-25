//go:build !race

package confined

var environment = []string{"GOTRACEBACK=none", "GOMAXPROCS=4"}
