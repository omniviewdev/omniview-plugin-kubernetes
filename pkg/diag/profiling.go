package diag

import "runtime"

// PprofEnv is the variable the host sets when developer profiling is enabled.
// The SDK starts its loopback profiling server under the same condition.
const PprofEnv = "OMNIVIEW_PLUGIN_PPROF_ENABLED"

const (
	// MutexProfileFraction samples one in this many contended mutex events.
	MutexProfileFraction = 10
	// BlockProfileRate samples one blocking event per this many nanoseconds blocked.
	BlockProfileRate = 100_000
)

// ProfilingEnabled reports whether the environment opts this process into profiling.
func ProfilingEnabled(getenv func(string) string) bool {
	return getenv(PprofEnv) == "true"
}

// EnableProfiling turns on block and mutex sampling when the environment opts
// into local profiling, and does nothing otherwise, so a process that never
// enables profiling pays no sampling cost. CPU profile phase labels are not set
// here: telemetry.Phase labels while the SDK's profiler runs.
func EnableProfiling(getenv func(string) string) bool {
	return enableProfiling(getenv, runtime.SetMutexProfileFraction, runtime.SetBlockProfileRate)
}

func enableProfiling(getenv func(string) string, setMutex func(int) int, setBlock func(int)) bool {
	if !ProfilingEnabled(getenv) {
		return false
	}
	setMutex(MutexProfileFraction)
	setBlock(BlockProfileRate)
	return true
}
