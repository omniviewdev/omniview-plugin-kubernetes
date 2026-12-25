package operate

import (
	"os"
	"testing"
)

// The process that a plan starts for the chart runs from this binary.
func TestMain(m *testing.M) {
	if Worker() {
		return
	}
	os.Exit(m.Run())
}
