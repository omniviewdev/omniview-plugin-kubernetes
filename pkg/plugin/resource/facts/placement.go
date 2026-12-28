package facts

import resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

// What another plugin's offer may ask of an object besides its state: where a Pod runs and as whom, its containers, and how a Service is reached inside the cluster. None is kept by the history, and none holds more
// than the object's own page shows: no address of a Pod, no external address, no port and no selector.

const (
	NodeName         = "node"
	ServiceAccount   = "serviceAccount"
	Containers       = "containers"
	DefaultContainer = "defaultContainer"
	ServiceType      = "serviceType" // `type` is a fact the host reads itself.
	ClusterIP        = "clusterIP"
)

var services = groupResource{"", "services"}

// placementKinds are the kinds that declare placement facts. Each is a field of a set the point package publishes to other plugins
// (ui/extension-points/index.ts): what it means is fixed for the set's major, not only its name and kind.
var placementKinds = map[groupResource]statusKind{
	pods: {[]resource.FactField{
		{Name: NodeName, Kind: resource.FactKindString, Track: resource.FactTrackNone, Description: "Node the Pod is scheduled to (spec.nodeName)."},
		{Name: ServiceAccount, Kind: resource.FactKindString, Track: resource.FactTrackNone, Description: "ServiceAccount the Pod runs as (spec.serviceAccountName)."},
		{Name: Containers, Kind: resource.FactKindStrings, Track: resource.FactTrackNone, Description: "Names of the regular containers, in spec order; absent when there are more than a list holds."},
		{Name: DefaultContainer, Kind: resource.FactKindString, Track: resource.FactTrackNone, Description: "Regular container that the kubectl.kubernetes.io/default-container annotation names."},
	}, podPlacement},
	services: {[]resource.FactField{
		{Name: ServiceType, Kind: resource.FactKindString, Track: resource.FactTrackNone, Description: "Type of the Service (spec.type)."},
		{Name: ClusterIP, Kind: resource.FactKindString, Track: resource.FactTrackNone, Description: "Primary address of the Service inside the cluster (spec.clusterIP), or None for a headless Service."},
	}, servicePlacement},
}

func putText(facts map[string]resource.FactValue, name string, value any) {
	if text, ok := value.(string); ok && text != "" && len(text) <= resource.MaxFactTextBytes {
		facts[name] = resource.StringFact(text)
	}
}

func podPlacement(object map[string]any, facts map[string]resource.FactValue) {
	spec, _ := object["spec"].(map[string]any)
	putText(facts, NodeName, spec["nodeName"])
	putText(facts, ServiceAccount, spec["serviceAccountName"])
	containers, _ := spec["containers"].([]any)
	metadata, _ := object["metadata"].(map[string]any)
	annotations, _ := metadata["annotations"].(map[string]any)
	named, _ := annotations[defaultContainerAnnotation].(string)
	var names []string
	if len(containers) <= resource.MaxFactListItems {
		names = make([]string, 0, len(containers))
	}
	for _, value := range containers {
		container, _ := value.(map[string]any)
		name, _ := container["name"].(string)
		// Only the name of a container is published of the annotation: any other text it holds is no fact.
		if name == named {
			putText(facts, DefaultContainer, name)
		}
		if names != nil && name != "" && len(name) <= resource.MaxFactTextBytes {
			names = append(names, name)
		}
	}
	// A list is never cut: a cut list says a different thing.
	if len(names) > 0 && len(names) == len(containers) {
		facts[Containers] = resource.StringsFact(names)
	}
}

func servicePlacement(object map[string]any, facts map[string]resource.FactValue) {
	spec, _ := object["spec"].(map[string]any)
	putText(facts, ServiceType, spec["type"])
	putText(facts, ClusterIP, spec["clusterIP"])
}
