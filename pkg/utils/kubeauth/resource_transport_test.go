package kubeauth

import (
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/diag"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	authorizationv1 "k8s.io/api/authorization/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	utilnet "k8s.io/apimachinery/pkg/util/net"
)

func TestResourceConstructorPreservesAuth(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer boundary-secret" {
			http.Error(w, "missing authentication", 401)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Query().Get("watch") == "true" {
			if _, err := io.WriteString(w, `{"type":"ADDED","object":{"apiVersion":"meta.k8s.io/v1","kind":"PartialObjectMetadata","metadata":{"name":"widgets.example.io","resourceVersion":"1"}}}`); err != nil {
				t.Errorf("write metadata watch event: %v", err)
			}
			return
		}
		io.WriteString(w, `{"apiVersion":"v1","kind":"Pod","metadata":{"name":"one","namespace":"ns"}}`)
	}))
	defer server.Close()
	clients := loadBoundaryClients(t, server.URL)
	pod, err := clients.Dynamic.Resource(schema.GroupVersionResource{Version: "v1", Resource: "pods"}).Namespace("ns").Get(context.Background(), "one", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if pod.GetName() != "one" {
		t.Fatal("unexpected pod")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	stream, err := clients.Metadata.Resource(schema.GroupVersionResource{
		Group: "apiextensions.k8s.io", Version: "v1", Resource: "customresourcedefinitions",
	}).Watch(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Stop()
	event := <-stream.ResultChan()
	object, ok := event.Object.(*metav1.PartialObjectMetadata)
	if !ok || object.Name != "widgets.example.io" || object.ResourceVersion != "1" {
		t.Fatalf("unexpected registration metadata: %v", event)
	}
}

func loadBoundaryClients(t *testing.T, serverURL string) *KubeClientBundle {
	t.Helper()
	path := filepath.Join(t.TempDir(), "config")
	config := fmt.Sprintf("apiVersion: v1\nkind: Config\nclusters:\n- name: test\n  cluster:\n    server: %s\n    insecure-skip-tls-verify: true\nusers:\n- name: test\n  user:\n    token: boundary-secret\ncontexts:\n- name: test\n  context:\n    cluster: test\n    user: test\ncurrent-context: test\n", serverURL)
	if err := os.WriteFile(path, []byte(config), 0600); err != nil {
		t.Fatal(err)
	}
	clients, err := LoadResourceKubeClients(t.Context(), path, "test")
	if err != nil {
		t.Fatal(err)
	}
	return clients
}

func TestResourceClientsDoNotReplayWrites(t *testing.T) {
	const deploymentsPath = "/apis/apps/v1/namespaces/ns/deployments"
	const deploymentJSON = `{"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"one","namespace":"ns"}}`
	for _, tc := range []struct {
		name       string
		method     string
		code       int
		retryAfter string
		wantReason metav1.StatusReason
		wantDelay  int
	}{
		{"patch throttled", http.MethodPatch, http.StatusTooManyRequests, "1", metav1.StatusReasonTooManyRequests, 1},
		{"patch unavailable with retry", http.MethodPatch, http.StatusServiceUnavailable, "1", metav1.StatusReasonServiceUnavailable, 1},
		{"patch unavailable without retry", http.MethodPatch, http.StatusServiceUnavailable, "", metav1.StatusReasonServiceUnavailable, 0},
		{"patch found", http.MethodPatch, http.StatusFound, "", metav1.StatusReasonUnknown, 0},
		{"patch temporary redirect", http.MethodPatch, http.StatusTemporaryRedirect, "", metav1.StatusReasonUnknown, 0},
		{"patch permanent redirect", http.MethodPatch, http.StatusPermanentRedirect, "", metav1.StatusReasonUnknown, 0},
		{"patch unauthorized", http.MethodPatch, http.StatusUnauthorized, "", metav1.StatusReasonUnauthorized, 0},
		{"patch forbidden", http.MethodPatch, http.StatusForbidden, "", metav1.StatusReasonForbidden, 0},
		{"create zero retry delay", http.MethodPost, http.StatusTooManyRequests, "0", metav1.StatusReasonTooManyRequests, 0},
		{"update unavailable", http.MethodPut, http.StatusServiceUnavailable, "1", metav1.StatusReasonServiceUnavailable, 1},
		{"delete unavailable", http.MethodDelete, http.StatusServiceUnavailable, "1", metav1.StatusReasonServiceUnavailable, 1},
		{"delete zero retry delay", http.MethodDelete, http.StatusTooManyRequests, "0", metav1.StatusReasonTooManyRequests, 1},
		{"delete throttled without a delay", http.MethodDelete, http.StatusTooManyRequests, "", metav1.StatusReasonTooManyRequests, 0},
		{"get throttled", http.MethodGet, http.StatusTooManyRequests, "0", "", 0},
		{"get unavailable", http.MethodGet, http.StatusServiceUnavailable, "0", "", 0},
		{"get redirected", http.MethodGet, http.StatusTemporaryRedirect, "", "", 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls atomic.Int64
			server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if strings.HasSuffix(r.URL.Path, "/selfsubjectreviews") {
					return // The question whether the login is taken, after a refusal.
				}
				first := calls.Add(1) == 1
				if r.Header.Get("Authorization") != "Bearer boundary-secret" {
					t.Error("resource request did not send authentication")
					http.Error(w, "authentication required", http.StatusUnauthorized)
					return
				}
				if !first {
					if tc.method == http.MethodGet {
						wantPath := deploymentsPath + "/one"
						if tc.code == http.StatusTemporaryRedirect {
							wantPath = deploymentsPath + "/redirected"
						}
						if r.Method != http.MethodGet || r.URL.Path != wantPath {
							t.Errorf("second read: got %s %s; want GET %s", r.Method, r.URL.Path, wantPath)
						}
					}
					// A write replay would look successful, hiding the first answer from the caller.
					w.Header().Set("Content-Type", "application/json")
					if _, err := io.WriteString(w, deploymentJSON); err != nil {
						t.Errorf("write deployment response: %v", err)
					}
					return
				}
				wantPath := deploymentsPath + "/one"
				if tc.method == http.MethodPost {
					wantPath = deploymentsPath
				}
				if r.Method != tc.method || r.URL.Path != wantPath {
					t.Errorf("first request: got %s %s; want %s %s", r.Method, r.URL.Path, tc.method, wantPath)
				}
				if tc.retryAfter != "" {
					w.Header().Set("Retry-After", tc.retryAfter)
				}
				switch tc.code {
				case http.StatusFound, http.StatusTemporaryRedirect, http.StatusPermanentRedirect:
					w.Header().Set("Location", deploymentsPath+"/redirected")
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(tc.code)
					if _, err := io.WriteString(w, deploymentJSON); err != nil {
						t.Errorf("write redirect response: %v", err)
					}
				case http.StatusTooManyRequests:
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(tc.code)
					if _, err := io.WriteString(w, `{"apiVersion":"v1","kind":"Status","status":"Failure","reason":"TooManyRequests","message":"server throttled the request","code":429}`); err != nil {
						t.Errorf("write throttling response: %v", err)
					}
				default:
					http.Error(w, http.StatusText(tc.code), tc.code)
				}
			}))
			defer server.Close()
			clients := loadBoundaryClients(t, server.URL)
			ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
			defer cancel()
			typed := clients.Clientset.AppsV1().Deployments("ns")
			if tc.method == http.MethodGet {
				deployment, err := typed.Get(ctx, "one", metav1.GetOptions{})
				if err != nil || deployment.Name != "one" || calls.Load() != 2 {
					t.Fatalf("expected successful read after two requests: deployment=%v requests=%d error=%v", deployment, calls.Load(), err)
				}
				return
			}

			var err error
			if tc.method == http.MethodPatch {
				_, err = typed.Patch(ctx, "one", types.MergePatchType, []byte(`{"spec":{"replicas":2}}`), metav1.PatchOptions{})
			} else {
				deployments := clients.Dynamic.Resource(schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"}).Namespace("ns")
				object := &unstructured.Unstructured{}
				object.SetAPIVersion("apps/v1")
				object.SetKind("Deployment")
				object.SetName("one")
				object.SetNamespace("ns")
				switch tc.method {
				case http.MethodPost:
					_, err = deployments.Create(ctx, object, metav1.CreateOptions{})
				case http.MethodPut:
					_, err = deployments.Update(ctx, object, metav1.UpdateOptions{})
				case http.MethodDelete:
					err = deployments.Delete(ctx, "one", metav1.DeleteOptions{})
				}
			}
			if got := calls.Load(); got != 1 {
				t.Fatalf("write reached the server %d times, want 1 (error: %v)", got, err)
			}
			var status apierrors.APIStatus
			if !errors.As(err, &status) || status.Status().Code != int32(tc.code) || status.Status().Reason != tc.wantReason {
				t.Fatalf("expected Kubernetes status %d %s, got %v", tc.code, tc.wantReason, err)
			}
			if delay, _ := apierrors.SuggestsClientDelay(err); delay != tc.wantDelay {
				t.Fatalf("retry advice = %d, want %d", delay, tc.wantDelay)
			}
			if tc.code == http.StatusTooManyRequests && status.Status().Message != "server throttled the request" {
				t.Fatalf("lost server status message: %v", err)
			}
		})
	}
}

func TestResourceReviewCreateRetryBoundary(t *testing.T) {
	const (
		basePath   = "/cluster"
		reviewPath = "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews"
		localPath  = "/apis/authorization.k8s.io/v1/namespaces/ns/localsubjectaccessreviews"
		customPath = "/apis/custom.example/v1/selfsubjectaccessreviews"
	)
	for _, tc := range []struct {
		name, path   string
		code         int
		wantRequests int64
	}{
		{"access review throttled", reviewPath, http.StatusTooManyRequests, 2},
		{"access review unavailable", reviewPath, http.StatusServiceUnavailable, 2},
		{"local access review throttled", localPath, http.StatusTooManyRequests, 2},
		{"access review redirected", reviewPath, http.StatusTemporaryRedirect, 1},
		{"custom resource with review name", customPath, http.StatusTooManyRequests, 1},
		{"other endpoint with review suffix", "/other" + reviewPath, http.StatusServiceUnavailable, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var requests atomic.Int64
			server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				first := requests.Add(1) == 1
				if r.Method != http.MethodPost || r.URL.Path != basePath+tc.path {
					t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
				}
				if first {
					w.Header().Set("Retry-After", "0")
					if tc.code == http.StatusTemporaryRedirect {
						w.Header().Set("Location", basePath+"/redirected")
					}
					http.Error(w, http.StatusText(tc.code), tc.code)
					return
				}
				kind := "SelfSubjectAccessReview"
				if tc.path == localPath {
					kind = "LocalSubjectAccessReview"
				}
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusCreated)
				if _, err := fmt.Fprintf(w, `{"apiVersion":"authorization.k8s.io/v1","kind":%q,"status":{"allowed":true}}`, kind); err != nil {
					t.Errorf("write review response: %v", err)
				}
			}))
			defer server.Close()
			clients := loadBoundaryClients(t, server.URL+basePath)
			ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
			defer cancel()
			authorization := clients.Clientset.AuthorizationV1()
			var err error
			switch tc.path {
			case reviewPath:
				review, reviewErr := authorization.SelfSubjectAccessReviews().Create(ctx, &authorizationv1.SelfSubjectAccessReview{}, metav1.CreateOptions{})
				err = reviewErr
				if err == nil && !review.Status.Allowed {
					t.Fatal("did not return the successful access review")
				}
			case localPath:
				review, reviewErr := authorization.LocalSubjectAccessReviews("ns").Create(ctx, &authorizationv1.LocalSubjectAccessReview{}, metav1.CreateOptions{})
				err = reviewErr
				if err == nil && !review.Status.Allowed {
					t.Fatal("did not return the successful local access review")
				}
			case customPath:
				resource := clients.Dynamic.Resource(schema.GroupVersionResource{Group: "custom.example", Version: "v1", Resource: "selfsubjectaccessreviews"})
				_, err = resource.Create(ctx, &unstructured.Unstructured{Object: map[string]any{
					"apiVersion": "custom.example/v1",
					"kind":       "CustomReview",
					"metadata":   map[string]any{"name": "one"},
				}}, metav1.CreateOptions{})
			default:
				err = authorization.RESTClient().Post().AbsPath(tc.path).
					Body(&authorizationv1.SelfSubjectAccessReview{}).Do(ctx).Error()
			}
			if got := requests.Load(); got != tc.wantRequests {
				t.Fatalf("server received %d requests, want %d (error: %v)", got, tc.wantRequests, err)
			}
			if tc.wantRequests == 2 {
				if err != nil {
					t.Fatalf("review did not succeed after retry: %v", err)
				}
			} else {
				var status apierrors.APIStatus
				if !errors.As(err, &status) || status.Status().Code != int32(tc.code) {
					t.Fatalf("expected first Kubernetes status %d, got %v", tc.code, err)
				}
			}
		})
	}
}

func TestResourceFiniteHTTPBoundary(t *testing.T) {
	for _, mode := range []string{"plain", "gzip", "oversize", "gzip-oversize", "truncated"} {
		t.Run(mode, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if mode == "truncated" {
					w.Header().Set("Content-Length", "100")
					io.WriteString(w, "short")
					return
				}
				if mode == "gzip-oversize" {
					if err := writeOversizeGzip(w, "", ""); err != nil {
						t.Errorf("serve compressed response: %v", err)
					}
					return
				}
				if mode == "oversize" {
					if _, err := io.CopyN(w, endlessResourceBytes{}, ResourceResponseLimit+1); err != nil {
						t.Errorf("serve oversized response: %v", err)
					}
					return
				}
				if mode == "gzip" {
					w.Header().Set("Content-Encoding", "gzip")
					gz := gzip.NewWriter(w)
					if _, err := io.WriteString(gz, "finite"); err != nil {
						t.Errorf("write gzip response: %v", err)
					}
					if err := gz.Close(); err != nil {
						t.Errorf("finish gzip response: %v", err)
					}
					return
				}
				if _, err := io.WriteString(w, "finite"); err != nil {
					t.Errorf("write response: %v", err)
				}
			}))
			defer server.Close()
			req, err := http.NewRequestWithContext(context.Background(), "GET", server.URL, nil)
			if err != nil {
				t.Fatal(err)
			}
			// Explicit encoding exercises our decoder, not net/http's decoder.
			req.Header.Set("Accept-Encoding", "gzip")
			response, err := (&resourceResponseTransport{base: http.DefaultTransport}).RoundTrip(req)
			if strings.Contains(mode, "oversize") {
				if resourcev2.ErrorCode(err) != "RESOURCE_LIMIT" {
					t.Fatalf("expected resource limit, got %v", err)
				}
				return
			}
			if mode == "truncated" {
				if !errors.Is(err, io.ErrUnexpectedEOF) {
					t.Fatalf("expected unexpected EOF, got %v", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			defer response.Body.Close()
			body, err := io.ReadAll(response.Body)
			if err != nil || string(body) != "finite" {
				t.Fatalf("body %q, error %v", body, err)
			}
		})
	}
}

// Repeat a gzip member instead of compressing 32 MiB of identical data for
// each request. The decoded payload still exceeds the real limit by one byte.
func writeOversizeGzip(w http.ResponseWriter, prefix, suffix string) error {
	w.Header().Set("Content-Encoding", "gzip")
	const chunk = 256 << 10
	var member bytes.Buffer
	gz := gzip.NewWriter(&member)
	if _, err := io.CopyN(gz, endlessResourceBytes{}, chunk); err != nil {
		return err
	}
	if err := gz.Close(); err != nil {
		return err
	}
	if prefix != "" {
		gz.Reset(w)
		if _, err := io.WriteString(gz, prefix); err != nil {
			return err
		}
		if err := gz.Close(); err != nil {
			return err
		}
	}
	for range ResourceResponseLimit / chunk {
		if _, err := w.Write(member.Bytes()); err != nil {
			return err
		}
	}
	gz.Reset(w)
	if _, err := io.CopyN(gz, endlessResourceBytes{}, ResourceResponseLimit%chunk+1); err != nil {
		return err
	}
	if _, err := io.WriteString(gz, suffix); err != nil {
		return err
	}
	return gz.Close()
}

type endlessResourceBytes struct{}

func (endlessResourceBytes) Read(p []byte) (int, error) {
	for i := range p {
		p[i] = 'x'
	}
	return len(p), nil
}

func TestResourceHTTPContextCancellation(t *testing.T) {
	started := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(200)
		w.(http.Flusher).Flush()
		close(started)
		<-r.Context().Done()
	}))
	defer server.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "GET", server.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	go func() { <-started; cancel() }()
	_, err = (&resourceResponseTransport{base: http.DefaultTransport}).RoundTrip(req)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("expected cancellation, got %v", err)
	}
}

func TestResourceWatchFrameBoundary(t *testing.T) {
	for _, mode := range []string{"many", "oversize", "gzip-oversize", "truncated", "unsupported"} {
		t.Run(mode, func(t *testing.T) {
			frame := `{"type":"ADDED","object":{"quoted":"brace } and quote \" and slash \\","data":"` + strings.Repeat("x", 65536) + `"}}` + "\n"
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				if mode == "unsupported" {
					w.Header().Set("Content-Type", "application/vnd.kubernetes.protobuf")
					return
				}
				const prefix = `{"type":"ADDED","object":{"data":"`
				if mode == "gzip-oversize" {
					// The client can close as soon as it detects an oversized frame.
					if err := writeOversizeGzip(w, prefix, `"}}`); err != nil && r.Context().Err() == nil {
						t.Errorf("serve compressed watch: %v", err)
					}
					return
				}
				if mode == "many" {
					for range 513 {
						if _, err := io.WriteString(w, frame); err != nil {
							return
						}
					}
					return
				}
				if _, err := io.WriteString(w, prefix); err != nil {
					t.Errorf("write watch prefix: %v", err)
					return
				}
				if mode == "truncated" {
					return
				}
				if _, err := io.CopyN(w, endlessResourceBytes{}, ResourceResponseLimit+1); err != nil {
					if r.Context().Err() == nil {
						t.Errorf("write oversized watch: %v", err)
					}
					return
				}
				if _, err := io.WriteString(w, `"}}`); err != nil && r.Context().Err() == nil {
					t.Errorf("finish oversized watch: %v", err)
				}
			}))
			defer server.Close()
			req, err := http.NewRequest("GET", server.URL+"?watch=true", nil)
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set("Accept-Encoding", "gzip")
			response, err := (&resourceResponseTransport{base: http.DefaultTransport}).RoundTrip(req)
			if mode == "unsupported" {
				if err == nil {
					response.Body.Close()
					t.Fatal("unsupported framing accepted")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			defer response.Body.Close()
			// Odd-sized reads exercise frame and string state across arbitrary chunks.
			n, err := io.CopyBuffer(struct{ io.Writer }{io.Discard}, response.Body, make([]byte, 4093))
			switch mode {
			case "many":
				want := int64(len(frame) * 513)
				if err != nil || n != want || n <= ResourceResponseLimit {
					t.Fatalf("watch bytes %d/%d, error %v", n, want, err)
				}
			case "truncated":
				if !errors.Is(err, io.ErrUnexpectedEOF) {
					t.Fatalf("expected truncated frame, got %v", err)
				}
			default:
				if resourcev2.ErrorCode(err) != "RESOURCE_LIMIT" || n > ResourceResponseLimit {
					t.Fatalf("unbounded frame bytes %d, error %v", n, err)
				}
			}
		})
	}
}

func TestResourceWatchCancellation(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"type":"ADDED","object":`)
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	}))
	defer server.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "GET", server.URL+"?watch=true", nil)
	if err != nil {
		t.Fatal(err)
	}
	response, err := (&resourceResponseTransport{base: http.DefaultTransport}).RoundTrip(req)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	cancel()
	_, err = io.ReadAll(response.Body)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("expected watch cancellation, got %v", err)
	}
}

// Discovery uses context.TODO internally. The slot lifetime passed at actual
// construction must therefore cancel its network request independently of any
// per-operation caller context, and fence later requests on the retired bundle.
func TestResourceClientLifetimeCancelsDiscoveryAndFencesFutureHTTP(t *testing.T) {
	lifetime, cancel := context.WithCancel(context.Background())
	entered := make(chan struct{}, 1)
	serverCanceled := make(chan struct{}, 1)
	var requests atomic.Int64
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.Header.Get("Authorization") != "Bearer lifetime-secret" {
			http.Error(w, "authentication required", http.StatusUnauthorized)
			return
		}
		if r.URL.Path == "/api" || r.URL.Path == "/apis" {
			select {
			case entered <- struct{}{}:
			default:
			}
			<-r.Context().Done()
			select {
			case serverCanceled <- struct{}{}:
			default:
			}
			return
		}
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"apiVersion":"v1","kind":"Pod","metadata":{"name":"one","namespace":"ns"}}`)
	}))
	t.Cleanup(server.Close)
	t.Cleanup(cancel)
	path := filepath.Join(t.TempDir(), "config")
	config := fmt.Sprintf("apiVersion: v1\nkind: Config\nclusters:\n- name: lifetime\n  cluster:\n    server: %s\n    insecure-skip-tls-verify: true\nusers:\n- name: lifetime\n  user:\n    token: lifetime-secret\ncontexts:\n- name: lifetime\n  context:\n    cluster: lifetime\n    user: lifetime\ncurrent-context: lifetime\n", server.URL)
	if err := os.WriteFile(path, []byte(config), 0600); err != nil {
		t.Fatal(err)
	}
	clients, err := LoadResourceKubeClients(lifetime, path, "lifetime")
	if err != nil {
		t.Fatal(err)
	}
	finished := make(chan error, 1)
	go func() { _, err := clients.Discovery.ServerGroups(); finished <- err }()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("authenticated discovery request did not enter owned server")
	}
	cancel()
	select {
	case err := <-finished:
		if err == nil {
			t.Fatal("discovery succeeded after its connection lifetime was canceled")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("connection cancellation did not abort discovery's internal TODO request")
	}
	select {
	case <-serverCanceled:
	case <-time.After(5 * time.Second):
		t.Fatal("owned API server did not observe discovery request cancellation")
	}
	before := requests.Load()
	requestCtx, stop := context.WithTimeout(context.Background(), 5*time.Second)
	defer stop()
	_, err = clients.Dynamic.Resource(schema.GroupVersionResource{Version: "v1", Resource: "pods"}).Namespace("ns").Get(requestCtx, "one", metav1.GetOptions{})
	if err == nil {
		t.Fatal("retired resource bundle accepted a later dynamic request")
	}
	if requestCtx.Err() != nil {
		t.Fatal("later request waited for its own deadline instead of honoring retired lifetime")
	}
	if got := requests.Load(); got != before {
		t.Fatalf("retired bundle issued later HTTP: requests %d -> %d", before, got)
	}
}

type idleCloseRecorder struct {
	http.RoundTripper
	closed int
}

func (c *idleCloseRecorder) CloseIdleConnections() { c.closed++ }

func TestResourceResponseTransportReachableForIdleClose(t *testing.T) {
	base := &idleCloseRecorder{RoundTripper: http.DefaultTransport}
	utilnet.CloseIdleConnectionsFor(&resourceResponseTransport{base: base})
	if base.closed != 1 {
		t.Fatalf("CloseIdleConnections calls = %d, want 1", base.closed)
	}
	stacked := &idleCloseRecorder{RoundTripper: http.DefaultTransport}
	utilnet.CloseIdleConnectionsFor(&resourceResponseTransport{base: diag.Transport(stacked)})
	if stacked.closed != 1 {
		t.Fatalf("stacked CloseIdleConnections calls = %d, want 1", stacked.closed)
	}
}

func TestWhatADeleteIsAnsweredWith(t *testing.T) {
	for body, deleted := range map[string]bool{
		`{"kind":"Status","apiVersion":"v1","status":"Success"}`:             true,
		`{"kind":"Status","apiVersion":"v1","status":"Failure"}`:             false,
		`{"kind":"Status","apiVersion":"example.com/v1","status":"Failure"}`: true, // An object of somebody's kind.
		`{"kind":"Pod","apiVersion":"v1","status":{"phase":"Failed"}}`:       true,
		`{"kind":"Status","apiVersion":"v1"}`:                                false,
		`{"kind":"Pod","metadata":{"name":"one"}}`:                           false,
		`{"apiVersion":"v1"}`:        false,
		`{"error":"login required"}`: false,
		`null`:                       false,
		`{}`:                         false,
		`<html>`:                     false,
		``:                           false,
	} {
		if deletedAnswer([]byte(body)) != deleted {
			t.Errorf("%q: deleted %v, want %v", body, !deleted, deleted)
		}
	}
}
