package kubeauth

import (
	"context"
	"net/http"
)

type requestWrapKey struct{}

// WithRequestWrap returns ctx marked so that every client the bundle built under it carries (the clientset, the dynamic and discovery
// clients, and the executors that are made from RestConfig) sends its requests through wrap, outside of the authentication of the
// kubeconfig's user. It is how the plugin ties what is built from the kubeconfig file to the identity of its connection: wrap sees every
// request that the bundle sends, and refuses the ones that the connection may no longer send as the file.
func WithRequestWrap(ctx context.Context, wrap func(http.RoundTripper) http.RoundTripper) context.Context {
	if ctx == nil {
		return nil
	}
	return context.WithValue(ctx, requestWrapKey{}, wrap)
}

// requestWrap returns the wrapper that WithRequestWrap put in ctx, and nil when there is none.
func requestWrap(ctx context.Context) func(http.RoundTripper) http.RoundTripper {
	wrap, _ := ctx.Value(requestWrapKey{}).(func(http.RoundTripper) http.RoundTripper)
	return wrap
}
