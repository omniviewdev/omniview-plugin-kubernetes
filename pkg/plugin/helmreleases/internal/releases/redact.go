package releases

import (
	"encoding/json"
	"errors"
	"regexp"
	"strconv"
	"strings"

	"sigs.k8s.io/yaml"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// maxNested is how deep the names of values are told.
const maxNested = 64

// Helm writes this comment above every document that it renders.
var sourceComment = regexp.MustCompile(`(?m)^# Source: [A-Za-z0-9][A-Za-z0-9._/-]{0,1000}$`)

// Redact answers a stored record in the shape that Helm gives it, masked by the rules of package manifests. The
// templates, files and default values of the chart are left out.
func Redact(body []byte) (map[string]any, error) {
	var stored struct {
		Name, Namespace, Manifest string
		Version                   int
		Info                      struct {
			Status, Description, Notes string
			FirstDeployed              stamp `json:"first_deployed"`
			LastDeployed               stamp `json:"last_deployed"`
			Deleted                    stamp
		}
		Chart struct {
			Metadata struct {
				Name, Version, AppVersion, Description, Type, KubeVersion, APIVersion string
				Deprecated                                                            bool
			}
		}
		Config map[string]any
		Hooks  []struct {
			Name, Kind, Path, Manifest string
			Events                     []string
			Weight                     int
			DeletePolicies             []string `json:"delete_policies"`
			LastRun                    struct {
				StartedAt   stamp `json:"started_at"`
				CompletedAt stamp `json:"completed_at"`
				Phase       string
			} `json:"last_run"`
		}
	}
	if json.Unmarshal(body, &stored) != nil {
		return nil, errors.New("the release could not be read")
	}
	texts := []string{stored.Manifest}
	for _, hook := range stored.Hooks {
		texts = append(texts, hook.Manifest)
	}
	rendered := RedactManifests(texts...)
	noted, _ := notes(manifests.Clip(stored.Info.Notes, maxNotes), body)
	hooks := make([]any, len(stored.Hooks))
	for i, hook := range stored.Hooks {
		hooks[i] = map[string]any{
			"name": hook.Name, "kind": hook.Kind, "path": hook.Path, "weight": hook.Weight, "events": manifests.List(hook.Events), "delete_policies": manifests.List(hook.DeletePolicies),
			"manifest": rendered[i+1], "last_run": map[string]any{"started_at": hook.LastRun.StartedAt.String(), "completed_at": hook.LastRun.CompletedAt.String(), "phase": hook.LastRun.Phase},
		}
	}
	chart := stored.Chart.Metadata
	out := map[string]any{
		"name": stored.Name, "namespace": stored.Namespace, "version": int64(stored.Version), "manifest": rendered[0], "hooks": hooks,
		"info": map[string]any{
			"status": stored.Info.Status, "description": sentence(stored.Info.Description, stored.Name), "notes": noted,
			"first_deployed": stored.Info.FirstDeployed.String(), "last_deployed": stored.Info.LastDeployed.String(), "deleted": stored.Info.Deleted.String(),
		},
		"chart": map[string]any{"metadata": map[string]any{
			"name": chart.Name, "version": chart.Version, "appVersion": chart.AppVersion, "description": manifests.Clip(chart.Description, maxDescription),
			"type": chart.Type, "kubeVersion": chart.KubeVersion, "apiVersion": chart.APIVersion, "deprecated": chart.Deprecated,
		}},
	}
	if len(stored.Config) != 0 {
		out["config"] = RedactValues(stored.Config)
	}
	return out, nil
}

// RedactManifests answers rendered manifests of one release with the same documents. When a document of any
// of them could not be judged, no value of all of them is told.
func RedactManifests(texts ...string) []string {
	type document struct {
		source  string
		entries []manifests.Entry
	}
	var documents manifests.Parser
	var m manifests.Masker
	read := make([][]document, len(texts))
	for i, text := range texts {
		large, cut := manifests.Split(text, func(body []byte) {
			found, skipped, refused := documents.Read(body)
			m.Closed = m.Closed || skipped != 0 || refused
			if len(found) != 0 {
				read[i] = append(read[i], document{string(sourceComment.Find(body)), found})
			}
		})
		m.Closed = m.Closed || large != 0 || cut
	}
	out := make([]string, len(texts))
	for i := range read {
		var text strings.Builder
		for _, d := range read[i] {
			for _, e := range d.entries {
				hidden := 0
				body, err := yaml.Marshal(m.Mask(e.Object, e.Fields, &hidden))
				if err != nil {
					body = []byte(manifests.HiddenText + "\n")
				}
				text.WriteString("---\n")
				if d.source != "" {
					text.WriteString(d.source + "\n")
				}
				text.Write(body)
			}
		}
		out[i] = text.String()
	}
	return out
}

// RedactValues answers which values are set, and none of them.
func RedactValues(values map[string]any) map[string]any { return redactValues(values, 0) }

func redactValues(values map[string]any, depth int) map[string]any {
	out := make(map[string]any, len(values))
	unnamed := 0
	for _, name := range manifests.SortedNames(values) {
		label := name
		if !valueTold(name, depth) {
			unnamed++
			label = "<hidden name " + strconv.Itoa(unnamed) + ">"
		}
		if group, ok := values[name].(map[string]any); ok && depth < maxNested {
			out[label] = redactValues(group, depth+1)
		} else {
			out[label] = manifests.HiddenText
		}
	}
	return out
}

// valueTold answers whether the name of a supplied value is told. Names below the top can come from a
// person: see valueName.
func valueTold(name string, depth int) bool {
	return manifests.Tellable(name) && (depth == 0 && valueName.MatchString(name) || valueNames[name])
}

// valueNames mean the same in almost every chart. The name of a supplied value below the top is
// told only when it is one of them, because a person can choose it: see valueName.
var valueNames = make(map[string]bool)

func init() {
	for name := range strings.FieldsSeq("replicaCount replicas minReplicas maxReplicas port targetPort containerPort servicePort nodePort enabled create cpu memory " +
		"ephemeral-storage storage size image tag repository registry pullPolicy imagePullPolicy type resources limits requests service ingress autoscaling " +
		"persistence serviceAccount podSecurityContext securityContext nodeSelector tolerations affinity livenessProbe readinessProbe startupProbe env extraEnv " +
		"annotations podAnnotations labels podLabels host hosts path className global metrics serviceMonitor config primary controller server web worker") {
		valueNames[name] = true
	}
}
