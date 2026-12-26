package facts

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestIconAddress(t *testing.T) {
	for _, address := range []string{
		"https://icons.dev/a.svg", "https://github.com/a/b/blob/main/logo.png?raw=true", "https://avatars.githubusercontent.com/u/1?s=200&v=4", "https://icons.dev/a%20b.svg",
	} {
		require.Equal(t, address, IconAddress(address))
	}
	for _, address := range []string{
		"", "http://icons.dev/a.svg", "https://user:word@icons.dev/a.svg", "https://icons.dev/a.svg#x", "https:///a.svg", "icons/a.svg", "file:///a.svg", "data:image/png;base64,AAAA",
		"https://gitlab.com/a.png?private_token=glpat-aaaaaaaaaaaaaaaaaaaa", "https://icons.dev/" + strings.Repeat("a", 256),
	} {
		require.Empty(t, IconAddress(address), address)
	}
}

func TestSourceLocations(t *testing.T) {
	require.Equal(t, []string{"https://a.dev", "oci://b.dev/c"}, SourceLocations([]string{"https://a.dev", "http://a.dev", "https://u@a.dev", "https://a.dev?x", "oci://b.dev/c", ""}))
	require.Len(t, SourceLocations(slicesOf("https://a.dev", 20)), maxChartSources)
}

func slicesOf(text string, count int) []string {
	return strings.Split(strings.TrimSuffix(strings.Repeat(text+" ", count), " "), " ")
}
