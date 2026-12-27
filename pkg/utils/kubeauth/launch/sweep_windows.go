package launch

import (
	"io/fs"

	"golang.org/x/sys/windows"
)

// errNobody is what a socket answers that nobody listens at.
const errNobody = windows.WSAECONNREFUSED

// mine says whether the user of this process owns the file. The directory of temporary files is that of the user here.
func mine(fs.FileInfo) bool { return true }
