package main

import (
	"testing"

	"github.com/omniviewdev/plugin-sdk/settings"
	"github.com/stretchr/testify/require"
)

func TestSettingsPagesLayout(t *testing.T) {
	pages := settingsPages()
	require.Len(t, pages, 1)
	require.NoError(t, settings.ValidateCategories(pages))

	// Stored values are keyed by id: none may be renamed or dropped.
	for _, id := range []string{
		"kubeconfigs", "connection_acquisition_timeout_seconds", "client_log_level",
		"prometheus_service_name", "prometheus_service_namespace", "prometheus_service_port",
		"node_shell_image", "node_shell_namespace",
	} {
		s, ok := pages[0].Settings[id]
		require.True(t, ok, id)
		require.NotEmpty(t, s.Group, "%s must sit in a group", id)
	}

	groups := map[string]settings.Group{}
	for _, g := range pages[0].Groups {
		groups[g.ID] = g
	}
	require.Equal(t, "metrics", groups["prometheus"].Parent)
	require.True(t, groups["diagnostics"].Collapsed)
	require.Equal(t, settings.DisplayList, pages[0].Settings["kubeconfigs"].Display)
	// Nothing read "layout": a stored value of it is ignored, for the host pushes a plugin the settings it declares alone.
	require.NotContains(t, pages[0].Settings, "layout")
	require.NotContains(t, groups, "views")
	require.Equal(t, "s", pages[0].Settings["connection_acquisition_timeout_seconds"].Unit)
	for _, s := range pages[0].Settings {
		require.NotContains(t, s.Label, "(")
	}
}
