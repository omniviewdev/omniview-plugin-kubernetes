package kubeauth

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
)

func TestResourceWriteAttemptDistinguishesPreSendAndLostReply(t *testing.T) {
	var patches atomic.Int32
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPatch {
			patches.Add(1)
		}
		conn, _, err := w.(http.Hijacker).Hijack()
		if err != nil {
			t.Errorf("drop reply: %v", err)
			return
		}
		if err := conn.Close(); err != nil {
			t.Errorf("close connection: %v", err)
		}
	}))
	defer server.Close()

	failedDNS := &net.Dialer{Resolver: &net.Resolver{
		PreferGo: true,
		Dial: func(context.Context, string, string) (net.Conn, error) {
			return nil, errors.New("fixture resolver unavailable")
		},
	}}
	failedDial := &net.Dialer{Control: func(string, string, syscall.RawConn) error {
		return syscall.ECONNREFUSED
	}}
	untraced := roundTripFunc(func(req *http.Request) (*http.Response, error) {
		// A custom transport can hide all tracing, and report a connection-shaped
		// error instead of the lost reply to a PATCH that went on the wire.
		response, err := server.Client().Transport.RoundTrip(req.WithContext(t.Context()))
		if err == nil {
			return response, err
		}
		return nil, &net.DNSError{Err: "fixture DNS error", Name: "fixture.invalid"}
	})
	for _, tc := range []struct {
		name, host string
		base       http.RoundTripper
		notSent    bool
		patches    int32
	}{
		{"DNS failure", "http://fixture.invalid", &http.Transport{DialContext: failedDNS.DialContext}, true, 0},
		{"dial failure", server.URL, &http.Transport{DialContext: failedDial.DialContext}, true, 0},
		{"TLS verification failure", server.URL, &http.Transport{TLSClientConfig: &tls.Config{
			MinVersion: tls.VersionTLS12, RootCAs: x509.NewCertPool(),
		}}, true, 0},
		{"lost reply", server.URL, server.Client().Transport, false, 1},
		{"untraced lost reply", server.URL, untraced, false, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			httpClient := &http.Client{Transport: &resourceResponseTransport{base: tc.base}}
			t.Cleanup(httpClient.CloseIdleConnections)
			client, err := kubernetes.NewForConfigAndClient(&rest.Config{Host: tc.host, QPS: -1}, httpClient)
			require.NoError(t, err)
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			ctx, attempt := TrackResourceWrite(ctx, httpClient)
			before := patches.Load()
			_, err = client.AppsV1().Deployments("ns").Patch(ctx, "one", types.StrategicMergePatchType, []byte(`{"spec":{"replicas":0}}`), metav1.PatchOptions{})
			require.Error(t, err)
			require.Equal(t, tc.patches, patches.Load()-before)
			require.Equal(t, tc.notSent, attempt.NotSent())
		})
	}
}
