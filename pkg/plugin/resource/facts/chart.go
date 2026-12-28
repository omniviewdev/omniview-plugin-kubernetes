package facts

import (
	"net/url"
	"slices"
	"strings"
	"unicode"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// What a chart says of itself that is told on: the same for a release, for a chart in a catalog and for one that is being
// chosen, so that all of them look alike.

const (
	// maxIconQuery bounds the query of an icon.
	maxIconQuery = 32
	// maxChartSources bounds the source locations that are told of one chart.
	maxChartSources = 8
)

// iconQueries are the queries that public pictures carry: which form, size or version of the file. Any other can be a
// login, which must not be told on.
var iconQueries = []string{"format", "h", "height", "inline", "raw", "ref_type", "s", "sanitize", "size", "v", "version", "w", "width"}

// ChartLocation keeps public-shaped chart coordinates without authentication or query data.
func ChartLocation(raw string) bool {
	if len(raw) > resource.MaxFactTextBytes || strings.ContainsAny(raw, "?#%\\") {
		return false
	}
	location, err := url.Parse(raw)
	return err == nil && location.User == nil && location.Host != "" && (location.Scheme == "https" || location.Scheme == "oci")
}

// IconAddress is the address of the icon that a chart declares, when it is a public-shaped one, else nothing. Nothing here
// loads it: the host decides whether and from where it does.
func IconAddress(raw string) string {
	if len(raw) > resource.MaxFactTextBytes || strings.ContainsAny(raw, "#\\") || strings.ContainsFunc(raw, hidden) {
		return ""
	}
	address, err := url.Parse(raw)
	if err != nil || address.Scheme != "https" || address.Host == "" || address.User != nil || len(address.RawQuery) > maxIconQuery {
		return ""
	}
	queries, err := url.ParseQuery(address.RawQuery)
	if err != nil {
		return ""
	}
	for name := range queries {
		if !slices.Contains(iconQueries, name) {
			return ""
		}
	}
	return raw
}

// hidden is a character that is not seen, or that turns the text around it.
func hidden(r rune) bool { return unicode.In(r, unicode.Cc, unicode.Cf) }

// SourceLocations keeps the public source locations that a chart declares, at most eight.
func SourceLocations(declared []string) []string {
	var kept []string
	for _, source := range declared {
		if len(kept) == maxChartSources {
			break
		}
		if ChartLocation(source) {
			kept = append(kept, source)
		}
	}
	return kept
}
