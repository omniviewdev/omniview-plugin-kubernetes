package kubeauth

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"mime"
	"net/http"
	"net/url"
	"path"
	"strconv"
	"strings"
	"time"

	"github.com/omniview/kubernetes/pkg/utils/tie"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/internal/checktrace"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/telemetry"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/util/validation"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/metadata"
	"k8s.io/client-go/rest"
)

const ResourceResponseLimit = 32 * 1024 * 1024

// ResourceRequestTimeout bounds one finite native resource request, from send
// through the last body byte. Watches are exempt: they are long-lived by design.
const ResourceRequestTimeout = 60 * time.Second

// LoadResourceKubeClients opts finite native resource responses into a decoded
// HTTP body budget. It must not be used for logs, exec, or metrics clients.
// Native JSON watch streams instead receive a per-frame decoded byte budget.
// Finite resource writes do not follow redirects or retry a server response.
// Nonpersistent built-in reviews keep client-go's response retries.
// Like LoadKubeClients, each build records a span, a connection.events{client_build} count and a
// duration log line; only the local Debug lines are labelled with the connection
// that WithConnectionID put in ctx, and else with the kube context. kubeContext is the name of a context in
// the kubeconfig at path, never the ID of a connection.
func LoadResourceKubeClients(ctx context.Context, path, kubeContext string) (*KubeClientBundle, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	ctx, span := diag.Tracer().Start(ctx, "kubernetes.client.build")
	connection := connectionLabel(ctx, kubeContext)
	started := time.Now()
	logger := authLogger()
	progress := resourceBuildProgress{operation: "detect", strategy: "unknown", span: span}
	var bundle *KubeClientBundle
	var err error
	telemetry.Phase(ctx, telemetry.PhaseConnect, func(ctx context.Context) {
		bundle, err = buildResourceKubeClients(ctx, path, kubeContext, &progress)
	})
	span.SetAttributes(attribute.String("operation", progress.operation))
	c := diag.EndSpan(span, err, false)
	diag.ClientBuild(c.Outcome)
	fields := append([]any{"operation", progress.operation, "auth_strategy", progress.strategy,
		"duration_ms", time.Since(started).Milliseconds()}, c.LogFields()...)
	if err != nil {
		logger.Debugw(ctx, "kubernetes client build failed", "connection", connection)
		logger.Warnw(ctx, "kubernetes client build failed", fields...)
		return nil, err
	}
	logger.Debugw(ctx, "kubernetes clients built", append(fields, "connection", connection)...)
	return bundle, nil
}

// resourceBuildProgress tracks the build stage so a failure is attributed to
// the step that failed, using the same operation vocabulary as LoadKubeClients.
type resourceBuildProgress struct {
	operation string
	strategy  string
	span      trace.Span
}

func (p *resourceBuildProgress) step(operation string) {
	p.operation = operation
}

func (p *resourceBuildProgress) done(event string) {
	p.span.AddEvent(event)
}

func buildResourceKubeClients(ctx context.Context, kubeconfigPath, kubeContext string, progress *resourceBuildProgress) (*KubeClientBundle, error) {
	strategy, err := detectStrategy(ctx, kubeconfigPath, kubeContext)
	if err != nil {
		return nil, err
	}
	progress.strategy = authStrategyName(strategy)
	progress.span.SetAttributes(attribute.String("auth.strategy", progress.strategy))
	progress.done("strategy_detected")
	progress.step("rest_config")
	config, err := strategy.BuildRestConfig(ctx, kubeconfigPath, kubeContext)
	if err != nil {
		return nil, err
	}
	progress.done("rest_config")
	config = rest.CopyConfig(config)
	config.QPS, config.Burst = ConnectionQPS, ConnectionBurst
	config.RateLimiter = newConnectionRateLimiter()
	config.UserAgent = userAgent()
	config.AcceptContentTypes = "application/json"
	config.ContentType = "application/json"
	var client *http.Client
	var gate func(http.RoundTripper) http.RoundTripper
	if eks, ok := strategy.(*EKSAuthStrategy); ok && !eks.useDefault {
		if gate, err = gated(config, kubeconfigPath, kubeContext, eks.tokens, eks.httpClient.Transport, true); err != nil {
			return nil, err
		}
		// EKS builds its authenticated client before client-go constructors run.
		// Preserve that exact transport, including TLS and token acquisition.
		copy := *eks.httpClient
		client = &copy
		setEKSUserAgent(client)
	} else {
		// A leased login is the host's, which renews it.
		if _, leased := strategy.(*boundAuthStrategy); !leased {
			if gate, err = gated(config, kubeconfigPath, kubeContext, nil, nil, true); err != nil {
				return nil, err
			}
		}
		client, err = rest.HTTPClientFor(config)
		if err != nil {
			return nil, err
		}
		copy := *client
		client = &copy
	}
	client.Transport = sameHost(diag.Transport(client.Transport))
	var again func(context.Context) error
	if gate != nil {
		gated := gate(client.Transport).(*gatedTransport)
		client.Transport, again = gated, startAgain(gated.gate, kubeconfigPath, kubeContext, config)
	}
	// Construct once from the exact configured/authenticated transport, before
	// installing resource-only response budgets.
	progress.step("clientset")
	apiServer, _, err := rest.DefaultServerUrlFor(config)
	if err != nil {
		return nil, err
	}
	apiServer.Path = strings.TrimSuffix(path.Join("/", apiServer.Path), "/")
	streamingHTTP := *client
	streamingHTTP.Transport = &seenTransport{base: client.Transport}
	streamingClientset, err := kubernetes.NewForConfigAndClient(config, &streamingHTTP)
	if err != nil {
		return nil, err
	}
	meta, err := metadata.NewForConfigAndClient(config, &streamingHTTP)
	if err != nil {
		return nil, err
	}
	client.Transport = &resourceResponseTransport{
		base: client.Transport, lifetime: ctx, apiServer: apiServer, finiteTimeout: ResourceRequestTimeout,
	}
	// Share the bucket without instrumenting streaming or dynamic clients.
	checkConfig := *config
	checkConfig.RateLimiter = checktrace.Limiter{RateLimiter: config.RateLimiter}
	clientset, err := kubernetes.NewForConfigAndClient(&checkConfig, client)
	if err != nil {
		return nil, err
	}
	progress.done("clientset")
	progress.step("dynamic")
	dyn, err := dynamic.NewForConfigAndClient(config, client)
	if err != nil {
		return nil, err
	}
	progress.done("dynamic")
	progress.step("discovery")
	disco, err := discovery.NewDiscoveryClientForConfigAndClient(&checkConfig, client)
	if err != nil {
		return nil, err
	}
	progress.done("discovery")
	progress.step("complete")
	return &KubeClientBundle{Clientset: clientset, Dynamic: dyn, Discovery: disco,
		RestConfig: config, HTTPClient: client, StartAgain: again,
		StreamingClientset: streamingClientset, StreamingHTTPClient: &streamingHTTP, Metadata: meta}, nil
}

// GuardWrites has every write of a resource-only bundle ask refuse first, and fail with its answer without being sent. It is called before the clients are used.
// A review, which is a POST that persists nothing, is no write.
func (b *KubeClientBundle) GuardWrites(refuse func() error) {
	b.WriteRefusal = refuse
	if b.HTTPClient == nil {
		return
	}
	if t, ok := b.HTTPClient.Transport.(*resourceResponseTransport); ok {
		t.refuse = refuse
	}
}

type resourceResponseTransport struct {
	base      http.RoundTripper
	lifetime  context.Context
	apiServer *url.URL
	// finiteTimeout, when positive, bounds every non-watch request.
	finiteTimeout time.Duration
	// refuse, when set, is asked before every write (GuardWrites).
	refuse func() error
}

// WrappedRoundTripper lets client-go utilities (for example
// utilnet.CloseIdleConnectionsFor) reach the underlying transport.
func (t *resourceResponseTransport) WrappedRoundTripper() http.RoundTripper {
	if t.base == nil {
		return http.DefaultTransport
	}
	return t.base
}

// CloseIdleConnections closes idle connections on the wrapped transport.
func (t *resourceResponseTransport) CloseIdleConnections() {
	if c, ok := t.WrappedRoundTripper().(interface{ CloseIdleConnections() }); ok {
		c.CloseIdleConnections()
	}
}

func (t *resourceResponseTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	switch req.Method {
	case http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
		if t.refuse != nil && !t.isReviewCreate(req) {
			if err := t.refuse(); err != nil {
				return nil, tie.RefuseRequest(req, err)
			}
		}
	}
	watch := req.URL.Query().Get("watch")
	watchRequest := watch == "true" || watch == "1"
	var release func()
	if t.lifetime != nil || (t.finiteTimeout > 0 && !watchRequest) {
		if t.lifetime != nil {
			if err := t.lifetime.Err(); err != nil {
				return nil, tie.RefuseRequest(req, err)
			}
		}
		var ctx context.Context
		var cancel context.CancelFunc
		if t.finiteTimeout > 0 && !watchRequest {
			ctx, cancel = context.WithTimeout(req.Context(), t.finiteTimeout)
		} else {
			ctx, cancel = context.WithCancel(req.Context())
		}
		stop := func() bool { return true }
		if t.lifetime != nil {
			stop = context.AfterFunc(t.lifetime, cancel)
		}
		release = func() { stop(); cancel() }
		req = req.WithContext(ctx)
	}
	defer func() {
		if release != nil {
			release()
		}
	}()
	response, err := t.roundTripWriteObserved(req)
	if err != nil {
		return nil, err
	}
	var retryAfter int
	var suppressRetry bool
	switch req.Method {
	case http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
		switch code := response.StatusCode; {
		case code >= http.StatusMultipleChoices && code < http.StatusBadRequest:
			// Fail before http.Client can follow Location or turn the write into a GET.
			_ = response.Body.Close()
			return nil, &apierrors.StatusError{ErrStatus: metav1.Status{
				Status:  metav1.StatusFailure,
				Code:    int32(code),
				Reason:  metav1.StatusReasonUnknown,
				Message: "Kubernetes returned a redirect for a resource write; it was not followed",
			}}
		case code == http.StatusTooManyRequests || code >= http.StatusInternalServerError:
			// Client-go retries these responses for every verb if Retry-After parses
			// as an integer, even when it is zero. Return a status error instead.
			if value := response.Header.Get("Retry-After"); value != "" && !t.isReviewCreate(req) {
				if seconds, err := strconv.Atoi(value); err == nil {
					retryAfter = max(0, min(seconds, math.MaxInt32))
					if code == http.StatusTooManyRequests && req.Method == http.MethodDelete {
						// A delete is sent again by its caller, who could not tell a zero from a server that named no time.
						retryAfter = max(1, retryAfter)
					}
					suppressRetry = true
				}
			}
		}
	}
	stream := watchRequest && response.StatusCode >= 200 && response.StatusCode < 300
	bodySource := response.Body
	var reader io.Reader = bodySource
	var decoded *gzip.Reader
	if strings.EqualFold(response.Header.Get("Content-Encoding"), "gzip") {
		decoded, err = gzip.NewReader(bodySource)
		if err != nil {
			bodySource.Close()
			return nil, err
		}
		reader = decoded
		response.Header.Del("Content-Encoding")
		response.Uncompressed = true
	} else if encoding := response.Header.Get("Content-Encoding"); encoding != "" && !strings.EqualFold(encoding, "identity") {
		bodySource.Close()
		return nil, resourcev2.NewError("UNSUPPORTED", "Unsupported native resource HTTP content encoding")
	}
	if stream {
		mediaType, _, parseErr := mime.ParseMediaType(response.Header.Get("Content-Type"))
		if parseErr != nil || mediaType != "application/json" {
			if decoded != nil {
				decoded.Close()
			}
			bodySource.Close()
			return nil, resourcev2.NewError("UNSUPPORTED", "Native resource watches require JSON object framing")
		}
		response.Body = &resourceWatchReader{reader: reader, source: bodySource, decoded: decoded, ctx: req.Context(), release: release}
		release = nil
		response.ContentLength = -1
		response.Header.Del("Content-Length")
		return response, nil
	}
	defer bodySource.Close()
	if decoded != nil {
		defer decoded.Close()
	}
	length := response.ContentLength
	if decoded != nil {
		length = -1 // compressed length says nothing about decoded size
	}
	body, err := readFiniteBody(reader, length)
	if err != nil {
		return nil, err
	}
	if err := req.Context().Err(); err != nil {
		return nil, err
	}
	if len(body) > ResourceResponseLimit {
		return nil, resourcev2.NewError("RESOURCE_LIMIT", "The decoded native resource HTTP response exceeded 32 MiB")
	}
	if suppressRetry {
		return nil, resourceWriteRetryAfterError(req.Method, response.StatusCode, body, retryAfter)
	}
	if req.Method == http.MethodDelete && response.StatusCode < http.StatusMultipleChoices && !strings.Contains(req.Header.Get("Accept"), "protobuf") && !deletedAnswer(body) {
		return nil, resourcev2.NewError("PROVIDER_ERROR", "The answer to the delete is not one of a Kubernetes API server")
	}
	response.Body = io.NopCloser(bytes.NewReader(body))
	response.ContentLength = int64(len(body))
	response.Header.Del("Content-Length")
	return response, nil
}

// deletedAnswer reports whether the body of a success is one that an API server answers a delete with. What stands in front of
// the cluster can answer with a page of its own, and client-go reads neither that nor a Status of a failure.
func deletedAnswer(body []byte) bool {
	var answer struct {
		APIVersion string          `json:"apiVersion"`
		Kind       string          `json:"kind"`
		Status     json.RawMessage `json:"status"`
	}
	if json.Unmarshal(body, &answer) != nil || answer.APIVersion == "" || answer.Kind == "" {
		return false
	}
	return answer.APIVersion != "v1" || answer.Kind != "Status" || string(answer.Status) == `"Success"`
}

// Read through EOF even when Content-Length is wrong. Reserve one extra
// ReadFrom block for the EOF probe, avoiding growth and a final copy for
// medium discovery responses. Never reserve large buffers on headers alone.
func readFiniteBody(r io.Reader, length int64) ([]byte, error) {
	limited := io.LimitReader(r, ResourceResponseLimit+1)
	if length < 1024 || length > 256<<10 {
		return io.ReadAll(limited)
	}
	buf := bytes.NewBuffer(make([]byte, 0, int(length)+bytes.MinRead))
	_, err := buf.ReadFrom(limited)
	return buf.Bytes(), err
}

// These built-in POSTs evaluate a review without persisting it. Do not exempt
// a custom resource with the same name or an API reached under another path.
func (t *resourceResponseTransport) isReviewCreate(req *http.Request) bool {
	if req.Method != http.MethodPost || t.apiServer == nil ||
		req.URL.Scheme != t.apiServer.Scheme || req.URL.Host != t.apiServer.Host || req.URL.RawPath != "" {
		return false
	}
	requestPath, ok := strings.CutPrefix(req.URL.Path, t.apiServer.Path)
	if !ok {
		return false
	}
	switch requestPath {
	case "/apis/authentication.k8s.io/v1/tokenreviews",
		"/apis/authentication.k8s.io/v1/selfsubjectreviews",
		"/apis/authorization.k8s.io/v1/subjectaccessreviews",
		"/apis/authorization.k8s.io/v1/selfsubjectaccessreviews",
		"/apis/authorization.k8s.io/v1/selfsubjectrulesreviews":
		return true
	}
	namespacedPath, ok := strings.CutPrefix(requestPath, "/apis/authorization.k8s.io/v1/namespaces/")
	if !ok {
		return false
	}
	namespace, resource, ok := strings.Cut(namespacedPath, "/")
	return ok && resource == "localsubjectaccessreviews" && len(validation.IsDNS1123Label(namespace)) == 0
}

// Keep the API failure and its delay visible without presenting client-go
// with an HTTP response that it can replay.
func resourceWriteRetryAfterError(method string, code int, body []byte, retryAfter int) error {
	var status metav1.Status
	if err := json.Unmarshal(body, &status); err == nil && status.Kind == "Status" &&
		status.Status == metav1.StatusFailure && (status.Code == int32(code) || status.Code == 0) {
		status.Code = int32(code)
		if retryAfter > 0 {
			if status.Details == nil {
				status.Details = &metav1.StatusDetails{}
			}
			if status.Details.RetryAfterSeconds <= 0 {
				status.Details.RetryAfterSeconds = int32(retryAfter)
			}
		}
		return &apierrors.StatusError{ErrStatus: status}
	}
	return apierrors.NewGenericServerResponse(code, method, schema.GroupResource{}, "", http.StatusText(code), retryAfter, true)
}

// Kubernetes v0.35 JSON Framer writes self-framing objects directly and reads
// them with json.Decoder (pkg/runtime/serializer/json and pkg/util/framer).
// Count structural JSON object frames before that decoder can allocate RawMessage.
// This scanner never buffers frames and also budgets inter-frame whitespace.
// The downstream Kubernetes decoder remains responsible for full JSON validity.
type resourceWatchReader struct {
	reader   io.Reader
	source   io.Closer
	decoded  *gzip.Reader
	ctx      context.Context
	size     int
	depth    int
	inString bool
	escaped  bool
	terminal error
	release  func()
}

func (r *resourceWatchReader) Read(p []byte) (int, error) {
	if r.terminal != nil {
		return 0, r.terminal
	}
	if err := r.ctx.Err(); err != nil {
		return r.fail(err)
	}
	n, err := r.reader.Read(p)
	for _, b := range p[:n] {
		r.size++
		if r.size > ResourceResponseLimit {
			return r.fail(resourcev2.NewError("RESOURCE_LIMIT", "The decoded native watch frame exceeded 32 MiB"))
		}
		if r.inString {
			if r.escaped {
				r.escaped = false
			} else if b == '\\' {
				r.escaped = true
			} else if b == '"' {
				r.inString = false
			}
			continue
		}
		if r.depth == 0 {
			switch b {
			case ' ', '\n', '\r', '\t':
				continue
			case '{':
				r.depth = 1
				continue
			default:
				return r.fail(errors.New("native watch frame must be a JSON object"))
			}
		}
		switch b {
		case '"':
			r.inString = true
		case '{', '[':
			r.depth++
		case '}', ']':
			r.depth--
			if r.depth == 0 {
				r.size = 0
			}
		}
	}
	if contextErr := r.ctx.Err(); contextErr != nil {
		return r.fail(contextErr)
	}
	if err != nil {
		if errors.Is(err, io.EOF) && r.depth != 0 {
			err = io.ErrUnexpectedEOF
		}
		r.terminal = err
		r.Close()
	}
	return n, err
}

func (r *resourceWatchReader) fail(err error) (int, error) {
	r.terminal = err
	r.Close()
	return 0, err
}

func (r *resourceWatchReader) Close() error {
	if r.release != nil {
		r.release()
	}
	if r.decoded != nil {
		return errors.Join(r.decoded.Close(), r.source.Close())
	}
	return r.source.Close()
}
