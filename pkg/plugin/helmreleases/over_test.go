package helmreleases

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	v1 "k8s.io/api/core/v1"
	"k8s.io/client-go/rest"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/helmtest"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/releases"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
)

// A run that may not store its result leaves the record as it was. The lists hear of its end all the same.
func TestAListHearsOfARunThatLeftNoResult(t *testing.T) {
	server := kubetest.InMemory(t)
	server.Put(helmtest.Release("shop", "web", 1, "superseded", nil), helmtest.Release("shop", "web", 2, "deployed", nil))
	reads, err := rest.TransportFor(server.Config)
	if err != nil {
		t.Fatal(err)
	}
	// The server of these tests takes no writes, so this does: a new record is stored, and no record is changed.
	writes := roundTrip(func(r *http.Request) (*http.Response, error) {
		if r.Method == http.MethodGet {
			return reads.RoundTrip(r)
		}
		var body map[string]any
		sent, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(sent, &body)
		code := http.StatusCreated
		switch {
		case strings.HasSuffix(r.URL.Path, "/selfsubjectreviews"):
			body["status"] = map[string]any{"userInfo": map[string]any{"username": "alice"}}
		case strings.HasSuffix(r.URL.Path, "/selfsubjectaccessreviews"):
			body["status"] = map[string]any{"allowed": true}
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/secrets") && r.URL.Query().Get("dryRun") == "":
			var record v1.Secret
			_ = json.Unmarshal(sent, &record)
			record.UID, record.ResourceVersion, record.Namespace = "third", "77", "shop"
			server.Put(record)
			return reads.RoundTrip(&http.Request{Method: http.MethodGet, URL: r.URL.JoinPath(record.Name), Header: r.Header, Host: r.Host})
		case r.Method == http.MethodPut && r.URL.Query().Get("dryRun") == "":
			code = http.StatusForbidden
			body = map[string]any{"kind": "Status", "apiVersion": "v1", "status": "Failure", "reason": "Forbidden", "code": code, "message": `secrets "x" is forbidden: User "alice" cannot update resource "secrets" in API group ""`}
		}
		out, _ := json.Marshal(body)
		return &http.Response{StatusCode: code, Header: http.Header{"Content-Type": {"application/json"}}, Body: io.NopCloser(bytes.NewReader(out)), Request: r}, nil
	})
	p := testProviderOn(t, &rest.Config{Host: server.Config.Host, Transport: writes, ContentConfig: rest.ContentConfig{ContentType: "application/json", AcceptContentTypes: "application/json"}})
	ctx, target := start(t, p)
	target.Representation = healthFormat.ID
	shown := &page{}
	follow(t, p, ctx, target, shown)
	shown.becomes(t, "status", "deployed")
	web := p.from(target).reference(releases.Key{Namespace: "shop", Name: "web"})
	ask := func(action string, input map[string]any) (map[string]any, error) {
		value, err := resource.ValueFromNative(input)
		if err != nil {
			t.Fatal(err)
		}
		request := resource.ActionRequest{Route: target.Route, Reference: web, Action: action, Input: value}
		if action == "helm.release.rollback" {
			return nil, p.StreamAction(ctx, request, make(chan Event, 1000))
		}
		answer, err := p.Action(ctx, request)
		native, _ := resource.NativeFromValue(answer)
		out, _ := native.(map[string]any)
		return out, err
	}
	plan, err := ask(planRollback, map[string]any{"to": 1})
	if err != nil {
		t.Fatal(err)
	}
	if plan["execute"] == nil {
		t.Fatalf("%v", plan["checks"])
	}
	_, _ = ask("helm.release.rollback", plan["execute"].(map[string]any)["input"].(map[string]any))
	shown.becomes(t, "status", "pending-rollback")
	for until := time.Now().Add(time.Minute); ; time.Sleep(10 * time.Millisecond) {
		if shown.mu.Lock(); shown.body["over"] == true {
			shown.mu.Unlock()
			return
		}
		shown.mu.Unlock()
		if time.Now().After(until) {
			t.Fatal("the list still says that it runs")
		}
	}
}
