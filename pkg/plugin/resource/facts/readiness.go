package facts

import resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

// ReadyCondition is what the Ready condition of a custom resource says, which the plugin's checks read for the kinds of readyKinds.
const ReadyCondition = "readyCondition"

// noReadiness is the status of an object that is not judged by its Ready condition.
const noReadiness = "none"

var readyField = resource.FactField{Name: ReadyCondition, Kind: resource.FactKindStringMap, Track: resource.FactTrackNone, Description: "The Ready condition: status (True, False, Unknown, or none for an object that is not judged by it), and of False as since when and reason. Absent for an object that has not reported one."}

// readyKinds are the kinds judged by their Ready condition, by API group. A check targets a group whole, since a kind a check names that a cluster does not serve is
// said to be not checked there: the other kinds of these groups, which record what was done (a CertificateRequest, a HelmChart), are read as none.
var readyKinds = map[string]map[string]bool{
	"cert-manager.io":             {"certificates": true, "issuers": true, "clusterissuers": true},
	"external-secrets.io":         {"externalsecrets": true, "secretstores": true, "clustersecretstores": true},
	"helm.toolkit.fluxcd.io":      {"helmreleases": true},
	"kustomize.toolkit.fluxcd.io": {"kustomizations": true},
	"source.toolkit.fluxcd.io":    {"gitrepositories": true, "helmrepositories": true, "ocirepositories": true, "buckets": true},
}

// readiness puts the Ready condition of an object of one of those groups. One that is being deleted, is suspended or never reports (a Helm repository of an OCI
// registry) is not judged. One that has not reported the condition has no fact: whether it is ready is not known.
func readiness(judged bool, object, metadata map[string]any, facts map[string]resource.FactValue) {
	put := func(values map[string]string) { facts[ReadyCondition] = resource.StringMapFact(values) }
	spec, _ := object["spec"].(map[string]any)
	if !judged || metadata["deletionTimestamp"] != nil || spec["suspend"] == true || spec["type"] == "oci" {
		put(map[string]string{"status": noReadiness})
		return
	}
	status, _ := object["status"].(map[string]any)
	conditions, _ := status["conditions"].([]any)
	for _, value := range conditions {
		condition, _ := value.(map[string]any)
		if condition["type"] != "Ready" {
			continue
		}
		switch said, since := text(condition, "status"), text(condition, "lastTransitionTime"); {
		case said == "True" || said == "Unknown":
			put(map[string]string{"status": said})
		case said == "False" && since != "":
			reason := text(condition, "reason")
			if reason == "" {
				reason = "no reason given"
			}
			put(map[string]string{"status": said, "since": since, "reason": factText(reason)})
		}
		return
	}
}
