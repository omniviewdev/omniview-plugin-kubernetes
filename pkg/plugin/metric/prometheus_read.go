package metric

import (
	"cmp"
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
)

const (
	// maxPrometheusBytes is the most of one answer of a Prometheus that is read, after it is unpacked.
	maxPrometheusBytes = 8 << 20
	// prometheusTimeout is the most that one read takes, its body included.
	prometheusTimeout = 30 * time.Second
)

var errPrometheusTooLarge = errors.New("the answer of prometheus is too large")

// read gets one answer of the Prometheus API with the client. It follows no redirect: what answers is found by its name in a cluster and may be anything, and
// the client of a connection signs every request that it makes, one to another place too.
func (c *prometheusClient) read(ctx context.Context, client http.Client, target string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, cmp.Or(c.timeout, prometheusTimeout))
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, err
	}
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	response, err := client.Do(request)
	if err != nil {
		return nil, err
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode != http.StatusOK {
		// The class of a failure is told by its status. The body is anyone's text, and is not read.
		return nil, apierrors.NewGenericServerResponse(response.StatusCode, http.MethodGet, schema.GroupResource{}, "prometheus", "", 0, true)
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, maxPrometheusBytes+1))
	if err != nil {
		return nil, err
	}
	if len(body) > maxPrometheusBytes {
		return nil, errPrometheusTooLarge
	}
	return body, nil
}

// readViaProxy is read through the API server's proxy of the Service, with the client and the rate limit of the clientset.
func (c *prometheusClient) readViaProxy(ctx context.Context, clientset kubernetes.Interface, detection *DetectionResult, path string, query url.Values) ([]byte, error) {
	native, ok := clientset.CoreV1().RESTClient().(*rest.RESTClient)
	if !ok || native == nil {
		return nil, errors.New("the client of the API server is not known")
	}
	// client-go has none where a cluster needs no sign-in and no certificate.
	client := cmp.Or(native.Client, http.DefaultClient)
	if limiter := native.GetRateLimiter(); limiter != nil {
		if err := limiter.Wait(ctx); err != nil {
			return nil, err
		}
	}
	target := native.Get().Namespace(detection.Namespace).Resource("services").Name(detection.Service + ":" + strconv.Itoa(detection.Port)).
		SubResource("proxy").Suffix(path).URL()
	target.RawQuery = query.Encode()
	return c.read(ctx, *client, target.String())
}
