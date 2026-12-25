package resource

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/rest"
)

// A window that learns of a silent cluster by its own check shows the first words of the answer. They name the cluster, as the host's do; a server that did
// answer, or whose certificate is refused, is not said to be silent.
func TestACheckThatGetsNoAnswerSaysWhichClusterDoesNotAnswer(t *testing.T) {
	refusing := httptest.NewServer(http.NotFoundHandler())
	refusing.Close()
	failing := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { http.Error(w, "broken", http.StatusInternalServerError) }))
	t.Cleanup(failing.Close)
	untrusted := httptest.NewTLSServer(http.NotFoundHandler())
	t.Cleanup(untrusted.Close)

	for name, tc := range map[string]struct{ host, said string }{
		"nothing listens":           {refusing.URL, "dead-east does not answer."},
		"the server answers":        {failing.URL, "Error"},
		"the certificate is unread": {untrusted.URL, "Unknown Authority"},
	} {
		t.Run(name, func(t *testing.T) {
			config := &rest.Config{Host: tc.host}
			client := &clients.ClientSet{DiscoveryClient: discovery.NewDiscoveryClientForConfigOrDie(config), DynamicClient: dynamic.NewForConfigOrDie(config)}

			status, err := (&kubeConnectionProvider{}).CheckConnection(context.Background(), &types.Connection{ID: "id", Name: "dead-east"}, client)

			require.NoError(t, err)
			assert.Equal(t, types.ConnectionStatusError, status.Status)
			assert.Equal(t, tc.said, status.Error)
		})
	}
}
