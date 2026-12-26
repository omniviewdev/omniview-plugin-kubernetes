package resource

import (
	"context"
	"encoding/base64"
	"time"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"
	"go.uber.org/zap"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/validation"
	"k8s.io/utils/ptr"
)

// secretValueAction is the one deliberate read of a Secret's value (SEC1, "Reveal"). No read of the plugin sends one: a list, a page, a Get, the result of a mutation and a live source all send each key's name and size.
// This action sends the value of ONE key of ONE Secret to the person who pressed Reveal, and the host answers it to the caller that asked and to nothing else (`callAction` in `ui/v2`: no query cache, no notification,
// no activity record).
//
// What it holds to:
//   - One key. The input is `{ key }` (and the `resourceVersion` the person was shown, below) and nothing else; the answer is `{ key, size, encoding, value }` for that key. The other keys of the Secret are read with it (the API serves a Secret whole) and leave with the call.
//   - Live. It is a point read of the API server for each call: not the informer cache a source fills, which holds Secrets whole, and not a copy of an earlier answer. Two presses are two reads.
//   - Only for the Secret the person was shown. The request must name its incarnation (the UID in the record the page read), and a Secret that is another incarnation (deleted and made again under its name) is refused. A request that
//     names none is refused before anything is read, because the wire cannot require it.
//   - Only for the version the person was shown, when it says which. The page shows a Secret's size at one version and the action reads the latest, so a value of a newer version could stand beside the size of an older one until the watch catches up; a
//     request may name the `resourceVersion` it was shown and is then refused for any other. A request that names none reads the latest.
//   - Errors that say nothing the Secret holds. Every refusal has a fixed text for its class (`editorSafeError`), so what the API server said, which may carry anything, never reaches a person's page or a log. A login that the cluster does not accept (a 401: an expired token) is UNAUTHORIZED, which the
//     host reads as a connection to sign in again, and not the FORBIDDEN that `editorSafeError` makes of it for the other actions: FORBIDDEN is a refusal of this Secret, and the page locks Reveal on every key of a Secret that was refused.
//   - A trail of ids and outcome. The span and the log line name the connection, the Secret and how the call ended; never a value, the key that was asked for or the words of an error.
//   - Confirmation and no agent exposure. Revealing a credential is a sensitive read, not a change to the Secret.
const secretValueAction = "kubernetes.secret-value.v1"

// secretCopyAction is the same read for a value that goes to the clipboard and is not shown. The question of an action is one text, and who answers it later has to know what a yes does.
const secretCopyAction = "kubernetes.secret-copy.v1"

// secretValueEncoding is how the bytes of a value travel: a Secret's data is bytes, and bytes that are not text must arrive whole. The page decodes them, and shows what is text as text.
const secretValueEncoding = "base64"

func secretValueDescriptor() sdkaction.Descriptor {
	return sdkaction.Descriptor{
		ID:           secretValueAction,
		Label:        "Reveal value",
		Description:  "Reads the value of one key of this Secret. It hands out a credential: run it only for a person who asked to see that value.",
		Icon:         "eye",
		Group:        "access",
		Order:        60,
		Scope:        sdkaction.ScopeInstance,
		Effect:       sdkaction.EffectRead,
		Presentation: &sdkaction.Presentation{Agent: ptr.To(false)},
		Confirmation: &sdkaction.Confirmation{
			Title:   "Reveal {params.key} of Secret {params.namespace}/{name}?",
			Message: "One yes opens every key of this Secret. Values may be credentials; do not share them.",
			Label:   "Reveal Value",
		},
		ParamsSchema: &sdkaction.Schema{
			Properties: map[string]sdkaction.SchemaProperty{
				"key":             {Type: sdkaction.SchemaString, Description: "The key of the entry of the Secret's data to read."},
				"namespace":       {Type: sdkaction.SchemaString, Description: "The namespace of the Secret, for the question. Another one than that of the Secret is refused."},
				"resourceVersion": {Type: sdkaction.SchemaString, Description: "The version of the Secret the person was shown: the value is handed out only for it."},
			},
			Required: []string{"key", "namespace"},
		},
		OutputSchema: &sdkaction.Schema{
			Properties: map[string]sdkaction.SchemaProperty{
				"key":      {Type: sdkaction.SchemaString},
				"size":     {Type: sdkaction.SchemaInteger, Description: "The size of the value in bytes."},
				"encoding": {Type: sdkaction.SchemaString, Enum: []string{secretValueEncoding}},
				"value":    {Type: sdkaction.SchemaString, Description: "The bytes of the value, as the encoding says."},
			},
			Required: []string{"key", "size", "encoding", "value"},
		},
	}
}

func secretCopyDescriptor() sdkaction.Descriptor {
	d := secretValueDescriptor()
	d.ID, d.Label, d.Icon, d.Order = secretCopyAction, "Copy value", "copy", 70
	d.Hidden = true // A page asks for it, for the key that it shows.
	d.Confirmation = &sdkaction.Confirmation{
		Title:   "Copy {params.key} of Secret {params.namespace}/{name}?",
		Message: "The value goes to the clipboard, which other programs can read. One yes copies every key of this Secret.",
		Label:   "Copy Value",
	}
	return d
}

// secretValueInput is what a request asks for: the one key, the namespace that the question named, which has to be the one of the Secret, and the version of the Secret it was shown, which it may leave out. The key is a name the API accepts for a key of a Secret's data (it validates them with the same rule), and a version is a
// non-empty string. Any member besides these is refused, and so is anything that is not an object: a request is refused whole, and not read as far as it goes.
func secretValueInput(input resourcev2.Value, namespace string) (key, version string, err error) {
	invalid := resourcev2.NewError("INVALID_REQUEST", "Reveal reads one key of one Secret: the input is its key, its namespace and, optionally, the version it was shown")
	if input.Kind != "map" {
		return "", "", invalid
	}
	for member := range input.Map {
		if member != "key" && member != "namespace" && member != "resourceVersion" {
			return "", "", invalid
		}
	}
	if asked := input.Map["namespace"]; asked.Kind != "string" || asked.String != namespace {
		return "", "", invalid
	}
	named, ok := input.Map["key"]
	if !ok || named.Kind != "string" || len(validation.IsConfigMapKey(named.String)) != 0 {
		return "", "", invalid
	}
	if shown, given := input.Map["resourceVersion"]; given {
		if shown.Kind != "string" || shown.String == "" {
			return "", "", invalid
		}
		version = shown.String
	}
	return named.String, version, nil
}

// secretValue reads the one key. It runs after `editorAction` has admitted the call: the action is declared for this type, the client exists and the target is one object of one namespace.
func secretValue(ctx context.Context, client *clients.ClientSet, binding nativeType, request resourcev2.ActionRequest, namespace string) (result resourcev2.Value, err error) {
	name := request.Reference.Address.ID
	ctx, call := startSecretReveal(ctx, request.Route.Connection, binding.Descriptor.Type, namespace, name)
	defer func() { call.end(err) }()

	if name == "" {
		return result, resourcev2.NewError("INVALID_REQUEST", "Reveal reads one key of one Secret: it needs the Secret's name")
	}
	key, version, err := secretValueInput(request.Input, namespace)
	if err != nil {
		return result, err
	}
	// The wire cannot require an incarnation, so the action does: a Secret deleted and made again under the same name is another Secret, and the page that shows the old one has not been shown the new one.
	if request.Reference.Incarnation == nil || *request.Reference.Incarnation == "" {
		return result, resourcev2.NewError("INVALID_REQUEST", "Reveal needs the incarnation of the Secret the person was shown")
	}
	// A point read that no cache can answer: the API server's own, at the latest revision.
	secret, err := client.KubeClient.CoreV1().Secrets(namespace).Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		if apierrors.IsUnauthorized(err) {
			return result, resourcev2.NewError("UNAUTHORIZED", "The cluster could not authenticate the request")
		}
		return result, err
	}
	if string(secret.UID) != *request.Reference.Incarnation || (version != "" && secret.ResourceVersion != version) {
		return result, resourcev2.NewError("CONFLICT", "Secret changed")
	}
	value, found := secret.Data[key]
	if !found {
		return result, resourcev2.NewError("NOT_FOUND", "The Secret has no such key")
	}
	return resourcev2.ValueFromNative(map[string]any{
		"key":      key,
		"size":     int64(len(value)),
		"encoding": secretValueEncoding,
		"value":    base64.StdEncoding.EncodeToString(value),
	})
}

// secretRevealCall is the trail of one reveal: the connection and the Secret it asked for, how long it took, and how it ended. It holds no value, no key and no text of an error.
type secretRevealCall struct {
	span      trace.Span
	startedAt time.Time
	fields    []any
}

func startSecretReveal(ctx context.Context, connection, resourceType, namespace, id string) (context.Context, *secretRevealCall) {
	ctx, span := diag.Tracer().Start(ctx, "kubernetes.secret.reveal")
	return ctx, &secretRevealCall{
		span:      span,
		startedAt: time.Now(),
		fields:    []any{"connection", connection, "resource_type", resourceType, "namespace", namespace, "resource_id", id},
	}
}

// end closes the span with the class of the outcome and writes the one line a reveal leaves, at the level an operator sees: that a Secret's value was read is a fact to be able to say.
func (c *secretRevealCall) end(err error) {
	elapsed := time.Since(c.startedAt)
	c.span.SetAttributes(attribute.Int64("duration_ms", elapsed.Milliseconds()))
	class := diag.EndSpan(c.span, err, false)
	fields := append(c.fields, "duration_ms", elapsed.Milliseconds())
	zap.S().Named("native").Infow("kubernetes secret value read", append(fields, class.LogFields()...)...)
}
