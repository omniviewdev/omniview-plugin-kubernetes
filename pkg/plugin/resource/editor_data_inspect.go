package resource

import (
	"context"
	"encoding/json"
	"slices"
	"time"

	"github.com/omniview/kubernetes/pkg/certinfo"
	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/secretinfo"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"
	"go.uber.org/zap"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	kubejson "k8s.io/apimachinery/pkg/util/json"
	"k8s.io/utils/ptr"
)

// dataInspectAction describes what the keys of a ConfigMap or of a Secret hold, and says nothing that is secret. It is what the certificate viewer, the TLS card, the pull Secret card and the service account token card of the Overview read, and what the Data tab's
// "View certificate" asks. No read of the plugin sends a Secret's value (`resourcers/projection.go`), and this action is the one that reads one to say what it is: it answers the PUBLIC half of what is there and drops the rest.
//
// What it answers (`certinfo`, `secretinfo`):
//   - Certificates, certificate requests and public keys: everything they say of themselves, with their PEM, so that a person can read and save them; and how the certificates of one key fit together as a chain (nothing is said of trust).
//   - A private key: what kind it is, its size, whether a passphrase protects it, and which certificate it belongs to; never a byte of it, in any encoding, and never the words of an error about it.
//   - A pull Secret: which registries it has credentials for and as whom; never a password, an `auth` value or a token.
//   - A service account token Secret: who the token is for and when it ends, from its claims; never the token or its signature.
//
// What it holds to, as the reveal does (`editor_secret_value.go`):
//   - It reads the object from the API server each time (a point read of the person's own, never the informer cache) and keeps nothing. It is declared for one object, and the object must be the incarnation the person was shown (a Secret deleted and made again under its name is
//     another Secret).
//   - It takes no input: what it describes is everything the object's keys hold.
//   - Every error has the fixed text of its class (`editorSafeError`), so that what the API server said, which may carry anything, never reaches a person's page or a log; a 401 is UNAUTHORIZED, as for the reveal.
//   - The trail of a call is ids and an outcome, never a key's name or a value.
//   - It is not offered to agents (it is a hidden protocol, and says so) and needs no confirmation: what it hands out is what a certificate's holder gives to anyone who connects.
//
// It follows the object it is declared for (`Follows.Self`): a read binding of the host runs it again when the object has a new revision, so a certificate that is rotated in the cluster is the
// one an open viewer shows. The summary of a TLS Secret's certificate on its Overview is not read through this action: it is the facts of the record (`facts/certificate.go`), and this action is
// read for the viewer, for the Data tab and for the Overview cards of the other keys it describes (a pull Secret, a service account token, a ConfigMap that holds a bundle).
const dataInspectAction = "kubernetes.data-inspect.v1"

const (
	// dataInspectMaxKeys is how many keys of an object are looked into. An object holds at most 1 MiB.
	dataInspectMaxKeys = 256
	// dataInspectSpan names the span of a call.
	dataInspectSpan = "kubernetes.data.inspect"
)

func dataInspectDescriptor() sdkaction.Descriptor {
	return sdkaction.Descriptor{
		ID:           dataInspectAction,
		Label:        "Describe what the keys hold",
		Description:  "Describes what the keys of this ConfigMap or Secret hold that is public. It reads certificates and their chain, certificate requests, public keys, what kind of private key a key holds (never the key), the registries of a pull Secret (never a password) and the claims of a service account token (never the token).",
		Icon:         "shield-check",
		Group:        "inspection",
		Order:        80,
		Scope:        sdkaction.ScopeInstance,
		Effect:       sdkaction.EffectRead,
		Hidden:       true,
		Presentation: &sdkaction.Presentation{Agent: ptr.To(false)},
		Idempotent:   true,
		Follows:      &sdkaction.Follows{Self: true},
		ParamsSchema: &sdkaction.Schema{AdditionalProperties: ptr.To(false)},
		OutputSchema: &sdkaction.Schema{
			Properties: map[string]sdkaction.SchemaProperty{
				"resourceVersion": {Type: sdkaction.SchemaString, Description: "The version of the object that was read."},
				"type":            {Type: sdkaction.SchemaString, Description: "The type of a Secret; absent for a ConfigMap."},
				"sources":         {Type: sdkaction.SchemaArray, Description: "The keys that hold certificates, requests or keys: each with its name, its size and what it holds."},
				"omittedKeys":     {Type: sdkaction.SchemaInteger, Description: "How many keys were not looked into, beyond the limit."},
				"pullSecret":      {Type: sdkaction.SchemaObject, Description: "The registries of a pull Secret."},
				"token":           {Type: sdkaction.SchemaObject, Description: "The claims of a service account token Secret."},
			},
			Required:             []string{"resourceVersion", "sources"},
			AdditionalProperties: ptr.To(false),
		},
	}
}

// dataInspectDescriptors is the action for a type that has it: the objects that hold keys, when the connection may read one.
func dataInspectDescriptors(binding nativeType) []sdkaction.Descriptor {
	if !verbSliceContains(binding.API.Verbs, "get") {
		return nil
	}
	return []sdkaction.Descriptor{dataInspectDescriptor()}
}

// dataInspection is the answer. Its JSON is what the page reads (`ui/src/certs/model.ts`).
type dataInspection struct {
	ResourceVersion string                 `json:"resourceVersion"`
	Type            string                 `json:"type,omitempty"`
	Sources         []certinfo.Inspected   `json:"sources"`
	OmittedKeys     int                    `json:"omittedKeys,omitempty"`
	PullSecret      *secretinfo.PullSecret `json:"pullSecret,omitempty"`
	Token           *secretinfo.Token      `json:"token,omitempty"`
}

// dataObject is what is read of an object: its identity, its version, its type and its keys' bytes.
type dataObject struct {
	uid             string
	resourceVersion string
	secretType      string
	data            map[string][]byte
}

// dataInspect reads the object and describes its keys. It runs after `editorAction` has admitted the call: the action is declared for this type, the client exists and the target is one object of one namespace.
func dataInspect(ctx context.Context, client *clients.ClientSet, binding nativeType, request resourcev2.ActionRequest, namespace string) (result resourcev2.Value, err error) {
	name := request.Reference.Address.ID
	ctx, call := startDataInspect(ctx, request.Route.Connection, binding.Descriptor.Type, namespace, name)
	defer func() { call.end(err) }()

	if name == "" {
		return result, resourcev2.NewError("INVALID_REQUEST", "Inspect reads one object: it needs its name")
	}
	if request.Input.Kind != "map" || len(request.Input.Map) != 0 {
		return result, resourcev2.NewError("INVALID_REQUEST", "Inspect takes no parameters")
	}
	// The wire cannot require an incarnation, so the action does: an object deleted and made again under the same name is another object, and the page that shows the old one has not been shown the new one.
	if request.Reference.Incarnation == nil || *request.Reference.Incarnation == "" {
		return result, resourcev2.NewError("INVALID_REQUEST", "Inspect needs the incarnation of the object the person was shown")
	}

	object, err := readDataObject(ctx, client, binding.Descriptor.Type, namespace, name)
	if err != nil {
		if apierrors.IsUnauthorized(err) {
			return result, resourcev2.NewError("UNAUTHORIZED", "The cluster could not authenticate the request")
		}
		return result, err
	}
	if object.uid != *request.Reference.Incarnation {
		return result, resourcev2.NewError("CONFLICT", "The object changed")
	}
	return inspectionValue(inspectData(object))
}

// readDataObject is a point read of the object from the API server, as the person's own client does it.
func readDataObject(ctx context.Context, client *clients.ClientSet, resourceType, namespace, name string) (dataObject, error) {
	if resourceType == configMapsType {
		configMap, err := client.KubeClient.CoreV1().ConfigMaps(namespace).Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			return dataObject{}, err
		}
		data := make(map[string][]byte, len(configMap.Data)+len(configMap.BinaryData))
		for key, value := range configMap.Data {
			data[key] = []byte(value)
		}
		for key, value := range configMap.BinaryData {
			data[key] = value
		}
		return dataObject{uid: string(configMap.UID), resourceVersion: configMap.ResourceVersion, data: data}, nil
	}
	secret, err := client.KubeClient.CoreV1().Secrets(namespace).Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		return dataObject{}, err
	}
	return dataObject{uid: string(secret.UID), resourceVersion: secret.ResourceVersion, secretType: string(secret.Type), data: secret.Data}, nil
}

// The keys a Secret type is made of, for the keys of a type that are expected even when they hold nothing readable: a TLS Secret without its certificate is something to say.
var expectedKeys = map[string][]string{
	string(corev1.SecretTypeTLS):                 {corev1.TLSCertKey, corev1.TLSPrivateKeyKey},
	string(corev1.SecretTypeServiceAccountToken): {corev1.ServiceAccountRootCAKey},
}

// keysOfAnotherKind are the keys whose value is a credential of another sort and no certificate: they are read by their own parser and never looked into for certificates.
var keysOfAnotherKind = map[string]bool{corev1.DockerConfigJsonKey: true, corev1.DockerConfigKey: true, corev1.ServiceAccountTokenKey: true}

// inspectData describes the keys of an object, in the order of their names.
func inspectData(object dataObject) dataInspection {
	answer := dataInspection{ResourceVersion: object.resourceVersion, Type: object.secretType, Sources: []certinfo.Inspected{}}
	keys := make([]string, 0, len(object.data))
	for key := range object.data {
		if !keysOfAnotherKind[key] {
			keys = append(keys, key)
		}
	}
	slices.Sort(keys)
	if len(keys) > dataInspectMaxKeys {
		answer.OmittedKeys = len(keys) - dataInspectMaxKeys
		keys = keys[:dataInspectMaxKeys]
	}

	expected := expectedKeys[object.secretType]
	sources := make([]certinfo.Source, 0, len(keys))
	for _, key := range keys {
		sources = append(sources, certinfo.Source{Key: key, Data: object.data[key]})
	}
	for _, inspected := range certinfo.Inspect(sources) {
		bundle := inspected.Bundle
		if len(bundle.Blocks) == 0 && bundle.Skipped == 0 && len(bundle.Notes) == 0 && !slices.Contains(expected, inspected.Key) {
			continue
		}
		answer.Sources = append(answer.Sources, inspected)
	}

	switch object.secretType {
	case string(corev1.SecretTypeDockerConfigJson):
		pull := secretinfo.ParsePullSecret(object.data[corev1.DockerConfigJsonKey], false)
		answer.PullSecret = &pull
	case string(corev1.SecretTypeDockercfg):
		pull := secretinfo.ParsePullSecret(object.data[corev1.DockerConfigKey], true)
		answer.PullSecret = &pull
	case string(corev1.SecretTypeServiceAccountToken):
		token := secretinfo.ParseServiceAccountToken(object.data[corev1.ServiceAccountTokenKey])
		answer.Token = &token
	}
	return answer
}

// inspectionValue is the answer as the SDK's value: its JSON, read with the decoder that keeps 64 bit integers whole.
func inspectionValue(answer dataInspection) (resourcev2.Value, error) {
	encoded, err := json.Marshal(answer)
	if err != nil {
		return resourcev2.Value{}, err
	}
	var native map[string]any
	if err = kubejson.Unmarshal(encoded, &native); err != nil || native == nil {
		return resourcev2.Value{}, resourcev2.NewError("UNAVAILABLE", "Invalid answer")
	}
	return resourcev2.ValueFromNative(native)
}

// dataInspectCall is the trail of one call: the connection and the object it asked for, how long it took and how it ended. It holds no key, no value and no text of an error.
type dataInspectCall struct {
	span      trace.Span
	startedAt time.Time
	fields    []any
}

func startDataInspect(ctx context.Context, connection, resourceType, namespace, id string) (context.Context, *dataInspectCall) {
	ctx, span := diag.Tracer().Start(ctx, dataInspectSpan)
	span.SetAttributes(attribute.String("resource.type", resourceType))
	return ctx, &dataInspectCall{
		span:      span,
		startedAt: time.Now(),
		fields:    []any{"connection", connection, "resource_type", resourceType, "namespace", namespace, "resource_id", id},
	}
}

// end closes the span with the class of the outcome and writes the one line a call leaves. It is at the debug level: what the call reads is public, and a page that follows the object makes it for every change of it.
func (c *dataInspectCall) end(err error) {
	elapsed := time.Since(c.startedAt)
	c.span.SetAttributes(attribute.Int64("duration_ms", elapsed.Milliseconds()))
	class := diag.EndSpan(c.span, err, false)
	zap.S().Named("native").Debugw("kubernetes data inspected", append(append(c.fields, "duration_ms", elapsed.Milliseconds()), class.LogFields()...)...)
}
