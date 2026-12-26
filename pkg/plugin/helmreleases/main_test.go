package helmreleases

import (
	"os"
	"testing"
)

// A chart is opened in a process of its own, which is this program again.
func TestMain(m *testing.M) {
	if Worker() {
		return
	}
	os.Exit(m.Run())
}
