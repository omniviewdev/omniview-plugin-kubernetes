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

// The kinds of object that sources are found as.
const (
	kindService = "Service"
	kindIngress = "Ingress"
)

var _ sdksignals.SourceFinder = (*provider)(nil)

// FindSources says which Services and Ingresses of the connection are named as a Prometheus or a Grafana is, from what the connection already reads: it lists
// nothing for this, and contacts nothing that it names. Where neither kind is read, that is not known, which is an error and not an empty answer.
func (p *provider) FindSources(ctx context.Context, request sdksignals.FindSourcesRequest) (sdksignals.FoundSources, error) {
	ctx, cancel := context.WithTimeout(ctx, request.Deadline)
	defer cancel()
	groups, known := p.groups(request.Connection)
	// Where nothing else can lead to a Service, its Ingresses being read says that only the cluster reaches it.
	noOtherWay := known && !slices.ContainsFunc(groups, leadsIn)
	var found sdksignals.FoundSources
	err := p.sets(ctx, resourcev2.AccessRoute{Connection: request.Connection}, func(_ context.Context, set *clients.ClientSet) error {
		services, servicesHeld := set.HeldObjects(servicesGVR)
		ingresses, ingressesHeld := set.HeldObjects(ingressesGVR)
		if !servicesHeld && !ingressesHeld {
			return errors.New("neither the services nor the ingresses of the connection are read")
		}
		found = sourcesAmong(services, ingresses, func(namespace string) bool { return noOtherWay && set.Holds(namespace, ingressesGVR) })
		// A host keeps what it was told of a kind that an answer does not name as read, so a kind of which only some namespaces are held is not named.
		if set.Holds("", servicesGVR) {
			found.ReadKinds = append(found.ReadKinds, kindService)
		}
		if set.Holds("", ingressesGVR) {
			found.ReadKinds = append(found.ReadKinds, kindIngress)
		}
		// A source says its kind only where the kind is named.
		for i := range found.Sources {
			if !slices.Contains(found.ReadKinds, found.Sources[i].ObjectKind) {
				found.Sources[i].ObjectKind = ""
			}
		}
		return nil
	})
	if err != nil {
		return sdksignals.FoundSources{}, sdksignals.Unavailable(err)
	}
	return found, nil
}

// leadsIn says whether the objects of an API group can lead to a Service from outside the cluster, as an Ingress does. They are not read for this.
func leadsIn(group string) bool {
	switch group {
	case "gateway.networking.k8s.io", "networking.istio.io", "traefik.io", "traefik.containo.us", "projectcontour.io", "route.openshift.io":
		return true
	}
	return false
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

// sourcesAmong are what the Ingresses lead to, then the Services that no Ingress does. read says that every way into a Service of the namespace was read.
func sourcesAmong(services, ingresses []*unstructured.Unstructured, read func(namespace string) bool) sdksignals.FoundSources {
	var out []placed
	led := map[string]bool{}
	// open are the Services that an Ingress leads to at no name of their own: by a rule of no host, or as what takes the rest.
	open := map[string]bool{}
	prometheus := map[string]bool{}
	for _, ingress := range ingresses {
		said := map[string]bool{}
		tls := tlsHosts(ingress)
		if rest, _, _ := unstructured.NestedString(ingress.Object, "spec", "defaultBackend", "service", "name"); rest != "" {
			open[ingress.GetNamespace()+"/"+rest] = true
		}
		rules, _, _ := unstructured.NestedSlice(ingress.Object, "spec", "rules")
		for _, rule := range rules {
			host, paths := ruleOf(rule)
			for _, path := range paths {
				service, _, _ := unstructured.NestedString(path, "backend", "service", "name")
				// A rule of no host answers at the address of a load balancer, which the Ingress does not name.
				if host == "" {
					open[ingress.GetNamespace()+"/"+service] = true
					continue
				}
				kind := typeOf(service)
				if kind == "" {
					continue
				}
				led[ingress.GetNamespace()+"/"+service] = true
				prometheus[ingress.GetNamespace()] = prometheus[ingress.GetNamespace()] || kind == "prometheus"
				if !said[kind] {
					said[kind] = true
					at, _ := path["path"].(string)
					out = append(out, placed{ingress.GetNamespace(), sdksignals.FoundSource{
						Type: kind, Name: service, Where: "Ingress " + ingress.GetNamespace() + "/" + ingress.GetName(), Address: ingressAddress(host, at, tls),
						ID: string(ingress.GetUID()), Reach: sdksignals.ReachOutside, ObjectKind: kindIngress,
					}})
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
		reach, address := sdksignals.ReachUnknown, balancerAddress(service)
		switch {
		case address != "":
			reach = sdksignals.ReachOutside
		case !open[namespace+"/"+name] && read(namespace):
			// The address stays beside the reach: a host from before the reach knows by the name that it is of the inside.
			if address = insideAddress(service); address != "" {
				reach = sdksignals.ReachInside
			}
		}
		out = append(out, placed{namespace, sdksignals.FoundSource{
			Type: kind, Name: name, Where: "Service " + namespace + "/" + name, Address: address, ID: string(service.GetUID()), Reach: reach, ObjectKind: kindService,
		}})
	}
	return sdksignals.FoundSources{Sources: inTurns(out)}
}

type placed struct {
	namespace string
	source    sdksignals.FoundSource
}

// inTurns orders what was found so that what is cut from its end pushes no type or namespace out: the types take turns, and within a type the namespaces do.
func inTurns(found []placed) []sdksignals.FoundSource {
	slices.SortFunc(found, func(a, b placed) int {
		return cmp.Or(cmp.Compare(a.source.Type, b.source.Type), cmp.Compare(a.namespace, b.namespace), cmp.Compare(a.source.Where, b.source.Where))
	})
	type turn struct {
		ofType, ofNamespace int
		placed
	}
	turns := make([]turn, len(found))
	inNamespace := map[[2]string]int{}
	for i, one := range found {
		key := [2]string{one.source.Type, one.namespace}
		turns[i] = turn{ofType: 0, ofNamespace: inNamespace[key], placed: one}
		inNamespace[key]++
	}
	slices.SortStableFunc(turns, func(a, b turn) int {
		return cmp.Or(cmp.Compare(a.source.Type, b.source.Type), cmp.Compare(a.ofNamespace, b.ofNamespace))
	})
	inType := map[string]int{}
	for i := range turns {
		turns[i].ofType = inType[turns[i].source.Type]
		inType[turns[i].source.Type]++
	}
	slices.SortStableFunc(turns, func(a, b turn) int { return cmp.Compare(a.ofType, b.ofType) })
	out := make([]sdksignals.FoundSource, len(turns))
	for i, one := range turns {
		out[i] = one.source
	}
	return out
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

// insideAddress is the Service by its name in the cluster, and empty for one that is reached from outside it too: by the ports of the nodes, or by addresses of
// its own. The host offers no such address: it says that the Service is reached only inside the cluster.
func insideAddress(service *unstructured.Unstructured) string {
	kind, _, _ := unstructured.NestedString(service.Object, "spec", "type")
	own, _, _ := unstructured.NestedSlice(service.Object, "spec", "externalIPs")
	if kind != "" && kind != "ClusterIP" || len(own) != 0 {
		return ""
	}
	address := "http://" + service.GetName() + "." + service.GetNamespace() + ".svc"
	if ports, _, _ := unstructured.NestedSlice(service.Object, "spec", "ports"); len(ports) != 0 {
		first, _ := ports[0].(map[string]any)
		if number, ok := first["port"].(int64); ok {
			address += ":" + strconv.FormatInt(number, 10)
		}
	}
	return address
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
