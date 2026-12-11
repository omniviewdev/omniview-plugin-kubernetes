//go:build !darwin && !linux

package auditevidence

import (
	"os"

	audit "github.com/omniviewdev/plugin-sdk/pkg/audit/v1"
)

const localFilesSupported = false

// Refuse local-source and local-credential opens where the no-symlink grant
// implementation is unavailable. Do not substitute an unchecked open.
func openLocalFile(string, string, string) (*os.File, fileStamp, error) {
	return nil, fileStamp{}, audit.ErrUnsupported
}
