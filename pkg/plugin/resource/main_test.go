package resource

import (
	"os"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases"
)

// The process that a plan of an upgrade starts for the chart runs from this binary.
func TestMain(m *testing.M) {
	if helmreleases.Worker() {
		return
	}
	os.Exit(m.Run())
}
