package manifests

import (
	"cmp"
	"encoding/json"
	"fmt"
	"hash/maphash"
	"math/bits"
	"slices"
	"strconv"
	"strings"

	"k8s.io/apimachinery/pkg/api/resource"
)

// Print is a Pod template as one hash of its values, each with its path. Two templates that are the same to Kubernetes
// have the same one, and it holds no value: a template can have a password in it. Zero: there is none.
type Print uint64

var printSeed = maphash.MakeSeed()

// maxPrint bounds the values of one template. A larger one has no Print.
const maxPrint = 4000

// StoredTemplate is the Pod template that one stored revision has for an object. Without a Print nobody knows it.
type StoredTemplate struct {
	Revision int
	Print    Print
}

// filled is what Kubernetes writes into a template where it states nothing, by path. A `*` is the place in a list. Both
// sides leave these out, so a template that states one is the same as one that does not. Whatever else only the live
// template has was put there by somebody.
var filled = func() map[string]string {
	out := map[string]string{
		"spec.restartPolicy": "Always", "spec.dnsPolicy": "ClusterFirst", "spec.schedulerName": "default-scheduler",
		"spec.terminationGracePeriodSeconds": "30", "spec.enableServiceLinks": "true",
		"spec.volumes.*.secret.defaultMode": "420", "spec.volumes.*.configMap.defaultMode": "420",
		"spec.volumes.*.downwardAPI.defaultMode": "420", "spec.volumes.*.projected.defaultMode": "420",
		"spec.volumes.*.downwardAPI.items.*.fieldRef.apiVersion":                     "v1",
		"spec.volumes.*.projected.sources.*.downwardAPI.items.*.fieldRef.apiVersion": "v1",
		"spec.volumes.*.projected.sources.*.serviceAccountToken.expirationSeconds":   "3600",
		"spec.volumes.*.ephemeral.volumeClaimTemplate.spec.volumeMode":               "Filesystem",
	}
	for _, list := range []string{"spec.containers.*.", "spec.initContainers.*."} {
		out[list+"terminationMessagePath"], out[list+"terminationMessagePolicy"] = "/dev/termination-log", "File"
		out[list+"ports.*.protocol"], out[list+"env.*.valueFrom.fieldRef.apiVersion"] = "TCP", "v1"
		for _, probe := range []string{"livenessProbe.", "readinessProbe.", "startupProbe."} {
			out[list+probe+"timeoutSeconds"], out[list+probe+"periodSeconds"] = "1", "10"
			out[list+probe+"successThreshold"], out[list+probe+"failureThreshold"] = "1", "3"
			out[list+probe+"httpGet.scheme"], out[list+probe+"httpGet.path"] = "HTTP", "/"
		}
		for _, hook := range []string{"lifecycle.postStart.", "lifecycle.preStop."} {
			out[list+hook+"httpGet.scheme"], out[list+hook+"httpGet.path"] = "HTTP", "/"
		}
	}
	return out
}()

// unset are the fields that Kubernetes does not store when they are zero or false. It stores that of every other one.
var unset = map[string]bool{
	"hostNetwork": true, "hostPID": true, "hostIPC": true, "stdin": true, "stdinOnce": true, "tty": true, "readOnly": true, "initialDelaySeconds": true, "hostPort": true,
}

// added are the marks that Kubernetes puts on the Pods of a workload, and the one of a restart: the Pods of before and
// after it are made from the same template of the release.
var added = map[string]bool{
	"metadata.labels.pod-template-hash": true, "metadata.labels.controller-uid": true, "metadata.labels.job-name": true,
	"metadata.labels.batch.kubernetes.io/controller-uid": true, "metadata.labels.batch.kubernetes.io/job-name": true,
	"metadata.annotations.kubectl.kubernetes.io/restartedAt": true,
}

type printer struct {
	sum   uint64
	count int
	host  bool // the Pods have the network of their node
}

// printOf answers zero for what is no template.
func printOf(template map[string]any) Print {
	if len(template) == 0 {
		return 0
	}
	p := printer{host: fieldsAt(template, "spec")["hostNetwork"] == true}
	p.visit("", "", 1, template)
	if p.count == 0 || p.count > maxPrint {
		return 0
	}
	return Print(max(p.sum, 1))
}

func (p *printer) add(path uint64, value string) {
	// The order of the members of a map is another one each time, so the values are summed.
	p.sum += bits.RotateLeft64(step(path, value)*0x9e3779b97f4a7c15, 31) * 0xbf58476d1ce4e5b9
	p.count++
}

// step goes from a path to one of its members, or to its value.
func step(path uint64, name string) uint64 {
	return bits.RotateLeft64(path*0x9e3779b97f4a7c15, 29) ^ maphash.String(printSeed, name)
}

// visit goes through a value. path is as `filled` writes it, and at names the place itself.
func (p *printer) visit(path, name string, at uint64, value any) {
	if p.count > maxPrint {
		return
	}
	switch v := value.(type) {
	case map[string]any:
		for name, member := range v {
			switch {
			case path == "spec" && name == "serviceAccount":
				// The old name of the next one. Kubernetes writes both.
				if _, ok := v["serviceAccountName"]; ok {
					continue
				}
				name = "serviceAccountName"
			case name == "imagePullPolicy" && scalar(member) == pullPolicy(textAt(v, "image")):
				continue
			case name == "hostPort" && p.host && scalar(member) == scalar(v["containerPort"]):
				continue
			}
			p.visit(strings.TrimPrefix(path+"."+name, "."), name, step(at, name), member)
		}
	case []any:
		if len(v) != 0 {
			p.add(at, "of "+strconv.Itoa(len(v)))
		}
		for i, member := range v {
			p.visit(path+".*", "", step(at, strconv.Itoa(i)), member)
		}
	case nil:
	default:
		text := scalar(v)
		_, written := v.(string)
		if text == "" || added[path] || filled[path] == text || !written && unset[name] && (text == "0" || text == "false") {
			return
		}
		switch {
		case strings.Contains(path, ".resources.limits.") || strings.Contains(path, ".resources.requests.") || name == "divisor" || name == "sizeLimit":
			// Kubernetes stores the amount `1000m` as `1`, and the divisor that nobody stated as `0`.
			if amount, err := resource.ParseQuantity(text); err == nil {
				if text = amount.String(); name == "divisor" && text == "0" {
					return
				}
			}
			written = true
		}
		// The text "80" is not the number.
		if written {
			text = "=" + text
		}
		p.add(at, text)
	}
}

// pullPolicy is what Kubernetes takes for an image without one.
func pullPolicy(image string) string {
	name := image[strings.LastIndex(image, "/")+1:]
	if name, digest, pinned := strings.Cut(name, "@"); pinned && digest != "" && !strings.HasSuffix(name, ":latest") {
		return "IfNotPresent"
	}
	name, _, _ = strings.Cut(name, "@")
	if _, tag, _ := strings.Cut(name, ":"); cmp.Or(tag, "latest") == "latest" {
		return "Always"
	}
	return "IfNotPresent"
}

func scalar(value any) string {
	switch v := value.(type) {
	case nil:
		return ""
	case string:
		return v
	case json.Number:
		return v.String()
	case int64:
		return strconv.FormatInt(v, 10)
	case bool:
		return strconv.FormatBool(v)
	case float64:
		return strconv.FormatFloat(v, 'g', -1, 64)
	}
	return fmt.Sprint(value)
}

// revisionOf answers the one stored revision that has the template of a live object, or zero. Where two of them have it,
// or one that is newer could not be read, nobody can say which one it is. stored is newest first.
func revisionOf(live Print, stored []StoredTemplate) (revision int) {
	if live == 0 {
		return 0
	}
	for i, s := range stored {
		missing := s.Print == 0 || i > 0 && s.Revision != stored[i-1].Revision-1
		switch {
		case missing && revision == 0:
			return 0
		case s.Print != live:
		case revision != 0:
			return 0
		default:
			revision = s.Revision
		}
	}
	return revision
}

// templateOf answers the Pod template of a workload in its fields.
func templateOf(fields map[string]any) map[string]any { return fieldsAt(fields, "spec", "template") }

// servedOnce says that the template that a workload has now was once fully available, by the record that Kubernetes keeps of
// it. A DaemonSet has none, and neither has a workload whose status is of another generation.
func (o *LiveObject) servedOnce(fields map[string]any) bool {
	status := fieldsAt(fields, "status")
	if numberAt(status, "observedGeneration") != numberAt(fields, "metadata", "generation") {
		return false
	}
	switch o.served.Kind {
	case deploymentKind:
		return slices.ContainsFunc(listAt(status, "conditions"), func(value any) bool {
			condition, _ := value.(map[string]any)
			return textAt(condition, "type") == "Progressing" && textAt(condition, "reason") == "NewReplicaSetAvailable"
		})
	case statefulKind:
		current := textAt(status, "currentRevision")
		return current != "" && current == textAt(status, "updateRevision")
	}
	return false
}

// even says that every Pod of a workload is of the template that it has now. A Deployment says it by its ReplicaSets.
func (o *LiveObject) even(fields map[string]any) bool {
	status, now := fieldsAt(fields, "status"), numberAt(fields, "metadata", "generation")
	switch o.served.Kind {
	case jobKind: // Its template never changes.
		return true
	case statefulKind:
		current := textAt(status, "currentRevision")
		return numberAt(status, "observedGeneration") == now && current != "" && current == textAt(status, "updateRevision")
	case daemonSetKind:
		wanted := numberAt(status, "desiredNumberScheduled")
		return numberAt(status, "observedGeneration") == now && wanted == numberAt(status, "updatedNumberScheduled") && wanted == numberAt(status, "currentNumberScheduled")
	}
	return false
}
