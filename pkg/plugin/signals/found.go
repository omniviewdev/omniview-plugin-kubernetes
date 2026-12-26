package signals

import (
	"cmp"
	"context"
	"errors"
	"net"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	sdksignals "github.com/omniviewdev/plugin-sdk/pkg/signals"

	pluginmetric "github.com/omniview/kubernetes/pkg/plugin/metric"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
)

var (
	servicesGVR  = schema.GroupVersionResource{Version: "v1", Resource: "services"}
	ingressesGVR = schema.GroupVersionResource{Group: "networking.k8s.io", Version: "v1", Resource: "ingresses"}
)

var _ sdksignals.SourceFinder = (*provider)(nil)

// FindSources says which Services and Ingresses of the connection are named as a Prometheus or a Grafana is, from what the connection already reads: it lists
// nothing for this, and contacts nothing that it names. Where neither kind is read, that is not known, which is an error and not an empty answer.
func (p *provider) FindSources(ctx context.Context, request sdksignals.FindSourcesRequest) (sdksignals.FoundSources, error) {
	ctx, cancel := context.WithTimeout(ctx, request.Deadline)
	defer cancel()
	var services, ingresses []*unstructured.Unstructured
	var servicesHeld, ingressesHeld bool
	err := p.sets(ctx, resourcev2.AccessRoute{Connection: request.Connection}, func(_ context.Context, set *clients.ClientSet) error {
		services, servicesHeld = set.HeldObjects(servicesGVR)
		ingresses, ingressesHeld = set.HeldObjects(ingressesGVR)
		return nil
	})
	if err == nil && !servicesHeld && !ingressesHeld {
		err = errors.New("neither the services nor the ingresses of the connection are read")
	}
	if err != nil {
		return sdksignals.FoundSources{}, sdksignals.Unavailable(err)
	}
	return sourcesAmong(services, ingresses), nil
}

// typeOf is the type of data source that a Service of the name looks like, and empty for none.
func typeOf(service string) string {
	switch {
	case pluginmetric.LooksLikePrometheus(service):
		return "prometheus"
	case service == "grafana" || strings.HasSuffix(service, "-grafana"):
		return "grafana"
	}
	return ""
}

// operated is the headless Service that the Prometheus operator makes beside the one that a person reaches its Prometheus by.
const operated = "prometheus-operated"

// sourcesAmong are what the Ingresses lead to, then the Services that no Ingress does.
func sourcesAmong(services, ingresses []*unstructured.Unstructured) sdksignals.FoundSources {
	var out []sdksignals.FoundSource
	led := map[string]bool{}
	prometheus := map[string]bool{}
	for _, ingress := range ingresses {
		said := map[string]bool{}
		tls := tlsHosts(ingress)
		rules, _, _ := unstructured.NestedSlice(ingress.Object, "spec", "rules")
		for _, rule := range rules {
			host, paths := ruleOf(rule)
			// A rule of no host answers at the address of a load balancer, which the Ingress does not name.
			if host == "" {
				continue
			}
			for _, path := range paths {
				service, _, _ := unstructured.NestedString(path, "backend", "service", "name")
				kind := typeOf(service)
				if kind == "" {
					continue
				}
				led[ingress.GetNamespace()+"/"+service] = true
				prometheus[ingress.GetNamespace()] = prometheus[ingress.GetNamespace()] || kind == "prometheus"
				if !said[kind] {
					said[kind] = true
					at, _ := path["path"].(string)
					out = append(out, sdksignals.FoundSource{
						Type: kind, Name: service, Where: "Ingress " + ingress.GetNamespace() + "/" + ingress.GetName(), Address: ingressAddress(host, at, tls),
					})
				}
			}
		}
	}
	for _, service := range services {
		if name := service.GetName(); name != operated && typeOf(name) == "prometheus" {
			prometheus[service.GetNamespace()] = true
		}
	}
	for _, service := range services {
		name, namespace := service.GetName(), service.GetNamespace()
		kind := typeOf(name)
		if kind == "" || led[namespace+"/"+name] || name == operated && prometheus[namespace] {
			continue
		}
		out = append(out, sdksignals.FoundSource{Type: kind, Name: name, Where: "Service " + namespace + "/" + name, Address: balancerAddress(service)})
	}
	slices.SortFunc(out, func(a, b sdksignals.FoundSource) int {
		return cmp.Or(cmp.Compare(a.Type, b.Type), cmp.Compare(a.Where, b.Where))
	})
	return sdksignals.FoundSources{Sources: out}
}

func ruleOf(rule any) (string, []map[string]any) {
	fields, _ := rule.(map[string]any)
	host, _ := fields["host"].(string)
	listed, _, _ := unstructured.NestedSlice(fields, "http", "paths")
	paths := make([]map[string]any, 0, len(listed))
	for _, path := range listed {
		if one, ok := path.(map[string]any); ok {
			paths = append(paths, one)
		}
	}
	return host, paths
}

func tlsHosts(ingress *unstructured.Unstructured) []string {
	var out []string
	entries, _, _ := unstructured.NestedSlice(ingress.Object, "spec", "tls")
	for _, entry := range entries {
		fields, _ := entry.(map[string]any)
		hosts, _, _ := unstructured.NestedStringSlice(fields, "hosts")
		out = append(out, hosts...)
	}
	return out
}

// plainPath is a path that is written as it is asked for, and no pattern of a controller's.
var plainPath = regexp.MustCompile(`^(/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)+/?$`)

// ingressAddress is where a rule's host is reached, and empty for a host of many names.
func ingressAddress(host, path string, tls []string) string {
	if strings.Contains(host, "*") {
		return ""
	}
	_, parent, _ := strings.Cut(host, ".")
	scheme := "http"
	if slices.Contains(tls, host) || slices.Contains(tls, "*."+parent) {
		scheme = "https"
	}
	if !plainPath.MatchString(path) {
		path = ""
	}
	return scheme + "://" + host + strings.TrimSuffix(path, "/")
}

// balancerAddress is where the load balancer of a Service is reached from outside the cluster, and empty for a Service that has none.
func balancerAddress(service *unstructured.Unstructured) string {
	if kind, _, _ := unstructured.NestedString(service.Object, "spec", "type"); kind != "LoadBalancer" {
		return ""
	}
	balancers, _, _ := unstructured.NestedSlice(service.Object, "status", "loadBalancer", "ingress")
	ports, _, _ := unstructured.NestedSlice(service.Object, "spec", "ports")
	if len(balancers) == 0 || len(ports) == 0 {
		return ""
	}
	balancer, _ := balancers[0].(map[string]any)
	host, _ := balancer["hostname"].(string)
	if host == "" {
		host, _ = balancer["ip"].(string)
	}
	chosen := ports[0]
	for _, port := range ports {
		if fields, ok := port.(map[string]any); ok && slices.Contains([]any{"http", "https", "web", "http-web"}, fields["name"]) {
			chosen = port
			break
		}
	}
	fields, _ := chosen.(map[string]any)
	number, ok := fields["port"].(int64)
	if host == "" || !ok {
		return ""
	}
	scheme := "http"
	if number == 443 || fields["name"] == "https" {
		scheme = "https"
	}
	return scheme + "://" + net.JoinHostPort(host, strconv.FormatInt(number, 10))
}
