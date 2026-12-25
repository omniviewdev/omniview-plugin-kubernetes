//go:build !darwin

package exec

import (
	"os"
	"strings"
)

// hostUUID is the machine-id of the system, or the host name where there is none, and empty when neither can be read.
func hostUUID() string {
	if id, err := os.ReadFile("/etc/machine-id"); err == nil {
		if text := strings.TrimSpace(string(id)); text != "" {
			return text
		}
	}
	name, _ := os.Hostname()
	return name
}
