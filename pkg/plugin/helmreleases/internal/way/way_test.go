package way

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"

	"k8s.io/client-go/rest"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
)

type leases host.Access

func (l leases) Operate(ctx context.Context, work func(context.Context, host.Access)) error {
	work(ctx, host.Access(l))
	return nil
}

type tape []string

func (t *tape) RoundTrip(req *http.Request) (*http.Response, error) {
	body := ""
	if req.Body != nil {
		text, _ := io.ReadAll(req.Body)
		body = string(text)
	}
	*t = append(*t, strings.TrimSpace(req.Method+" "+req.URL.RequestURI()+" "+body))
	return &http.Response{StatusCode: http.StatusOK, Body: http.NoBody}, nil
}

func TestWhatAPlanCanSend(t *testing.T) {
	const objects = "/api/v1/namespaces/shop/configmaps"
	dry := `{"dryRun":["All"]}`
	for _, c := range []struct {
		method, path, body string
		passes             bool
	}{
		{"GET", objects, "", true},
		{"GET", "/api/v1/namespaces/pods/secrets/proxy", "", true},
		{"POST", "/apis/authentication.k8s.io/v1/selfsubjectreviews", "{}", true},
		{"POST", "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews", "{}", true},
		{"POST", objects + "?dryRun=All", "{}", true},
		{"PATCH", objects + "/a?dryRun=All", "{}", true},
		{"PUT", objects + "/a?dryRun=All", "{}", true},
		{"DELETE", objects + "/a", dry, true},

		{"POST", objects, "{}", false},
		{"POST", objects + "?dryRun=", "{}", false},
		{"POST", objects + "?dryRun=None&dryRun=All", "{}", false},
		{"PATCH", objects + "/a", "{}", false},
		{"PUT", objects + "/a", "{}", false},
		{"DELETE", objects + "/a", "", false},
		{"DELETE", objects + "/a?dryRun=All", "{}", false},
		{"DELETE", objects + "/a?dryRun=All", "", false},
		{"DELETE", objects + "/a", `{"dryRun":[]}`, false},
		{"POST", "/apis/authorization.k8s.io/v1/subjectaccessreviews", "{}", false},
		{"POST", "/api/v1/namespaces/shop/services/x/proxy/apis/authentication.k8s.io/v1/selfsubjectreviews", "{}", false},
		{"GET", "/api/v1/namespaces/shop/pods/x/exec?command=rm", "", false},
		{"GET", "/api/v1/nodes/n/proxy/run", "", false},
		{"GET", "/clusters/api/v1/x/api/v1/nodes/n/proxy/run", "", false},
		{"GET", "/clusters/api/v1/x" + objects, "", true},
		{"GET", "/api/v1/namespaces/shop/services/x/proxy/api/v1/query", "", false},
		{"POST", "/api/v1/namespaces/shop/pods/x/proxy/x?dryRun=All", "", false},
		{"CONNECT", objects, "", false},
	} {
		sent := &tape{}
		config := &rest.Config{Host: "http://cluster", BearerToken: "secret"}
		err := Look(t.Context(), leases{Config: config, Client: &http.Client{Transport: sent}}, func(ctx context.Context, l Looking) error {
			var body io.Reader
			if c.body != "" {
				body = strings.NewReader(c.body)
			}
			req, err := http.NewRequestWithContext(ctx, c.method, "http://cluster"+c.path, body)
			if err != nil {
				return err
			}
			response, err := l.Transport().RoundTrip(req)
			if err == nil {
				_ = response.Body.Close()
			}
			if l.Config().BearerToken != "" {
				t.Error("the login is told")
			}
			return err
		})
		if c.passes && (err != nil || len(*sent) != 1 || !strings.HasSuffix((*sent)[0], c.body)) || !c.passes && (!errors.Is(err, ErrWrites) || len(*sent) != 0) {
			t.Errorf("%s %s %s: %v, sent %v", c.method, c.path, c.body, err, *sent)
		}
	}
}

func TestAConnectionWithoutATransportIsAnError(t *testing.T) {
	for _, of := range []host.Access{{}, {Config: &rest.Config{}}, {Config: &rest.Config{}, Client: &http.Client{}}} {
		called := false
		err := Look(t.Context(), leases(of), func(context.Context, Looking) error { called = true; return nil })
		if other := Change(t.Context(), leases(of), func(context.Context, Changing) error { called = true; return nil }); err == nil || other == nil || called {
			t.Error(err, other, called)
		}
	}
}
