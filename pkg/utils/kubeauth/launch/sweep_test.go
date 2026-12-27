//go:build !windows

package launch

import (
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

// A plugin that is killed leaves the directory of its socket. The next one removes it, and nothing that lives or is not of this package.
func TestOnlyWhatADeadPluginLeftIsRemoved(t *testing.T) {
	temp, err := os.MkdirTemp("/tmp", "sweep") // The path of a socket has to be short.
	require.NoError(t, err)
	t.Cleanup(func() { _ = os.RemoveAll(temp) })
	at := func(name string) string { return filepath.Join(temp, name) }
	directory := func(name string) string {
		require.NoError(t, os.Mkdir(at(name), 0o700))
		return at(name)
	}
	listens := func(dir string) *net.UnixListener {
		listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: filepath.Join(dir, "s"), Net: "unix"})
		require.NoError(t, err)
		listener.SetUnlinkOnClose(false)
		t.Cleanup(func() { _ = listener.Close() })
		return listener
	}
	dies := func(dir string) { require.NoError(t, listens(dir).Close()) }

	dies(directory(place + "1"))
	directory(place + "2") // It was killed before it listened.
	listens(directory(place + "3"))
	dies(directory(place + "4"))
	require.NoError(t, os.WriteFile(filepath.Join(at(place+"4"), "notes"), nil, 0o600))
	dies(directory(place + "of-somebody"))
	dies(directory("elsewhere"))
	require.NoError(t, os.Symlink(at("elsewhere"), at(place+"5")))
	require.NoError(t, os.WriteFile(at(place+"6"), nil, 0o600))
	long := time.Now().Add(-time.Hour)
	entries, err := os.ReadDir(temp)
	require.NoError(t, err)
	for _, entry := range entries {
		require.NoError(t, os.Chtimes(at(entry.Name()), long, long))
	}
	dies(directory(place + "7")) // A plugin that starts just now has a socket before it listens.

	sweep(temp)

	left := []string{}
	entries, err = os.ReadDir(temp)
	require.NoError(t, err)
	for _, entry := range entries {
		left = append(left, entry.Name())
	}
	require.Equal(t, []string{"elsewhere", place + "3", place + "4", place + "5", place + "6", place + "7", place + "of-somebody"}, left)
	require.FileExists(t, filepath.Join(at(place+"4"), "s"))
	require.FileExists(t, filepath.Join(at("elsewhere"), "s"))
}
