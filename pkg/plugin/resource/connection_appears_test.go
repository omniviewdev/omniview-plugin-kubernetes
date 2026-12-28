package resource

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
)

// A kubeconfig that is made, or made again, while the plugin runs is listed by the watch: the plugin opens what it has listed, so a
// file that only a refresh of the person finds is one the pages do not have.
func TestTheWatchListsAKubeconfigThatAppears(t *testing.T) {
	type step struct {
		does func(t *testing.T, home string)
		want []string
	}
	config := func(home string) string { return filepath.Join(home, ".kube", "config") }
	write := func(at func(string) string, name string) func(*testing.T, string) {
		return func(t *testing.T, home string) {
			require.NoError(t, os.MkdirAll(filepath.Dir(at(home)), 0o700))
			writeConnectionTestConfig(t, at(home), name)
		}
	}
	other := func(home string) string { return filepath.Join(home, "work", "config") }
	for name, tc := range map[string]struct {
		before func(t *testing.T, home string)
		paths  []func(string) string
		steps  []step
	}{
		"the first one, with its folder": {
			steps: []step{{write(config, "kind-first"), []string{"kind-first"}}},
		},
		"the folder goes and another is made": {
			before: write(config, "before"),
			steps: []step{
				{func(t *testing.T, home string) { require.NoError(t, os.RemoveAll(filepath.Join(home, ".kube"))) }, nil},
				{write(config, "after"), []string{"after"}},
			},
		},
		"the folder is renamed away and another is made": {
			before: write(config, "before"),
			steps: []step{
				{func(t *testing.T, home string) {
					require.NoError(t, os.Rename(filepath.Join(home, ".kube"), filepath.Join(home, ".kube.old")))
				}, nil},
				{write(config, "after"), []string{"after"}},
			},
		},
		"the file goes and comes back": {
			before: write(config, "before"),
			steps: []step{
				{func(t *testing.T, home string) { require.NoError(t, os.Remove(config(home))) }, nil},
				{write(config, "after"), []string{"after"}},
			},
		},
		"an empty file is filled": {
			before: func(t *testing.T, home string) {
				require.NoError(t, os.MkdirAll(filepath.Join(home, ".kube"), 0o700))
				require.NoError(t, os.WriteFile(config(home), nil, 0o600))
			},
			steps: []step{{write(config, "filled"), []string{"filled"}}},
		},
		"a second file of the setting, with its folder": {
			before: write(config, "first"),
			paths:  []func(string) string{config, other},
			steps:  []step{{write(other, "second"), []string{"first", "second"}}},
		},
	} {
		t.Run(name, func(t *testing.T) {
			home := t.TempDir()
			t.Setenv("AWS_CONFIG_FILE", os.DevNull)
			t.Setenv("AWS_SHARED_CREDENTIALS_FILE", os.DevNull)
			if tc.before != nil {
				tc.before(t, home)
			}
			if tc.paths == nil {
				tc.paths = []func(string) string{config}
			}
			paths := make([]string, 0, len(tc.paths))
			for _, at := range tc.paths {
				paths = append(paths, at(home))
			}

			// The limit is what a list that never comes fails by.
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			provider := &kubeConnectionProvider{logger: zap.NewNop().Sugar(), look: 20 * time.Millisecond}
			updates, err := provider.WatchConnections(connectionTestSession(ctx, paths...))
			require.NoError(t, err)
			<-updates

			for _, step := range tc.steps {
				step.does(t, home)
				var listed []string
			waits:
				for {
					select {
					case connections := <-updates:
						listed = listed[:0]
						for _, connection := range connections {
							listed = append(listed, connection.Name)
						}
						slices.Sort(listed)
						if slices.Equal(listed, step.want) {
							break waits
						}
					case <-ctx.Done():
						t.Fatalf("listed %q, want %q", listed, step.want)
					}
				}
			}
		})
	}
}
