// Package sensitive registers the names the plugin reads from a user's clusters with the SDK, so
// the host can redact them from crash and issue reports.
package sensitive

import (
	"net/url"

	"github.com/omniviewdev/plugin-sdk/pkg/telemetry"
)

// Context registers a kubeconfig context name.
func Context(name string) { telemetry.AddSensitiveLiteral(telemetry.LiteralContext, name) }

// Namespace registers a namespace name.
func Namespace(name string) { telemetry.AddSensitiveLiteral(telemetry.LiteralNamespace, name) }

// Server registers the host of an API server address: the bare host name, and the host with its
// port when it has one. The address may be a URL or a bare host[:port], as rest.Config.Host allows.
// The scrubber matches literally, so both forms are needed to cover a bare name and a name with a port.
func Server(address string) {
	if address == "" {
		return
	}
	parsed, err := url.Parse(address)
	if err != nil || parsed.Hostname() == "" {
		parsed, err = url.Parse("//" + address)
		if err != nil || parsed.Hostname() == "" {
			return
		}
	}
	telemetry.AddSensitiveLiteral(telemetry.LiteralServer, parsed.Hostname())
	if parsed.Port() != "" {
		telemetry.AddSensitiveLiteral(telemetry.LiteralServer, parsed.Host)
	}
}
