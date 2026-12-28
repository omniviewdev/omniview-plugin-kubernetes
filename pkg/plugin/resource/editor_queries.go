package resource

import (
	"context"
	"encoding/json"
	"net/url"
	"strings"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

const (
	editorServerInfoProtocol     = "kubernetes.server-info.v1"
	editorDiscoveryProtocol      = "kubernetes.discovery.v1"
	editorAdapterMetricsProtocol = "kubernetes.metrics.v1"
	tigeraEvidenceProtocol       = "kubernetes.tigera-evidence.v1"
)

var editorConnectionActions = resourcev2.ConnectionActionRegistration[clients.ClientSet]{
	Actions: []sdkaction.Descriptor{
		{ID: editorServerInfoProtocol, Label: "Read server version", Scope: sdkaction.ScopeConnection, Effect: sdkaction.EffectRead, Hidden: true, Group: "editor", Order: 10},
		{ID: editorDiscoveryProtocol, Label: "Discover APIs", Scope: sdkaction.ScopeConnection, Effect: sdkaction.EffectRead, Hidden: true, Group: "editor", Order: 20},
		{ID: editorAdapterMetricsProtocol, Label: "Query adapter metrics", Scope: sdkaction.ScopeConnection, Effect: sdkaction.EffectRead, Hidden: true, Group: "editor", Order: 30},
		{ID: tigeraEvidenceProtocol, Label: "Read Tigera operator evidence", Scope: sdkaction.ScopeConnection, Effect: sdkaction.EffectRead, Hidden: true, Group: "editor", Order: 40},
	},
	Action: func(ctx context.Context, client *clients.ClientSet, request resourcev2.ActionRequest) (resourcev2.Value, error) {
		// They are reads, all of them.
		return provenRun(ctx, true, func(ctx context.Context) (resourcev2.Value, error) { return editorQueryAction(ctx, client, request) })
	},
}
func editorQueryAction(ctx context.Context, client *clients.ClientSet, request resourcev2.ActionRequest) (resourcev2.Value, error) {
	if client == nil {
		return resourcev2.Value{}, resourcev2.NewError("UNAVAILABLE", "Kubernetes client is unavailable")
	}
	if request.Action == tigeraEvidenceProtocol {
		return editorTigeraEvidence(ctx, client)
	}
	if request.Action == editorServerInfoProtocol {
		data, err := editorReadJSON(ctx, client, "/version", "application/json", "")
		if err != nil {
			return resourcev2.Value{}, editorSafeError(err)
		}
		var info struct {
			Major      string `json:"major"`
			Minor      string `json:"minor"`
			GitVersion string `json:"gitVersion"`
		}
		if json.Unmarshal(data, &info) != nil || info.Major == "" || info.Minor == "" || info.GitVersion == "" {
			return resourcev2.Value{}, resourcev2.NewError("UNAVAILABLE", "Invalid Kubernetes version response")
		}
		return resourcev2.ValueFromNative(map[string]any{"major": info.Major, "minor": info.Minor, "gitVersion": info.GitVersion})
	}
	get := func(key string) string {
		value := request.Input.Map[key]
		if value.Kind == "string" {
			return value.String
		}
		return ""
	}
	version := get("version")
	var data []byte
	var err error
	switch request.Action {
	case editorDiscoveryProtocol:
		endpoint := get("endpoint")
		if (endpoint != "/api" && endpoint != "/apis") || (version != "v2" && version != "v2beta1") {
			return resourcev2.Value{}, resourcev2.NewError("INVALID_REQUEST", "Invalid discovery query")
		}
		data, err = editorReadJSON(ctx, client, endpoint, "application/json;g=apidiscovery.k8s.io;v="+version+";as=APIGroupDiscoveryList", "")
	case editorAdapterMetricsProtocol:
		group := get("group")
		if group != "custom.metrics.k8s.io" && group != "external.metrics.k8s.io" && group != "metrics.k8s.io" {
			return resourcev2.Value{}, resourcev2.NewError("INVALID_REQUEST", "Invalid metrics API group")
		}
		if version != "v1beta1" && version != "v1beta2" {
			return resourcev2.Value{}, resourcev2.NewError("INVALID_REQUEST", "Invalid metrics API version")
		}
		discoveryData, discoveryErr := editorReadJSON(ctx, client, "/apis/"+group+"/"+version, "application/json", "")
		if discoveryErr != nil {
			return resourcev2.Value{}, editorSafeError(discoveryErr)
		}
		var discovery metav1.APIResourceList
		if json.Unmarshal(discoveryData, &discovery) != nil || discovery.GroupVersion != group+"/"+version {
			return resourcev2.Value{}, resourcev2.NewError("UNAVAILABLE", "Invalid metrics discovery response")
		}
		if get("operation") == "discover" {
			data = discoveryData
		} else if get("operation") == "query" {
			resource, metric, name, namespace := get("resource"), get("metric"), get("name"), get("namespace")
			segment := func(s string) bool { return s != "" && s != "." && s != ".." && !strings.ContainsAny(s, "/%?#\\") }
			if !segment(resource) || namespace != "" && !segment(namespace) {
				return resourcev2.Value{}, resourcev2.NewError("INVALID_REQUEST", "Invalid metrics target")
			}
			path := "/apis/" + group + "/" + version
			found := false
			for _, api := range discovery.APIResources {
				expected := resource
				if group == "custom.metrics.k8s.io" {
					expected += "/" + metric
				}
				if api.Name == expected && verbSliceContains(api.Verbs, "get") || group != "custom.metrics.k8s.io" && api.Name == expected && verbSliceContains(api.Verbs, "list") {
					found = true
					if api.Namespaced && namespace == "" {
						return resourcev2.Value{}, resourcev2.NewError("INVALID_REQUEST", "Metrics query requires a namespace")
					}
				}
			}
			if !found {
				return resourcev2.Value{}, resourcev2.NewError("NOT_FOUND", "Metric is not advertised by this API version")
			}
			// Segments were validated above. URL.Path performs the only escaping;
			// pre-escaping here would turn the custom-metric wildcard into literal %2A.
			if namespace != "" {
				path += "/namespaces/" + namespace
			}
			path += "/" + resource
			if group == "custom.metrics.k8s.io" {
				if !segment(metric) || name != "*" && !segment(name) {
					return resourcev2.Value{}, resourcev2.NewError("INVALID_REQUEST", "Invalid custom metric query")
				}
				path += "/" + name
				if resource == "namespaces" {
					path += "/metrics"
				}
				path += "/" + metric
			}
			query := url.Values{}
			if selector := get("labelSelector"); selector != "" {
				query.Set("labelSelector", selector)
			}
			if selector := get("metricLabelSelector"); selector != "" {
				query.Set("metricLabelSelector", selector)
			}
			data, err = editorReadJSON(ctx, client, path, "application/json", query.Encode())
		} else {
			return resourcev2.Value{}, resourcev2.NewError("INVALID_REQUEST", "Choose metrics discover or query operation")
		}
	default:
		return resourcev2.Value{}, resourcev2.NewError("UNSUPPORTED", "Unsupported query protocol")
	}
	if err != nil {
		return resourcev2.Value{}, editorSafeError(err)
	}
	object := &unstructured.Unstructured{}
	if err = object.UnmarshalJSON(data); err != nil {
		return resourcev2.Value{}, resourcev2.NewError("UNAVAILABLE", "Invalid Kubernetes query response")
	}
	if request.Action == editorDiscoveryProtocol && object.GetKind() != "APIGroupDiscoveryList" {
		return resourcev2.Value{}, resourcev2.NewError("UNAVAILABLE", "Aggregated discovery negotiation unavailable")
	}
	return resourcev2.ValueFromNative(object.Object)
}
