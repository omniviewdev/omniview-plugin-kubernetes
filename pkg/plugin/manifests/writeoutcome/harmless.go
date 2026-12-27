package writeoutcome

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"slices"
	"strings"
)

var all = []string{"All"}

// Harmless says that the API server keeps nothing of a request. A dry run has to say so itself: nothing is added here.
func Harmless(req *http.Request) (bool, error) {
	if reaches(req.URL.Path) || req.Header.Get("Upgrade") != "" {
		return false, nil // Even a GET can run something there.
	}
	switch req.Method {
	case http.MethodGet, http.MethodHead:
		return true, nil
	case http.MethodPost:
		for _, question := range []string{"/apis/authentication.k8s.io/v1/selfsubjectreviews", "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews"} {
			if strings.HasSuffix(req.URL.Path, question) {
				return true, nil
			}
		}
	case http.MethodPut, http.MethodPatch:
	case http.MethodDelete:
		// The options in the body are the ones that count, and those of the address do not then.
		if req.Body == nil {
			return false, nil
		}
		body, err := io.ReadAll(req.Body)
		_ = req.Body.Close()
		if err != nil {
			return false, err
		}
		req.Body = io.NopCloser(bytes.NewReader(body))
		var options struct {
			DryRun []string `json:"dryRun"`
		}
		return json.Unmarshal(body, &options) == nil && slices.Equal(options.DryRun, all), nil
	default:
		return false, nil
	}
	return slices.Equal(req.URL.Query()["dryRun"], all), nil
}

// reaches says that a path leads through the API server into a Pod, a Service or a node.
func reaches(path string) bool {
	// The address of the server can hold the same words, and so can what is asked of a proxy: one place that reaches is enough.
	for {
		_, rest, core := strings.Cut(path, "/api/v1/")
		if !core {
			return false
		}
		parts := strings.Split(rest, "/")
		if parts[0] == "namespaces" && len(parts) > 3 {
			parts = parts[2:]
		}
		if len(parts) > 2 && slices.Contains([]string{"pods", "services", "nodes"}, parts[0]) && slices.Contains([]string{"exec", "attach", "portforward", "proxy"}, parts[2]) {
			return true
		}
		path = "/" + rest
	}
}
