package logs

import (
	"context"
	"net/http"
	"testing"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	logging "github.com/omniviewdev/plugin-sdk/log"
)

// What the cluster said of a log it could not give is told as one of a closed set of codes, and never in its own words.
func TestALogThatCannotBeReadSaysWhichOfAClosedSetOfReasonsItIs(t *testing.T) {
	said := func(code int32, message string) error {
		return &apierrors.StatusError{ErrStatus: metav1.Status{Status: metav1.StatusFailure, Code: code, Message: message}}
	}
	for name, test := range map[string]struct {
		err  error
		want string
	}{
		"the node does not answer":           {said(http.StatusInternalServerError, `Get "https://node-a:10250/containerLogs/ns/web-1/app": dial tcp 10.0.0.7:10250: connect: connection refused`), "CONNECTION_ERROR"},
		"the node's name does not resolve":   {said(http.StatusInternalServerError, `Get "https://node-a:10250/containerLogs/ns/web-1/app": dial tcp: lookup node-a: no such host`), "CONNECTION_ERROR"},
		"a frozen node":                      {said(http.StatusInternalServerError, `Get "https://node-a:10250/containerLogs/ns/web-1/app": http2: client connection lost`), "CONNECTION_ERROR"},
		"the tunnel to the node is down":     {said(http.StatusInternalServerError, `error dialing backend: EOF`), "CONNECTION_ERROR"},
		"the node's certificate is refused":  {said(http.StatusInternalServerError, `Get "https://node-a:10250/containerLogs/ns/web-1/app": tls: failed to verify certificate: x509: certificate signed by unknown authority`), "CERTIFICATE_ERROR"},
		"there is no such node":              {said(http.StatusNotFound, `nodes "node-a" not found`), "NOT_FOUND"},
		"a failure that names none of these": {said(http.StatusInternalServerError, `something of the server's own`), "PROVIDER_ERROR"},
	} {
		t.Run(name, func(t *testing.T) {
			failure, _ := (&logKind{}).failure(context.Background(), logging.Default(), "open", false, test.err)

			assert.Equal(t, test.want, resourcev2.ErrorCode(failure))
			assert.NotContains(t, failure.Error(), "node-a", "nothing of what the cluster said")
		})
	}
}
