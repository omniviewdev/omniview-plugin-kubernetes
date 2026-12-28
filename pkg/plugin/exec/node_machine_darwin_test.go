package exec

import (
	osexec "os/exec"
	"regexp"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// Two Macs never share a machine: it is the hardware's UUID, and not one of the kernel's build.
func TestTheMachineIsTheMacsHardwareUUID(t *testing.T) {
	out, err := osexec.Command("ioreg", "-rd1", "-c", "IOPlatformExpertDevice").Output()
	require.NoError(t, err)
	found := regexp.MustCompile(`"IOPlatformUUID" = "([0-9A-F-]{36})"`).FindSubmatch(out)
	require.NotNil(t, found)
	assert.Equal(t, hashedHost(string(found[1])), machineID())
	assert.NotContains(t, machineID(), string(found[1]), "the store holds a hash, not the Mac's UUID")
}
