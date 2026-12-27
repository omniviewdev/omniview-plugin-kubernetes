package helmsources

import (
	"os"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases"
)

// The process that reads an index runs from this binary.
func TestMain(m *testing.M) {
	if helmreleases.Worker() {
		return
	}
	os.Exit(m.Run())
}
