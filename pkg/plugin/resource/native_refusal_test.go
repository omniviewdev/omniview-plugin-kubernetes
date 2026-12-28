package resource

import (
	"fmt"
	"net/http"
	"strings"
	"testing"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

// invalid is the API server's answer to an object it does not take, as kube-apiserver 1.34 words it.
func invalid(causes ...metav1.StatusCause) metav1.Status {
	said := make([]string, len(causes))
	for i, cause := range causes {
		said[i] = cause.Field + ": " + cause.Message
	}
	return metav1.Status{Code: http.StatusUnprocessableEntity, Reason: metav1.StatusReasonInvalid,
		Message: `Object "web" is invalid: ` + strings.Join(said, ", "), Details: &metav1.StatusDetails{Name: "web", Causes: causes}}
}

func cause(reason metav1.CauseType, field, message string) metav1.StatusCause {
	return metav1.StatusCause{Type: reason, Field: field, Message: message}
}

// A patch the cluster refuses as invalid says which of its own places were refused, and why in the plugin's few words.
// None of the cluster's text is sent, since it quotes the values.
func TestKubernetesRefusedPatchSaysWhichPlaceAndWhy(t *testing.T) {
	api := newWriteAPI("v1.34.0")
	h := startWrites(t, api)
	const secret = "sk-hunter2-hunter2"
	const (
		immutable  = "cannot be changed after creation"
		required   = "required"
		notAllowed = "not one of the allowed values"
		notValid   = "not valid"
		tooLong    = "too long or too many"
		duplicate  = "duplicate"
		policy     = "forbidden by a policy"
		frozen     = "cannot be changed while the object is marked immutable"
	)
	set := func(path ...string) resourcev2.FieldChange { return setChange(t, secret, path...) }
	statefulSetSpec := invalid(cause(metav1.CauseTypeForbidden, "spec",
		"Forbidden: updates to statefulset spec for fields other than 'replicas', 'ordinals', 'template', 'updateStrategy', 'revisionHistoryLimit', 'persistentVolumeClaimRetentionPolicy' and 'minReadySeconds' are forbidden"))
	for name, tc := range map[string]struct {
		typ, path, kind string
		refusal         metav1.Status
		patch           []resourcev2.FieldChange
		fields          map[string]string
	}{
		// The server fills clusterIPs from clusterIP and refuses the change there.
		"a service's cluster address": {serviceType, writeServices, "Service",
			invalid(cause(metav1.CauseTypeFieldValueInvalid, "spec.clusterIPs[0]", `Invalid value: ["`+secret+`"]: may not change once set`)),
			[]resourcev2.FieldChange{set("spec", "clusterIP"), set("spec", "type")},
			map[string]string{"/spec/clusterIP": immutable}},
		"a frozen config map": {configMapType, writeConfigMaps, "ConfigMap",
			invalid(cause(metav1.CauseTypeForbidden, "data", "Forbidden: field is immutable when `immutable` is set")),
			[]resourcev2.FieldChange{set("data", "password"), set("metadata", "labels", "a")},
			map[string]string{"/data/password": frozen}},
		"a selector": {deploymentType, writeDeployments, "Deployment",
			invalid(cause(metav1.CauseTypeFieldValueInvalid, "spec.selector", `Invalid value: {"matchLabels":{"a":"`+secret+`"}}: field is immutable`)),
			[]resourcev2.FieldChange{set("spec", "selector", "matchLabels", "a")},
			map[string]string{"/spec/selector/matchLabels/a": immutable}},
		// What is wrong inside a list is said of that place, not of the list.
		"fields inside a list set whole": {deploymentType, writeDeployments, "Deployment",
			invalid(
				cause(metav1.CauseTypeFieldValueRequired, "spec.template.spec.containers[1].image", "Required value"),
				cause(metav1.CauseTypeFieldValueNotSupported, "spec.template.spec.containers[0].imagePullPolicy", "Unsupported value"),
			),
			[]resourcev2.FieldChange{set("spec", "template", "spec", "containers"), set("spec", "replicas")},
			map[string]string{"/spec/template/spec/containers/1/image": required, "/spec/template/spec/containers/0/imagePullPolicy": notAllowed}},
		"a value that is not one of the enum": {deploymentType, writeDeployments, "Deployment",
			invalid(cause(metav1.CauseTypeFieldValueNotSupported, "spec.template.spec.restartPolicy", `Unsupported value: "`+secret+`": supported values: "Always"`)),
			[]resourcev2.FieldChange{set("spec", "template", "spec", "restartPolicy")},
			map[string]string{"/spec/template/spec/restartPolicy": notAllowed}},
		// A key with dots is one place, and a value that ends as the server's own words do says nothing of them.
		"a key with dots, and the other reasons": {deploymentType, writeDeployments, "Deployment",
			invalid(
				cause(metav1.CauseTypeFieldValueInvalid, "metadata.labels[app.kubernetes.io/name]", `Invalid value: "field is immutable": must match`),
				cause(metav1.CauseTypeTooLong, "metadata.annotations", "Too long: may not be more than 262144 bytes"),
				cause(metav1.CauseTypeFieldValueDuplicate, "spec.ports[1].name", `Duplicate value: "`+secret+`"`),
				cause("FieldValueUnheardOf", "spec.paused", secret),
			),
			[]resourcev2.FieldChange{set("metadata", "labels", "app.kubernetes.io/name"), set("metadata", "labels", "app"),
				set("metadata", "annotations", "note"), set("spec", "ports"), set("spec", "paused")},
			map[string]string{"/metadata/labels/app.kubernetes.io~1name": notValid, "/metadata/annotations/note": tooLong,
				"/spec/ports/1/name": duplicate, "/spec/paused": "refused"}},
		"a stateful set's spec": {statefulSetType, writeStatefulSets, "StatefulSet", statefulSetSpec,
			[]resourcev2.FieldChange{set("spec", "serviceName")},
			map[string]string{"/spec/serviceName": immutable}},
		// The server refuses the spec as a whole and the replicas may change: it does not say which of the two it means.
		"a stateful set's spec, two fields": {statefulSetType, writeStatefulSets, "StatefulSet", statefulSetSpec,
			[]resourcev2.FieldChange{set("spec", "replicas"), set("spec", "serviceName")},
			nil},
		"a forbidden field in other words, two fields": {deploymentType, writeDeployments, "Deployment",
			invalid(cause(metav1.CauseTypeForbidden, "spec", "Forbidden: may not be specified")),
			[]resourcev2.FieldChange{set("spec", "replicas"), set("spec", "paused")},
			nil},
		"the nearest cause of a place": {deploymentType, writeDeployments, "Deployment",
			invalid(
				cause(metav1.CauseTypeFieldValueRequired, "spec.template", "Required value"),
				cause(metav1.CauseTypeFieldValueNotSupported, "spec.template.spec.restartPolicy", "Unsupported value"),
			),
			[]resourcev2.FieldChange{set("spec", "template", "spec", "restartPolicy")},
			map[string]string{"/spec/template/spec/restartPolicy": notAllowed}},
		// The server refuses the labels as a whole: only the one its own check refuses is named.
		"one bad label of two": {deploymentType, writeDeployments, "Deployment",
			invalid(cause(metav1.CauseTypeFieldValueInvalid, "metadata.labels", `Invalid value: "a value": a valid label must be`)),
			[]resourcev2.FieldChange{set("metadata", "labels", "good"), setChange(t, "a value", "metadata", "labels", "bad")},
			map[string]string{"/metadata/labels/bad": notValid}},
		"one label": {deploymentType, writeDeployments, "Deployment",
			invalid(cause(metav1.CauseTypeFieldValueInvalid, "metadata.labels", `Invalid value: "a value": a valid label must be`)),
			[]resourcev2.FieldChange{set("metadata", "labels", "bad")},
			map[string]string{"/metadata/labels/bad": notValid}},
		"an invalid value above two fields": {deploymentType, writeDeployments, "Deployment",
			invalid(cause(metav1.CauseTypeFieldValueInvalid, "spec.strategy", "Invalid value")),
			[]resourcev2.FieldChange{set("spec", "strategy", "type"), set("spec", "strategy", "rollingUpdate")},
			nil},
		"too much above two fields": {deploymentType, writeDeployments, "Deployment",
			invalid(cause(metav1.CauseTypeTooLong, "metadata.annotations", "Too long: may not be more than 262144 bytes")),
			[]resourcev2.FieldChange{set("metadata", "annotations", "a"), set("metadata", "annotations", "b")},
			map[string]string{"/metadata/annotations/a": tooLong, "/metadata/annotations/b": tooLong}},
		"a webhook's denial": {deploymentType, writeDeployments, "Deployment",
			metav1.Status{Code: http.StatusForbidden, Reason: metav1.StatusReasonForbidden, Message: `admission webhook "guard.example.com" denied the request: ` + secret},
			[]resourcev2.FieldChange{set("spec", "replicas"), set("spec", "paused")},
			map[string]string{"/spec/replicas": policy, "/spec/paused": policy}},
		"an admission policy's denial": {configMapType, writeConfigMaps, "ConfigMap",
			metav1.Status{Code: http.StatusUnprocessableEntity, Reason: metav1.StatusReasonInvalid,
				Message: `configmaps "web" is forbidden: ValidatingAdmissionPolicy 'no-cm' with binding 'no-cm' denied request: ` + secret,
				Details: &metav1.StatusDetails{Causes: []metav1.StatusCause{{Message: secret}}}},
			[]resourcev2.FieldChange{set("data", "key")},
			map[string]string{"/data/key": policy}},
	} {
		t.Run(name, func(t *testing.T) {
			path := tc.path + "/web"
			version := "v1"
			if strings.HasPrefix(tc.typ, "k8s:apps/") {
				version = "apps/v1"
			}
			api.put(t, path, version, tc.kind, map[string]any{})
			api.mu.Lock()
			api.refuse[path] = tc.refusal
			api.mu.Unlock()
			for _, dryRun := range []bool{true, false} {
				request := h.patch(tc.typ, "web", tc.patch...)
				request.DryRun = dryRun
				write := h.client.MutatePatch
				if dryRun {
					write = h.client.MutateDryRun
				}
				_, err := write(h.ctx, request)
				var typed *resourcev2.ResourceOperationError
				require.ErrorAs(t, err, &typed)
				require.Equal(t, "INVALID_REQUEST", typed.Code)
				require.Equal(t, tc.fields, typed.Fields)
				require.NotContains(t, fmt.Sprintf("%v %s %v", err, typed.Message, typed.Fields), secret)
			}
		})
	}
}

// A refusal that names no place of the patch, or is no refusal of the object, sends no map.
func TestKubernetesRefusalThatNamesNoPlaceSendsNoFields(t *testing.T) {
	api := newWriteAPI("v1.34.0")
	h := startWrites(t, api)
	path := writeDeployments + "/web"
	api.put(t, path, "apps/v1", "Deployment", deploymentMembers())
	for name, tc := range map[string]struct {
		refusal metav1.Status
		code    string
	}{
		"another field":    {invalid(cause(metav1.CauseTypeFieldValueInvalid, "spec.selector", "field is immutable")), "INVALID_REQUEST"},
		"no causes":        {metav1.Status{Code: http.StatusBadRequest, Reason: metav1.StatusReasonBadRequest, Message: "unknown field"}, "INVALID_REQUEST"},
		"the access rules": {metav1.Status{Code: http.StatusForbidden, Reason: metav1.StatusReasonForbidden, Message: `deployments.apps "web" is forbidden: User "u" cannot update`}, "FORBIDDEN"},
	} {
		t.Run(name, func(t *testing.T) {
			api.mu.Lock()
			api.refuse[path] = tc.refusal
			api.mu.Unlock()
			_, err := h.client.MutatePatch(h.ctx, h.patch(deploymentType, "web", setChange(t, int64(5), "spec", "replicas")))
			var typed *resourcev2.ResourceOperationError
			require.ErrorAs(t, err, &typed)
			require.Equal(t, tc.code, typed.Code)
			require.Empty(t, typed.Fields)
		})
	}
}

// A patch that one rule refuses is marked at its own place, and the sentence says the rule's words.
func TestKubernetesRefusedPatchSaysTheRulesWords(t *testing.T) {
	status := invalid(cause(metav1.CauseTypeFieldValueInvalid, "spec", `Invalid value: "object": max must be at least min`))
	status.Details.Group, status.Details.Kind = "probe.io", "Thing"

	err := nativeRefusal(&apierrors.StatusError{ErrStatus: status}, schema.GroupVersionResource{Group: "probe.io", Version: "v1", Resource: "things"}, []resourcev2.FieldChange{setChange(t, "9", "spec", "min")})

	var refused *resourcev2.ResourceOperationError
	require.ErrorAs(t, err, &refused)
	require.Equal(t, map[string]string{"/spec/min": "not valid"}, refused.Fields)
	require.Equal(t, "The cluster rejected the resource request: spec: max must be at least min.", refused.Message)
}
