//go:build unix

package confined

import (
	"fmt"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

// The process watches itself. This is the limit that holds when it cannot: nothing here is watched, and the block is
// only asked for, not written to.
func TestTheSystemRefusesMemory(t *testing.T) {
	for limit, refused := range map[string]bool{"limit": true, "none": false} {
		out, err := exec.Command(os.Args[0], "unwatched-"+limit).CombinedOutput()
		if refused != (err != nil) || refused && !strings.Contains(string(out), "out of memory") && !strings.Contains(string(out), "address space") && !strings.Contains(string(out), "cannot allocate") || !refused && !strings.Contains(string(out), "has 3072 MiB") {
			t.Errorf("%s: %v %.300s", limit, err, out)
		}
	}
}

func unwatched(limit string) {
	if limit == "unwatched-limit" {
		if err := confine(greeting{Memory: 128 << 20, Time: 20 * time.Second}); err != nil {
			return // No error ends this program, so the test sees it.
		}
	}
	kept = append(kept, make([]byte, 3<<30))
	fmt.Println("has", len(kept[0])>>20, "MiB")
}
