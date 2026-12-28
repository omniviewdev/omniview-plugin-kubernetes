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
	real := func(home string) string { return filepath.Join(home, "real", "config") }
	remove := func(of ...string) func(*testing.T, string) {
		return func(t *testing.T, home string) {
			require.NoError(t, os.RemoveAll(filepath.Join(home, filepath.Join(of...))))
		}
	}
	rename := func(t *testing.T, home string) {
		require.NoError(t, os.Rename(filepath.Join(home, ".kube"), filepath.Join(home, ".kube.old")))
	}
	link := func(to string) func(*testing.T, string) {
		return func(t *testing.T, home string) {
			require.NoError(t, os.RemoveAll(filepath.Join(home, ".kube")))
			require.NoError(t, os.Symlink(filepath.Join(home, to), filepath.Join(home, ".kube")))
		}
	}
	linked := func(t *testing.T, home string) {
		write(real, "before")(t, home)
		link("real")(t, home)
	}
	// What is written in place after a folder was replaced is read only where the folder that is there now is watched.
	edited := step{write(config, "edited"), []string{"edited"}}
	// pointed makes the kubeconfig a link, as `ln -sfn` does.
	pointed := func(t *testing.T, home, to string) {
		require.NoError(t, os.MkdirAll(filepath.Dir(config(home)), 0o700))
		require.NoError(t, os.RemoveAll(config(home)))
		require.NoError(t, os.Symlink(to, config(home)))
	}
	named := func(name string) func(string) string {
		return func(home string) string { return filepath.Join(home, ".kube", name) }
	}
	for name, tc := range map[string]struct {
		before func(t *testing.T, home string)
		paths  []func(string) string
		// aws is where the AWS config file is, where there is one.
		aws   string
		steps []step
	}{
		"the first one, with its folder": {
			steps: []step{{write(config, "kind-first"), []string{"kind-first"}}},
		},
		"the folder goes and another is made": {
			before: write(config, "before"),
			steps:  []step{{remove(".kube"), nil}, {write(config, "after"), []string{"after"}}, edited},
		},
		"the folder is renamed away and another is made": {
			before: write(config, "before"),
			steps:  []step{{rename, nil}, {write(config, "after"), []string{"after"}}, edited},
		},
		// The folder above holds the AWS file, so what its watch says of the folder is not of a kubeconfig or a profile.
		"the folder is renamed away beside the AWS file": {
			before: write(config, "before"),
			aws:    "aws-config",
			steps:  []step{{rename, nil}},
		},
		"the folder is a link whose target goes and is made again": {
			before: linked,
			steps:  []step{{remove("real"), nil}, {write(real, "after"), []string{"after"}}, edited},
		},
		"the folder is a link that is pointed elsewhere": {
			before: func(t *testing.T, home string) {
				write(other, "other")(t, home)
				linked(t, home)
			},
			steps: []step{{link("work"), []string{"other"}}, edited},
		},
		"the folder is a link that a folder replaces": {
			before: linked,
			steps: []step{{func(t *testing.T, home string) {
				remove(".kube")(t, home)
				write(config, "after")(t, home)
			}, []string{"after"}}, edited},
		},
		"the file is a link that is switched": {
			before: func(t *testing.T, home string) {
				write(named("prod"), "prod")(t, home)
				write(named("dev"), "dev")(t, home)
				pointed(t, home, "prod")
			},
			steps: []step{{func(t *testing.T, home string) { pointed(t, home, "dev") }, []string{"dev"}}, edited},
		},
		"the file is a link that a file replaces": {
			before: func(t *testing.T, home string) {
				write(other, "linked")(t, home)
				pointed(t, home, other(home))
			},
			steps: []step{{func(t *testing.T, home string) {
				remove(".kube", "config")(t, home)
				write(config, "after")(t, home)
			}, []string{"after"}}, edited},
		},
		// On Linux a folder has one watch, under one of the names that lead to it. Looks that took the other name for unwatched would
		// follow each other faster than a list is made.
		"two paths of the setting reach one folder": {
			before: func(t *testing.T, home string) {
				write(real, "one")(t, home)
				link("real")(t, home)
			},
			paths: []func(string) string{config, real},
			steps: []step{edited},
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
			aws := os.DevNull
			if tc.aws != "" {
				aws = filepath.Join(home, tc.aws)
			}
			t.Setenv("AWS_CONFIG_FILE", aws)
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
