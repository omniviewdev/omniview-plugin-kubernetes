package credentials

import (
	"net/http"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/streaming/pkg/httpstream"
	"k8s.io/streaming/pkg/httpstream/wsstream"

	"github.com/omniview/kubernetes/pkg/utils/tie"
)

// An upgraded stream (exec, attach, port-forward) belongs to its executor and ends only with the context it was given, so one that is not given
// the scope of the credential (Generation.Scope) would go on after the credential is dropped. It is refused, and nothing is sent, however
// client-go announces it: SPDY puts its Upgrade header below the wrappers of a configuration, and what a wrapper sees is the header that names
// the protocols.
func TestAnUpgradeThatIsNotInTheScopeOfTheCredentialIsRefusedAndNothingIsSent(t *testing.T) {
	headers := map[string]http.Header{
		"SPDY Upgrade header":  {"Connection": {"Upgrade"}, "Upgrade": {"SPDY/3.1"}},
		"SPDY protocol header": {httpstream.HeaderProtocolVersion: {"v4.channel.k8s.io"}},
		"WebSocket protocols":  {wsstream.WebSocketProtocolHeader: {"v5.channel.k8s.io"}},
	}
	for name, header := range headers {
		t.Run(name, func(t *testing.T) {
			source := serving("token-one")
			b, _ := begin(t, source, active(1))
			sent := 0
			base := roundTripperFunc(func(*http.Request) (*http.Response, error) {
				sent++
				return &http.Response{StatusCode: http.StatusSwitchingProtocols, Header: http.Header{}, Body: &duplexBody{}}, nil
			})
			request, err := http.NewRequestWithContext(t.Context(), http.MethodPost, "https://cluster.invalid/api/v1/namespaces/default/pods/p/exec", nil)
			require.NoError(t, err)
			request.Header = header.Clone()

			_, err = b.Wrap(base).RoundTrip(request)

			require.ErrorIs(t, err, errUntied)
			assert.Zero(t, sent, "nothing was sent")

			other, _ := begin(t, serving("token-two"), active(1))
			for what, session := range map[string]tie.Session{
				"another connection's mark, of no holder": {Connection: "some-other-connection"},
				"this connection's mark of the file":      {Connection: "connection"},
				"the scope of another credential":         {Connection: "connection", Holder: other},
			} {
				_, err = b.Wrap(base).RoundTrip(request.WithContext(tie.Mark(t.Context(), session)))
				require.ErrorIs(t, err, errUntied, what)
			}
			assert.Zero(t, sent, "nothing was sent")

			_, err = b.Wrap(base).RoundTrip(request.WithContext(tie.Mark(t.Context(), tie.Session{Connection: "connection", Holder: b})))
			require.NoError(t, err, "in the scope of its own credential it is as before")
			assert.Equal(t, 1, sent)
		})
	}
}
