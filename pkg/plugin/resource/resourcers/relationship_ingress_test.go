package resourcers

import (
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// An Ingress with two hosts, a path that names a port by number and one by name, a default backend, and a backend that is a resource and not a Service.
const ingressObject = `{
	"metadata": {"name": "web", "namespace": "shop"},
	"spec": {
		"ingressClassName": "nginx",
		"defaultBackend": {"service": {"name": "fallback", "port": {"number": 80}}},
		"tls": [{"hosts": ["web.example.test"], "secretName": "web-tls"}],
		"rules": [
			{"host": "web.example.test", "http": {"paths": [
				{"path": "/api", "pathType": "Prefix", "backend": {"service": {"name": "api", "port": {"number": 80}}}},
				{"path": "/", "pathType": "Prefix", "backend": {"service": {"name": "web", "port": {"name": "http"}}}},
				{"path": "/files", "pathType": "Prefix", "backend": {"resource": {"kind": "StorageBucket", "name": "assets"}}}
			]}},
			{"host": "tcp.example.test"}
		]
	}
}`

func TestAnIngressRoutesToEveryServiceItsRulesAndItsDefaultBackendName(t *testing.T) {
	var routes []resource.RelationshipDescriptor
	for _, descriptor := range RelationshipTable()["k8s:networking.k8s.io/ingresses"] {
		if descriptor.TargetType == "k8s:/services" {
			routes = append(routes, descriptor)
		}
	}
	got := found(t, routes, ingressObject)["k8s:/services"]
	want := []string{"routes to: api", "routes to: fallback", "routes to: web"}
	if len(got) != len(want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("got %v, want %v", got, want)
		}
	}
	if found(t, routes, `{"spec":{"rules":[{"host":"x"}]}}`)["k8s:/services"] != nil {
		t.Fatal("an Ingress with no backend names no Service")
	}
}
