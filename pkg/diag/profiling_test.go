package diag

import (
	"runtime"
	"testing"
)

type profileRates struct {
	mutex, block int
	calls        int
}

func (r *profileRates) setMutex(v int) int { r.mutex, r.calls = v, r.calls+1; return 0 }
func (r *profileRates) setBlock(v int)     { r.block, r.calls = v, r.calls+1 }

func env(value string, set bool) func(string) string {
	return func(key string) string {
		if set && key == PprofEnv {
			return value
		}
		return ""
	}
}

func TestEnableProfilingSetsRatesOnlyWhenOptedIn(t *testing.T) {
	for _, tc := range []struct {
		name    string
		getenv  func(string) string
		enabled bool
	}{
		{"unset", env("", false), false},
		{"empty", env("", true), false},
		{"false", env("false", true), false},
		{"numeric", env("1", true), false},
		{"upper", env("TRUE", true), false},
		{"true", env("true", true), true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var rates profileRates
			if got := enableProfiling(tc.getenv, rates.setMutex, rates.setBlock); got != tc.enabled {
				t.Fatalf("enabled = %v, want %v", got, tc.enabled)
			}
			if tc.enabled {
				if rates.mutex != MutexProfileFraction || rates.block != BlockProfileRate {
					t.Fatalf("rates = %+v", rates)
				}
				return
			}
			if rates.calls != 0 {
				t.Fatalf("disabled profiling touched runtime state: %+v", rates)
			}
		})
	}
}

func TestEnableProfilingAppliesMutexFractionToRuntime(t *testing.T) {
	previous := runtime.SetMutexProfileFraction(-1)
	t.Cleanup(func() {
		runtime.SetMutexProfileFraction(previous)
		runtime.SetBlockProfileRate(0)
	})
	runtime.SetMutexProfileFraction(0)
	if EnableProfiling(env("false", true)) || runtime.SetMutexProfileFraction(-1) != 0 {
		t.Fatal("runtime mutex sampling changed without opt-in")
	}
	if !EnableProfiling(env("true", true)) || runtime.SetMutexProfileFraction(-1) != MutexProfileFraction {
		t.Fatal("runtime mutex sampling not enabled by opt-in")
	}
}
