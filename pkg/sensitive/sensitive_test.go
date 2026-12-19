package sensitive

import (
	"testing"

	"github.com/stretchr/testify/assert"

	"github.com/omniviewdev/plugin-sdk/pkg/telemetry"
)

func TestServerRegistersHostWithAndWithoutPort(t *testing.T) {
	Server("https://api.sensitive-one.example:6443/path")
	Server("sensitive-two.example:8443")
	Server("[::1]:6443")
	Server("")

	got, _ := telemetry.SensitiveLiterals()
	for _, host := range []string{
		"api.sensitive-one.example", "api.sensitive-one.example:6443",
		"sensitive-two.example", "sensitive-two.example:8443",
		"::1", "[::1]:6443",
	} {
		assert.Contains(t, got, telemetry.SensitiveLiteral{Kind: telemetry.LiteralServer, Value: host})
	}
	assert.NotContains(t, got, telemetry.SensitiveLiteral{Kind: telemetry.LiteralServer, Value: "https://api.sensitive-one.example:6443/path"})
}

func TestContextAndNamespaceKinds(t *testing.T) {
	Context("ctx-sensitive")
	Namespace("ns-sensitive")
	got, _ := telemetry.SensitiveLiterals()
	assert.Contains(t, got, telemetry.SensitiveLiteral{Kind: telemetry.LiteralContext, Value: "ctx-sensitive"})
	assert.Contains(t, got, telemetry.SensitiveLiteral{Kind: telemetry.LiteralNamespace, Value: "ns-sensitive"})
}
