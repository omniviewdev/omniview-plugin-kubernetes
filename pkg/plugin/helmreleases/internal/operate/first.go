package operate

import (
	"bytes"
	"errors"
	"io"
	"maps"
	"net/http"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/cli-runtime/pkg/resource"
)

// A plan reads each object, and then has Helm's client work out by a dry run what the change does to it. That client reads the same
// object twice more. So the first answer is held until the dry run, which then says for which version it is: the API server refuses it
// where the object is another one by now. Whatever is refused is done once more with nothing held, so that what is there now is read.

// firstRead is the answer of the first read of an object, or nothing yet.
type firstRead struct {
	header        http.Header
	accept, query string
	body          []byte
	version       string
}

// holds has the next read of an object kept, for those that follow.
func (g *gate) holds(path string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.first == nil {
		g.first = make(map[string]*firstRead)
	}
	g.first[path] = nil
}

// lets forgets it.
func (g *gate) lets(path string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	delete(g.first, path)
}

func (g *gate) letsAll() {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.first = nil
}

func (g *gate) heldAt(path string) *firstRead {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.first[path]
}

// again answers a read from what is held.
func (g *gate) again(req *http.Request) *http.Response {
	held := g.heldAt(req.URL.Path)
	if held == nil || held.accept != req.Header.Get("Accept") || held.query != req.URL.RawQuery {
		return nil
	}
	return &http.Response{
		Status: "200 OK", StatusCode: http.StatusOK, Proto: "HTTP/1.1", ProtoMajor: 1, ProtoMinor: 1, Header: maps.Clone(held.header),
		Body: io.NopCloser(bytes.NewReader(held.body)), ContentLength: int64(len(held.body)), Request: req,
	}
}

// keeps holds the answer of a read that somebody asked to hold. One without a version proves nothing.
func (g *gate) keeps(req *http.Request, response *http.Response, body []byte) {
	version := versionOf(body)
	if response.StatusCode != http.StatusOK || version == "" {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if held, wanted := g.first[req.URL.Path]; wanted && held == nil {
		g.first[req.URL.Path] = &firstRead{header: maps.Clone(response.Header), accept: req.Header.Get("Accept"), query: req.URL.RawQuery, body: body, version: version}
	}
}

// proves has a dry run say which version of the object it is for, where that was read before.
func (g *gate) proves(req *http.Request) (*http.Request, error) {
	held := g.heldAt(req.URL.Path)
	if held == nil || req.Method != http.MethodPatch || req.Body == nil {
		return req, nil
	}
	body, err := io.ReadAll(req.Body)
	_ = req.Body.Close()
	if err != nil {
		return nil, err
	}
	sent, err := conditioned(req.Method, req.Header.Get("Content-Type"), body, "", held.version)
	if err != nil {
		return nil, err
	}
	req = req.Clone(req.Context())
	req.Body, req.ContentLength = io.NopCloser(bytes.NewReader(sent)), int64(len(sent))
	req.GetBody = func() (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(sent)), nil }
	return req, nil
}

// pathOf is where the API server has an object.
func pathOf(info *resource.Info) string {
	return info.Client.Get().NamespaceIfScoped(info.Namespace, info.Mapping.Scope.Name() == meta.RESTScopeNameNamespace).
		Resource(info.Mapping.Resource.Resource).Name(info.Name).URL().Path
}

// refusedBy says that the API server took a request and refused it.
func refusedBy(err error) bool {
	var status apierrors.APIStatus
	return errors.As(err, &status) && status.Status().Code >= 400 && status.Status().Code < 500
}
