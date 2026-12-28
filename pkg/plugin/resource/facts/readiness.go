package facts

import resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

// ReadyCondition is what the Ready condition of a custom resource says, which the plugin's checks read for the kinds of readyKinds.
const ReadyCondition = "readyCondition"

// noReadiness is the status of an object that is not judged by its Ready condition.
const noReadiness = "none"

var readyField = resource.FactField{Name: ReadyCondition, Kind: resource.FactKindStringMap, Track: resource.FactTrackNone, Description: "The Ready condition: status (True, False, Unknown, or none for an object that is not judged by it), of False as since when and reason, and retrying where a failure is being retried. Without a status for an object that has not reported one, since it was made. Absent for one whose report cannot be read."}

// readyRule is how a kind tells that it fails.
type readyRule uint8

const (
	// notJudged is a kind that records what was done (a CertificateRequest, a HelmChart).
	notJudged readyRule = iota
	// byReady is a kind whose Ready condition says it all.
	byReady
	// bySource is a Flux source. Each retry makes Ready anew, with a new time; FetchFailed stands while the fetch fails.
	bySource
	// byHelmRelease is a Flux Helm release. status.failures counts the attempts that failed, and Released stands False while they are retried.
	byHelmRelease
	// byKustomization is a Flux kustomization. While it retries, Ready is Unknown and nothing says that it failed before.
	byKustomization
)

// readyKinds are the kinds of the groups whose checks read Ready, by API group. A check targets a group whole, since a kind a check names that a cluster does not
// serve is said to be not checked there: the other kinds of these groups are read as none.
var readyKinds = map[string]map[string]readyRule{
	"cert-manager.io":             {"certificates": byReady, "issuers": byReady, "clusterissuers": byReady},
	"external-secrets.io":         {"externalsecrets": byReady, "secretstores": byReady, "clustersecretstores": byReady},
	"helm.toolkit.fluxcd.io":      {"helmreleases": byHelmRelease},
	"kustomize.toolkit.fluxcd.io": {"kustomizations": byKustomization},
	"source.toolkit.fluxcd.io":    {"gitrepositories": bySource, "helmrepositories": bySource, "ocirepositories": bySource, "buckets": bySource},
}

// readiness puts how an object of one of those groups stands. One that is being deleted, is suspended or never reports (a Helm repository of an OCI registry) is
// not judged. One that has not reported is told apart by the time it was made: that is ordinary for a new one. A report that cannot be read puts no fact.
func readiness(rule readyRule, object, metadata map[string]any, facts map[string]resource.FactValue) {
	put := func(values map[string]string) { facts[ReadyCondition] = resource.StringMapFact(values) }
	notReported := func() {
		if made := text(metadata, "creationTimestamp"); made != "" {
			put(map[string]string{"since": made})
		}
	}
	spec, _ := object["spec"].(map[string]any)
	if rule == notJudged || metadata["deletionTimestamp"] != nil || spec["suspend"] == true || spec["type"] == "oci" {
		put(map[string]string{"status": noReadiness})
		return
	}
	status, _ := object["status"].(map[string]any)
	generation, _ := integer(metadata["generation"])
	// A condition of an earlier spec says nothing of this one.
	behind := func(condition map[string]any) bool {
		observed, ok := integer(condition["observedGeneration"])
		return ok && observed < generation
	}
	var ready, fetchFailed, released, reconciling map[string]any
	conditions, _ := status["conditions"].([]any)
	for _, value := range conditions {
		condition, _ := value.(map[string]any)
		switch condition["type"] {
		case "Ready":
			ready = condition
		case "FetchFailed":
			fetchFailed = condition
		case "Released":
			released = condition
		case "Reconciling":
			reconciling = condition
		}
	}
	if ready == nil {
		notReported()
		return
	}
	said, cause := text(ready, "status"), ready
	stale := behind(ready)
	if stale {
		// The controller has this spec still to judge, which is what it says itself once it starts.
		said = "Unknown"
	}
	retrying := false
	switch rule {
	case bySource:
		if said != "True" && fetchFailed["status"] == "True" && !behind(fetchFailed) {
			said, cause = "False", fetchFailed
		}
	case byHelmRelease:
		if failures, _ := integer(status["failures"]); said != "True" && !stale && failures > 0 {
			// One failure may be a moment's: it is left the five minutes, counted from the time that stands through the next try.
			retrying = failures > 1
			if released["status"] == "False" {
				cause = released
			} else if said != "False" {
				cause = nil
			}
			said = "False"
		}
	case byKustomization:
		revision := text(status, "lastAppliedRevision")
		applied := revision != ""
		// While it tries again, one that has not succeeded with what it holds is not known to be well: what was found of it stays. The revision it attempted
		// stands through a retry: the controller writes it once it has the source, before it builds and applies.
		if succeeded, ok := integer(status["observedGeneration"]); said == "Unknown" && (!applied || text(status, "lastAttemptedRevision") != revision || ok && succeeded < generation) {
			notReported()
			return
		}
		if said == "False" && reconciling["status"] == "True" && reconciling["reason"] == "ProgressingWithRetry" {
			// One that never applied anything counts from when it was made: a new one is left its five minutes, in which nothing tells a first attempt from a
			// retry, and its finding does not come and go with them.
			if made := text(metadata, "creationTimestamp"); !applied && made != "" {
				put(map[string]string{"status": said, "since": made, "reason": factText(text(ready, "reason"))})
				return
			}
			retrying = true
		}
	}
	switch since := text(cause, "lastTransitionTime"); {
	case said == "True" || said == "Unknown":
		put(map[string]string{"status": said})
	case said == "False" && (since != "" || retrying):
		reason := text(cause, "reason")
		if reason == "" {
			reason = "no reason given"
		}
		values := map[string]string{"status": said, "since": since, "reason": factText(reason)}
		if retrying {
			values["retrying"] = "true"
		}
		put(values)
	}
}
