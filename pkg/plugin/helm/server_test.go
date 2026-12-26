package helm

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
	"k8s.io/client-go/rest"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
)

func TestReleasesOfAServerWithoutASchemeAreRead(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/namespaces/ns/secrets" {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write([]byte(`{"kind":"PartialObjectMetadataList","apiVersion":"meta.k8s.io/v1","metadata":{},"items":[{"metadata":{"name":"sh.helm.release.v1.web.v1"}}]}`))
	}))
	t.Cleanup(server.Close)
	client := &clients.ClientSet{RESTConfig: &rest.Config{Host: strings.TrimPrefix(server.URL, "http://")}, HTTPClient: server.Client()}
	page, err := namedReleaseMetadata(t.Context(), client, storedInSecrets, "ns", 5, nil, "")
	require.NoError(t, err)
	require.Len(t, page.Items, 1)
}
