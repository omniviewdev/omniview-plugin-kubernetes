package exec

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/omniview/kubernetes/pkg/pluginid"
	"github.com/omniviewdev/plugin-sdk/pkg/state"
)

// shellRecord is one Node shell Pod that a plugin process asked for, kept in the plugin's store until the Pod is gone.
type shellRecord struct {
	Connection string `json:"connection"`
	Namespace  string `json:"namespace"`
	Name       string `json:"name"`
	Node       string `json:"node"`
	// Context is the kubeconfig context of the connection, for the command that a person is told. Older records have none.
	Context string `json:"context,omitempty"`
	UID     string `json:"uid,omitempty"`
	// Machine and PID name the process that holds the shell's stream. No other process ever can.
	Machine string `json:"machine"`
	PID     int    `json:"pid"`
	// Created is when the Pod was asked for: once its deadline has ended it, the record goes.
	Created time.Time `json:"created"`
}

// machineID names this machine in a record: a hash of hostUUID, read once, and empty when that cannot be read.
var machineID = sync.OnceValue(func() string { return hashedHost(hostUUID()) })

func hashedHost(id string) string {
	if id == "" {
		return ""
	}
	sum := sha256.Sum256([]byte("omniview/node-shell " + id))
	return hex.EncodeToString(sum[:])
}

// over reports that no shell of the Pod can be running: this process does not hold it, and the process that did is one of
// this machine and has ended, or is this one. A store is copied with a profile (a channel switch, a backup, a second Mac),
// so a record says nothing about a process of another machine, and its Pod is left to its deadline.
func (s shellRecord) over() bool {
	if _, held := liveShells.Load(s.Name); held {
		return false
	}
	machine := machineID()
	return machine != "" && s.Machine == machine && (s.PID == os.Getpid() || !processRuns(s.PID))
}

// processRuns reports that a process of this ID runs. An ID that was given to another process counts as running: its
// record waits.
func processRuns(pid int) bool {
	if pid <= 0 {
		return true
	}
	process, err := os.FindProcess(pid)
	if err != nil {
		// Windows fails here for a process that has ended, with ERROR_INVALID_PARAMETER. Any other failure, access denied
		// among them, is of a process that may run.
		return runtime.GOOS != "windows" || !errors.Is(err, syscall.Errno(87))
	}
	defer func() { _ = process.Release() }()
	return !errors.Is(process.Signal(syscall.Signal(0)), os.ErrProcessDone)
}

// openRecords opens the folder of the records in the plugin's store, one file for each Pod, so that two writers never
// rewrite each other's. It is nil until Register, and no record is kept: a plugin that only describes itself writes nothing.
var openRecords func() (*os.Root, error)

func openShellRecords() (*os.Root, error) {
	root, err := state.OpenPluginRoot(pluginid.ID)
	if err != nil {
		return nil, err
	}
	defer func() { _ = root.Close() }()
	store, err := state.OpenDirectory(root, "store", true)
	if err != nil {
		return nil, err
	}
	defer func() { _ = store.Close() }()
	return state.OpenDirectory(store, "node-shells", true)
}

const recordSuffix = ".json"

// recordShell writes the record of a Pod whole: a reader sees the one before or this one.
func recordShell(shell shellRecord) error {
	if openRecords == nil {
		return nil
	}
	folder, err := openRecords()
	if err != nil {
		return err
	}
	defer func() { _ = folder.Close() }()
	data, err := json.Marshal(shell)
	if err != nil {
		return err
	}
	name := shell.Name + recordSuffix
	if err := folder.WriteFile(name+".new", data, 0o600); err != nil {
		return err
	}
	return folder.Rename(name+".new", name)
}

func forgetShell(name string) error {
	if openRecords == nil {
		return nil
	}
	folder, err := openRecords()
	if err != nil {
		return err
	}
	defer func() { _ = folder.Close() }()
	if err := folder.Remove(name + recordSuffix); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}

// recordedShells reads every record. A file that is no record of a Node shell Pod is passed over.
func recordedShells() ([]shellRecord, error) {
	if openRecords == nil {
		return nil, nil
	}
	folder, err := openRecords()
	if err != nil {
		return nil, err
	}
	defer func() { _ = folder.Close() }()
	entries, err := fs.ReadDir(folder.FS(), ".")
	if err != nil {
		return nil, err
	}
	var shells []shellRecord
	for _, entry := range entries {
		if !strings.HasSuffix(entry.Name(), recordSuffix) {
			continue
		}
		data, err := folder.ReadFile(entry.Name())
		if errors.Is(err, fs.ErrNotExist) { // removed since the folder was listed
			continue
		}
		if err != nil {
			return shells, err
		}
		var shell shellRecord
		if json.Unmarshal(data, &shell) == nil && shell.Name+recordSuffix == entry.Name() && strings.HasPrefix(shell.Name, debugPodPrefix) {
			shells = append(shells, shell)
		}
	}
	return shells, nil
}
