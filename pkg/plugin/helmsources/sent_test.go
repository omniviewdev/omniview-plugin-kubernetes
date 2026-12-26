package helmsources

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/writeoutcome"
)

// No request stands for what is written on this machine, so each of those writes says itself that it was made.
func TestAWriteOnThisMachineTakesTheProof(t *testing.T) {
	w := newWorld(t)
	w.helperProgram("fake")
	server := repository(t, false)
	w.repositories("repositories:\n- {name: a, url: '" + server.URL + "/'}\n")
	file, same := filepath.Join(w.home, "config", "one.yaml"), filepath.Join(w.home, "config", "same.yaml")
	require.NoError(t, os.WriteFile(same, []byte("a"), 0o600))
	for name, c := range map[string]struct {
		do     func(context.Context) error
		proven bool
	}{
		"nothing": {func(context.Context) error { return nil }, true},
		"Helm's file": {func(ctx context.Context) error {
			return rewrite(ctx, file, "", func([]byte) ([]byte, error) { return []byte("a"), nil })
		}, false},
		"a file that is as it was": {func(ctx context.Context) error {
			return rewrite(ctx, same, "", func(held []byte) ([]byte, error) { return held, nil })
		}, true},
		"Omniview's own list": {func(context.Context) error { return w.m.store.change(func(*stored) error { return nil }) }, false},
		"a change that it refuses": {func(context.Context) error {
			_ = w.m.store.change(func(*stored) error { return errors.New("no") })
			return nil
		}, true},
		"the index of a source": {func(ctx context.Context) error {
			came, err := w.m.refreshAll(ctx, []string{"repo:a"})
			require.Equal(t, map[string]string{"repo:a": "ok"}, came)
			return err
		}, false},
		"what a look found": {func(context.Context) error { w.m.store.remember("a", check{}); return nil }, true},
		"a login":           {func(ctx context.Context) error { return storeLogin(ctx, "a.example", "u", "p", "fake") }, false},
		"a login that the helper refuses": {func(ctx context.Context) error {
			_ = storeLogin(ctx, "a.example", "u", "p", "missing")
			return nil
		}, false},
	} {
		t.Run(name, func(t *testing.T) {
			ctx, sent := writeoutcome.Watch(t.Context())
			require.NoError(t, c.do(ctx))
			require.Equal(t, c.proven, resource.IsWriteRefused(sent.Prove(errors.New("away"), false)))
		})
	}
}
