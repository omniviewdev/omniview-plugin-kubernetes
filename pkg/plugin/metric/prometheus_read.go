package metric

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime/schema"
	utilnet "k8s.io/apimachinery/pkg/util/net"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	metricsv1beta1 "k8s.io/metrics/pkg/apis/metrics/v1beta1"

	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
)

const (
	// maxAnswerBytes is the most of one answer that is read, after it is unpacked.
	maxAnswerBytes = 8 << 20
	// answerTimeout is the most that one read takes, every wait and the body included.
	answerTimeout = 30 * time.Second
	// maxAPIRetries is how often the API server is asked again when it says to wait, as client-go does.
	maxAPIRetries = 10
	// noRetry is the wait of an answer that is final.
	noRetry = time.Duration(-1)
)

var (
	errAnswerTooLarge = errors.New("the answer is too large")
	// errNoTurn is a read that was not sent: the connection's own rate limit did not let it.
	errNoTurn = errors.New("the read did not get its turn")
)

// read gets one answer through a tunnel. It follows no redirect.
func (c *prometheusClient) read(ctx context.Context, target string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, cmp.Or(c.timeout, answerTimeout))
	defer cancel()
	body, _, err := readOnce(ctx, *http.DefaultClient, target)
	return body, err
}

// readOnce asks once, and says how long to wait before it is asked again, or noRetry. It follows no redirect.
func readOnce(ctx context.Context, client http.Client, target string) ([]byte, time.Duration, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, noRetry, err
	}
	request.Header.Set("Accept", "application/json")
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	response, err := client.Do(request)
	if err != nil {
		if utilnet.IsConnectionReset(err) || utilnet.IsProbableEOF(err) || utilnet.IsHTTP2ConnectionLost(err) {
			return nil, time.Second, err
		}
		return nil, noRetry, err
	}
	defer func() { _ = response.Body.Close() }()
	if status := response.StatusCode; status != http.StatusOK {
		wait := noRetry
		if status == http.StatusTooManyRequests || status >= http.StatusInternalServerError {
			if seconds, err := strconv.ParseUint(response.Header.Get("Retry-After"), 10, 31); err == nil {
				wait = time.Duration(seconds) * time.Second
			}
		}
		// The class of a failure is told by its status. The body is anyone's text, and is not read.
		return nil, wait, apierrors.NewGenericServerResponse(status, http.MethodGet, schema.GroupResource{}, "", "", 0, true)
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, maxAnswerBytes+1))
	if err != nil {
		return nil, noRetry, err
	}
	if len(body) > maxAnswerBytes {
		return nil, noRetry, errAnswerTooLarge
	}
	return body, noRetry, nil
}

// readAPI gets one answer of the API server within timeout, with the client and the rate limit of the clientset. It asks again when the server says to wait, and
// not when there is no time for the wait.
func readAPI(ctx context.Context, clientset kubernetes.Interface, timeout time.Duration, ask func(rest.Interface) *rest.Request) ([]byte, error) {
	native, ok := clientset.CoreV1().RESTClient().(*rest.RESTClient)
	if !ok || native == nil {
		return nil, errors.New("the client of the API server is not known")
	}
	request := ask(native)
	if err := request.Error(); err != nil {
		return nil, err
	}
	// client-go has none where a cluster needs no sign-in and no certificate.
	client, target := cmp.Or(native.Client, http.DefaultClient), request.URL().String()
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	until, _ := ctx.Deadline()
	for asked := 0; ; asked++ {
		if limiter := native.GetRateLimiter(); limiter != nil {
			if err := limiter.Wait(ctx); err != nil {
				return nil, fmt.Errorf("%w: %w", errNoTurn, err)
			}
		}
		body, wait, err := readOnce(ctx, *client, target)
		if err == nil || wait == noRetry || asked == maxAPIRetries || time.Until(until) <= wait {
			return body, err
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(wait):
		}
	}
}

// readViaProxy is readAPI through the API server's proxy of the Service.
func (c *prometheusClient) readViaProxy(ctx context.Context, clientset kubernetes.Interface, detection *DetectionResult, path string, query map[string]string) ([]byte, error) {
	return readAPI(ctx, clientset, cmp.Or(c.timeout, answerTimeout), func(client rest.Interface) *rest.Request {
		request := client.Get().Namespace(detection.Namespace).Resource("services").Name(detection.Service + ":" + strconv.Itoa(detection.Port)).
			SubResource("proxy").Suffix(path)
		for name, value := range query {
			request.Param(name, value)
		}
		return request
	})
}

// proxyUnusable says whether a failed read through the proxy is a reason to try a tunnel. A server that is busy, a read that did not get its turn, and an answer
// that is not taken are none: a tunnel would not mend them.
func proxyUnusable(err error) bool {
	if status := apierrors.APIStatus(nil); errors.As(err, &status) {
		code := status.Status().Code
		return code != http.StatusTooManyRequests && (code < http.StatusMultipleChoices || code >= http.StatusBadRequest)
	}
	return !errors.Is(err, errAnswerTooLarge) && !errors.Is(err, errNoTurn)
}

// tooSlow says that a read did not end in time. It can be the query and not the way, so the way is left for good only once another one answered.
func tooSlow(err error) bool {
	timeout := net.Error(nil)
	return errors.As(err, &timeout) && timeout.Timeout()
}

// proxyTime is the context of a read through the proxy. One that has answered on the connection, and was not too slow since, has all the time of the caller. Any
// other has half of what is left: an API server that cannot reach the Pods says so late, and the rest is for the tunnel.
func (c *prometheusClient) proxyTime(ctx context.Context, connectionID string) (context.Context, context.CancelFunc) {
	c.proxyFailedMu.RLock()
	answers := c.proxyAnswers[connectionID]
	c.proxyFailedMu.RUnlock()
	until, ok := ctx.Deadline()
	if answers || !ok {
		return context.WithCancel(ctx)
	}
	return context.WithTimeout(ctx, time.Until(until)/2)
}

// proxyRead keeps what a read through the proxy says of it.
func (c *prometheusClient) proxyRead(connectionID string, clients *kubeauth.KubeClientBundle, err error) {
	c.proxyFailedMu.Lock()
	defer c.proxyFailedMu.Unlock()
	switch {
	case err == nil && c.clientCache.isCurrent(connectionID, clients):
		c.proxyAnswers[connectionID] = true
	case tooSlow(err):
		delete(c.proxyAnswers, connectionID)
	}
}

// leaveProxy has the reads of the connection go through the tunnel from now on, until the connection is retired.
func (c *prometheusClient) leaveProxy(connectionID string, clients *kubeauth.KubeClientBundle) {
	c.proxyFailedMu.Lock()
	defer c.proxyFailedMu.Unlock()
	if c.clientCache.isCurrent(connectionID, clients) {
		c.proxyFailed[connectionID] = true
	}
}

func readNodeMetrics(ctx context.Context, clientset kubernetes.Interface, name string, timeout time.Duration) (*metricsv1beta1.NodeMetrics, error) {
	body, err := readAPI(ctx, clientset, timeout, func(client rest.Interface) *rest.Request {
		return client.Get().AbsPath("/apis/metrics.k8s.io/v1beta1").Resource("nodes").Name(name)
	})
	if err != nil {
		return nil, err
	}
	var node metricsv1beta1.NodeMetrics
	if err := json.Unmarshal(body, &node); err != nil {
		return nil, fmt.Errorf("decode node metrics: %w", err)
	}
	if node.Kind != "NodeMetrics" {
		return nil, errors.New("the answer is not the metrics of a node")
	}
	return &node, nil
}
