package helmsources

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	"helm.sh/helm/v3/pkg/cli"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/writeoutcome"
)

// macOS asks the person when a program reads a password that another one stored. No change needs the old password.
func TestAChangeOfALoginReadsNoPassword(t *testing.T) {
	w := newWorld(t)
	w.helperProgram("fake")
	require.NoError(t, storeLogin(t.Context(), "a.example", "u", "old", "fake"))
	require.NoError(t, storeLogin(t.Context(), "a.example", "u", "new", "fake"))
	require.NoError(t, dropLogin(t.Context(), "a.example"))
	kept, err := os.ReadDir(w.helper)
	require.NoError(t, err)
	require.Empty(t, kept)
	require.NoError(t, dropLogin(t.Context(), "a.example"), "one that is not there is no fault")
	require.NotContains(t, w.read(filepath.Join(w.home, "asked")), "get")
}

// No request stands for what is written on this machine, so each of those writes says itself that it was made.
func TestAWriteOnThisMachineTakesTheProof(t *testing.T) {
	w := newWorld(t)
	w.helperProgram("fake")
	for name, script := range map[string]string{"mute": "exit 1", "locked": "echo 'The user name or passphrase you entered is not correct.'; exit 1", "reads": `[ "$1" = list ] && echo "{}" && exit 0; exit 1`, "loses": `[ "$1" = list ] && [ -f ` + w.home + `/lost ] && echo "{}" && exit 0; [ "$1" = list ] && echo "{\"https://a.example\":\"u\"}" && exit 0; : > ` + w.home + `/lost; echo "no"; exit 1`} {
		require.NoError(t, os.WriteFile(filepath.Join(w.home, "bin", "docker-credential-"+name), []byte("#!/bin/sh\n"+script+"\n"), 0o700)) //nolint:gosec // A program of the test.
	}
	var failed error
	refusedBy := func(ctx context.Context, helper string) error {
		failed = storeLogin(ctx, "a.example", "u", "p", helper)
		require.ErrorContains(t, failed, "credential helper")
		return nil
	}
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
		"what a look found":                      {func(context.Context) error { w.m.store.remember("a", check{}); return nil }, true},
		"a login":                                {func(ctx context.Context) error { return storeLogin(ctx, "a.example", "u", "p", "fake") }, false},
		"a login that a locked keychain refuses": {func(ctx context.Context) error { return refusedBy(ctx, "locked") }, true},
		"a log out that a locked keychain refuses": {func(ctx context.Context) error {
			w.write(cli.New().RegistryConfig, `{"credsStore":"locked"}`)
			failed = dropLogin(ctx, "a.example")
			w.write(cli.New().RegistryConfig, "{}")
			require.ErrorContains(t, failed, "credential helper")
			return nil
		}, true},
		"a login whose helper is not there":        {func(ctx context.Context) error { return refusedBy(ctx, "missing") }, true},
		"a login whose helper says nothing at all": {func(ctx context.Context) error { return refusedBy(ctx, "mute") }, false},
		"a login that a helper refuses to write":   {func(ctx context.Context) error { return refusedBy(ctx, "reads") }, true},
		// That of macOS deletes the login that was there before it writes the new one.
		"a login whose helper lost the one before": {func(ctx context.Context) error { return refusedBy(ctx, "loses") }, false},
	} {
		t.Run(name, func(t *testing.T) {
			ctx, sent := writeoutcome.Watch(t.Context())
			failed = errors.New("away")
			require.NoError(t, c.do(ctx))
			require.Equal(t, c.proven, resource.IsWriteRefused(sent.Prove(failed, false)))
		})
	}
}
