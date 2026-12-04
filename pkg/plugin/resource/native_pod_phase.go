package resource

import (
	"encoding/json"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

const nativePodPhaseRepresentationID = "kubernetes.pod-phase.v1"

var (
	nativePodPhaseGVR            = schema.GroupVersionResource{Version: "v1", Resource: "pods"}
	nativePodPhaseRepresentation = resourcev2.Representation{ID: nativePodPhaseRepresentationID, Revision: nativePodPhaseRepresentationID}
	// This is the schema of our representation, not a weaker validation mode
	// for Kubernetes Pod bodies. The facet vocabulary permits those exact
	// buckets; newer strings, null, and absence remain distinguishable.
	nativePodPhaseDocument = json.RawMessage(`{
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "status": {
      "type": ["object", "null"],
      "additionalProperties": false,
      "properties": {
        "phase": {
          "type": ["string", "null"],
          "x-omniview-facet-values": ["Pending", "Running", "Succeeded", "Failed", "Unknown"]
        }
      }
    }
  }
}`)
)

func nativePodPhaseServed(gvr schema.GroupVersionResource, api metav1.APIResource) bool {
	return gvr == nativePodPhaseGVR && api.Namespaced && verbSliceContains(api.Verbs, "list")
}

func nativePodPhaseSchema() resourcev2.SchemaBinding {
	return resourcev2.SchemaBinding{
		State: "available", Revision: new(nativePodPhaseRepresentationID),
		Dialect: resourcev2.DialectJSONSchema202012, Document: nativePodPhaseDocument,
	}
}

func nativePodPhaseSnapshotOnly() error {
	return resourcev2.NewError("UNSUPPORTED", "Pod Phase requires a finite snapshot of one selected namespace")
}

// The Kubernetes Pod List has no phase-only response format. Keep the
// original List verb and continuation but publish only the raw phase body.
// Name, namespace, UID and revision are carried in the record envelope.
func nativePodPhaseBody(object map[string]any) (resourcev2.Value, error) {
	body := resourcev2.Value{Kind: "map", Map: make(map[string]resourcev2.Value, 1)}
	status, ok := object["status"]
	if !ok {
		return body, nil
	}
	switch status := status.(type) {
	case nil:
		body.Map["status"] = resourcev2.Value{Kind: "null"}
	case map[string]any:
		projected := resourcev2.Value{Kind: "map", Map: make(map[string]resourcev2.Value, 1)}
		if phase, ok := status["phase"]; ok {
			switch phase := phase.(type) {
			case nil:
				projected.Map["phase"] = resourcev2.Value{Kind: "null"}
			case string:
				projected.Map["phase"] = resourcev2.Value{Kind: "string", String: phase}
			default:
				return resourcev2.Value{}, resourcev2.NewError("INVALID_REQUEST", "The API server returned an invalid Pod phase")
			}
		}
		body.Map["status"] = projected
	default:
		return resourcev2.Value{}, resourcev2.NewError("INVALID_REQUEST", "The API server returned an invalid Pod status")
	}
	return body, nil
}
