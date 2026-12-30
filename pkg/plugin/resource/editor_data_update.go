package resource

import (
	"bytes"
	"context"
	"encoding/base64"
	"strconv"
	"time"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/writeoutcome"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	resourceplugin "github.com/omniviewdev/plugin-sdk/pkg/resource/v2/plugin"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"
	"go.uber.org/zap"
	authorizationv1 "k8s.io/api/authorization/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/validation"
	"k8s.io/utils/ptr"
)

// The data of a ConfigMap and of a Secret, edited a key at a time (the Data tab of the new UI).
//
// The new UI's runtime entry has no write of the SDK's `update` operation: a page runs a plugin's actions through `callAction` and nothing else. So the write is an action of this backend, a hidden editor protocol like
// `kubernetes.scale-update.v1`, and it is what an update of a Secret has to be: a Secret record holds no value (`resourcers/projection.go`), so a page can never send the object whole, and a PUT of what it holds would wipe
// every key the person did not touch. The action is told what to change, key by key, and reads the object itself.
//
//   - `kubernetes.data-update.v1` takes `{ resourceVersion, changes }`: the version of the object the person edited from, and the keys to set (text, or the bytes as base64) or remove. A change may carry `base`, the value the
//     person saw for the key (or that there was none): the key is changed only while the cluster still holds that value, so an object that changed in the keys the person did not touch is merged, and one that changed in a key the
//     person did touch is reported and not overwritten. A change with no `base` (a value typed over one the person never saw) is made only against the version the person edited from. So is a change with `force`, whatever its
//     `base`: the person was shown that the key differs and chose theirs, over what that version held and over nothing written since. The answer is `{ status: "saved", resourceVersion }`. Where a
//     key differs nothing is written, and the action ends as a CONFLICT (`dataConflict`) that says which changes differ.
//   - `kubernetes.data-access.v1` asks whether the person may update the object (a SelfSubjectAccessReview): the page is read-only with that reason, and the cluster stays the judge of the write.
//
// What both hold to, as the reveal does (`editor_secret_value.go`): the incarnation of the object the person was shown is required; an error has the fixed text of its class, so that what the API server said (which may carry
// anything) never reaches a page or a log; the trail of a call is ids, counts and an outcome, never a key or a value.
const (
	dataUpdateAction = "kubernetes.data-update.v1"
	dataAccessAction = "kubernetes.data-access.v1"

	// dataMaxChanges is the most keys one save may change. An object holds at most 1 MiB, so a person cannot have more keys than this in a page that a person edits.
	dataMaxChanges = 1024
	// dataMaxBytes is what the API server holds an object to: the keys and the values of a ConfigMap or a Secret together.
	dataMaxBytes = 1 << 20
	// dataAttempts is how many times the action reads the object again when another writer got in between its read and its write. Each attempt checks every key again.
	dataAttempts = 3
	// dataMaxNamed is how many changes a conflict names: an error carries 32 fields at most, a map with more is dropped whole, and one of them is the version.
	dataMaxNamed = resourceplugin.MaxErrorFields - 1
	// dataFieldManager is the manager the API server records for what the action writes, so that the editor's ownership lens says who changed a key.
	dataFieldManager = "omniview"

	secretsType    = "k8s:/secrets"
	configMapsType = "k8s:/configmaps"
)

func dataUpdateDescriptor() sdkaction.Descriptor {
	text := func(description string) sdkaction.SchemaProperty {
		return sdkaction.SchemaProperty{Type: sdkaction.SchemaString, Description: description}
	}
	encoding := sdkaction.SchemaProperty{Type: sdkaction.SchemaString, Enum: []string{"text", "base64"}, Description: "How value is written: UTF-8 text, or the bytes as base64."}
	return sdkaction.Descriptor{
		ID:           dataUpdateAction,
		Label:        "Update data",
		Description:  "Sets and removes keys of the data of this ConfigMap or Secret, and changes nothing else of it.",
		Icon:         "pencil",
		Group:        "editor",
		Order:        70,
		Scope:        sdkaction.ScopeInstance,
		Effect:       sdkaction.EffectWrite,
		Hidden:       true,
		Presentation: &sdkaction.Presentation{Agent: ptr.To(false)},
		// The data of an object is changed in one request: the answer of a slow API server is not worth more than half a minute of a person's wait.
		DeadlineSeconds: 30,
		ParamsSchema: &sdkaction.Schema{
			Properties: map[string]sdkaction.SchemaProperty{
				"resourceVersion": text("The version of the object the person edited from."),
				"changes": {
					Type:        sdkaction.SchemaArray,
					Description: "The keys to change, each once.",
					Items: &sdkaction.SchemaProperty{
						Type: sdkaction.SchemaObject,
						Properties: map[string]sdkaction.SchemaProperty{
							"key":      text("The key to change."),
							"op":       {Type: sdkaction.SchemaString, Enum: []string{"set", "remove"}, Description: "Set the key, or remove it."},
							"encoding": encoding,
							"value":    text("The new value of a set."),
							"base": {
								Type:        sdkaction.SchemaObject,
								Description: "What the person saw of the key: that it was absent, or its value.",
								Properties: map[string]sdkaction.SchemaProperty{
									"absent":   {Type: sdkaction.SchemaBoolean, Description: "The key was not there."},
									"encoding": encoding,
									"value":    text("The value the person saw."),
								},
								AdditionalProperties: ptr.To(false),
							},
							"force": {Type: sdkaction.SchemaBoolean, Description: "Change the key over the value it holds at resourceVersion, the one the person was shown."},
						},
						Required:             []string{"key", "op"},
						AdditionalProperties: ptr.To(false),
					},
				},
			},
			Required:             []string{"resourceVersion", "changes"},
			AdditionalProperties: ptr.To(false),
		},
		OutputSchema: &sdkaction.Schema{
			Properties: map[string]sdkaction.SchemaProperty{
				"status":          {Type: sdkaction.SchemaString, Enum: []string{"saved"}, Description: "That the changes were written."},
				"resourceVersion": text("The version of the object after the write."),
			},
			Required:             []string{"status", "resourceVersion"},
			AdditionalProperties: ptr.To(false),
		},
	}
}

func dataAccessDescriptor() sdkaction.Descriptor {
	return sdkaction.Descriptor{
		ID:           dataAccessAction,
		Label:        "Check update access",
		Description:  "Asks the cluster whether the person may update this object.",
		Icon:         "shield-check",
		Group:        "access",
		Order:        65,
		Scope:        sdkaction.ScopeInstance,
		Effect:       sdkaction.EffectRead,
		Hidden:       true,
		Presentation: &sdkaction.Presentation{Agent: ptr.To(false)},
		ParamsSchema: &sdkaction.Schema{AdditionalProperties: ptr.To(false)},
		OutputSchema: &sdkaction.Schema{
			Properties: map[string]sdkaction.SchemaProperty{
				"update": {Type: sdkaction.SchemaBoolean, Description: "Whether the cluster allows the person to update the object."},
			},
			Required:             []string{"update"},
			AdditionalProperties: ptr.To(false),
		},
	}
}

// dataDescriptors is the action that changes the data of a ConfigMap and a Secret, for a cluster that serves the type with the verbs it needs: the object is read, and it is updated.
func dataDescriptors(binding nativeType) []sdkaction.Descriptor {
	if !verbSliceContains(binding.API.Verbs, "get") || !verbSliceContains(binding.API.Verbs, "update") {
		return nil
	}
	return []sdkaction.Descriptor{dataUpdateDescriptor()}
}

// dataBase is what the person saw of a key when the change was made from it: that it was not there, or the bytes it held.
type dataBase struct {
	absent bool
	value  []byte
}

// dataChange is one key of a save. `value` and `encoding` belong to a set; `base` and `force` say what the key is checked against.
type dataChange struct {
	key    string
	set    bool
	binary bool
	value  []byte
	base   *dataBase
	forced bool
}

var dataInvalid = resourcev2.NewError("INVALID_REQUEST", "Updating data takes the version it was edited from and the keys to set or remove")

// dataValue reads the value a change names: text as it is, or base64 as the bytes it stands for. Anything else is refused.
func dataValue(encoding resourcev2.Value, value resourcev2.Value) (bytes []byte, binary bool, err error) {
	if encoding.Kind != "string" || value.Kind != "string" {
		return nil, false, dataInvalid
	}
	switch encoding.String {
	case "text":
		return []byte(value.String), false, nil
	case "base64":
		decoded, err := base64.StdEncoding.DecodeString(value.String)
		if err != nil {
			return nil, false, dataInvalid
		}
		return decoded, true, nil
	default:
		return nil, false, dataInvalid
	}
}

// dataUpdateInput reads a request whole or refuses it whole: the members it knows, a key the API accepts for each change and each key once.
func dataUpdateInput(input resourcev2.Value) (version string, changes []dataChange, err error) {
	if input.Kind != "map" {
		return "", nil, dataInvalid
	}
	for member := range input.Map {
		if member != "resourceVersion" && member != "changes" {
			return "", nil, dataInvalid
		}
	}
	shown, ok := input.Map["resourceVersion"]
	if !ok || shown.Kind != "string" || shown.String == "" {
		return "", nil, dataInvalid
	}
	list, ok := input.Map["changes"]
	if !ok || list.Kind != "list" || len(list.List) == 0 || len(list.List) > dataMaxChanges {
		return "", nil, dataInvalid
	}
	seen := make(map[string]struct{}, len(list.List))
	for _, item := range list.List {
		change, err := dataChangeOf(item)
		if err != nil {
			return "", nil, err
		}
		if _, repeated := seen[change.key]; repeated {
			return "", nil, dataInvalid
		}
		seen[change.key] = struct{}{}
		changes = append(changes, change)
	}
	return shown.String, changes, nil
}

func dataChangeOf(item resourcev2.Value) (dataChange, error) {
	var change dataChange
	if item.Kind != "map" {
		return change, dataInvalid
	}
	for member := range item.Map {
		switch member {
		case "key", "op", "encoding", "value", "base", "force":
		default:
			return change, dataInvalid
		}
	}
	key, ok := item.Map["key"]
	if !ok || key.Kind != "string" || len(validation.IsConfigMapKey(key.String)) != 0 {
		return change, dataInvalid
	}
	change.key = key.String
	op, ok := item.Map["op"]
	if !ok || op.Kind != "string" {
		return change, dataInvalid
	}
	value, hasValue := item.Map["value"]
	encoding, hasEncoding := item.Map["encoding"]
	switch op.String {
	case "set":
		if !hasValue || !hasEncoding {
			return change, dataInvalid
		}
		bytes, binary, err := dataValue(encoding, value)
		if err != nil {
			return change, err
		}
		change.set, change.value, change.binary = true, bytes, binary
	case "remove":
		if hasValue || hasEncoding {
			return change, dataInvalid
		}
	default:
		return change, dataInvalid
	}
	if force, given := item.Map["force"]; given {
		if force.Kind != "bool" {
			return change, dataInvalid
		}
		change.forced = force.Bool
	}
	if base, given := item.Map["base"]; given {
		parsed, err := dataBaseOf(base)
		if err != nil {
			return change, err
		}
		change.base = parsed
	}
	return change, nil
}

func dataBaseOf(base resourcev2.Value) (*dataBase, error) {
	if base.Kind != "map" {
		return nil, dataInvalid
	}
	for member := range base.Map {
		if member != "absent" && member != "encoding" && member != "value" {
			return nil, dataInvalid
		}
	}
	absent, hasAbsent := base.Map["absent"]
	value, hasValue := base.Map["value"]
	encoding, hasEncoding := base.Map["encoding"]
	switch {
	case hasAbsent && absent.Kind == "bool" && absent.Bool && !hasValue && !hasEncoding:
		return &dataBase{absent: true}, nil
	case !hasAbsent && hasValue && hasEncoding:
		bytes, _, err := dataValue(encoding, value)
		if err != nil {
			return nil, err
		}
		return &dataBase{value: bytes}, nil
	default:
		return nil, dataInvalid
	}
}

// dataStore is the data of one object as the action reads and writes it, whatever the kind: each key with its bytes, and for a ConfigMap which of them live in `binaryData`.
type dataStore struct {
	uid       string
	version   string
	immutable bool
	entries   map[string][]byte
	binary    map[string]bool
	write     func(ctx context.Context, entries map[string][]byte, binary map[string]bool) (string, error)
}

// loadDataStore reads the object from the API server itself (no cache is asked) and says how to write it back.
func loadDataStore(ctx context.Context, client *clients.ClientSet, binding nativeType, namespace, name string) (*dataStore, error) {
	options := metav1.UpdateOptions{FieldManager: dataFieldManager}
	switch binding.Descriptor.Type {
	case secretsType:
		secret, err := client.KubeClient.CoreV1().Secrets(namespace).Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			return nil, err
		}
		store := &dataStore{uid: string(secret.UID), version: secret.ResourceVersion, immutable: ptr.Deref(secret.Immutable, false), entries: make(map[string][]byte, len(secret.Data)), binary: map[string]bool{}}
		for key, value := range secret.Data {
			store.entries[key] = value
		}
		store.write = func(ctx context.Context, entries map[string][]byte, _ map[string]bool) (string, error) {
			secret.Data = make(map[string][]byte, len(entries))
			for key, value := range entries {
				secret.Data[key] = value
			}
			updated, err := client.KubeClient.CoreV1().Secrets(namespace).Update(ctx, secret, options)
			if err != nil {
				return "", err
			}
			return updated.ResourceVersion, nil
		}
		return store, nil
	case configMapsType:
		configMap, err := client.KubeClient.CoreV1().ConfigMaps(namespace).Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			return nil, err
		}
		store := &dataStore{uid: string(configMap.UID), version: configMap.ResourceVersion, immutable: ptr.Deref(configMap.Immutable, false), entries: make(map[string][]byte, len(configMap.Data)+len(configMap.BinaryData)), binary: map[string]bool{}}
		for key, value := range configMap.Data {
			store.entries[key] = []byte(value)
		}
		for key, value := range configMap.BinaryData {
			store.entries[key] = value
			store.binary[key] = true
		}
		store.write = func(ctx context.Context, entries map[string][]byte, binary map[string]bool) (string, error) {
			configMap.Data, configMap.BinaryData = nil, nil
			for key, value := range entries {
				if binary[key] {
					if configMap.BinaryData == nil {
						configMap.BinaryData = map[string][]byte{}
					}
					configMap.BinaryData[key] = value
					continue
				}
				if configMap.Data == nil {
					configMap.Data = map[string]string{}
				}
				configMap.Data[key] = string(value)
			}
			updated, err := client.KubeClient.CoreV1().ConfigMaps(namespace).Update(ctx, configMap, options)
			if err != nil {
				return "", err
			}
			return updated.ResourceVersion, nil
		}
		return store, nil
	default:
		return nil, resourcev2.NewError("UNSUPPORTED", "Only a ConfigMap and a Secret hold data to update")
	}
}

// dataDiffering is the places in the request of the changes whose value in the object is not the one the person made the change from. A key that is checked against what the person saw differs when it holds another value (or any, if the person saw none, or none if
// they saw one). A key with nothing to be checked against, and a key that was forced, is held to the version: the object must be the very one the request names.
func dataDiffering(store *dataStore, changes []dataChange, edited string) []int {
	var differing []int
	for index, change := range changes {
		have, present := store.entries[change.key]
		switch {
		case change.forced || change.base == nil:
			if store.version != edited {
				differing = append(differing, index)
			}
		case change.base.absent:
			if present {
				differing = append(differing, index)
			}
		default:
			if !present || !bytes.Equal(have, change.base.value) {
				differing = append(differing, index)
			}
		}
	}
	return differing
}

// dataConflict is how a save ends that found other values than the ones the person saw: nothing was written. Its fields are for the page: the version that holds the other values at `/resourceVersion`, and each change that
// differs at its place in the request, which names the key to the page that sent it and to nobody else. No key and no value is in it. A change past dataMaxNamed is not named: it is checked again by the next save.
func dataConflict(version string, differing []int) error {
	fields := map[string]string{"/resourceVersion": version}
	for _, index := range differing[:min(len(differing), dataMaxNamed)] {
		fields["/changes/"+strconv.Itoa(index)] = "This key changed in the cluster."
	}
	return resourcev2.WriteRefused(&resourcev2.ResourceOperationError{Code: "CONFLICT", Message: "Some keys changed in the cluster. Nothing was saved.", Fields: fields})
}

// dataSize is what the API server counts against the 1 MiB of an object: the keys and their values.
func dataSize(entries map[string][]byte) int {
	total := 0
	for key, value := range entries {
		total += len(key) + len(value)
	}
	return total
}

// dataUpdate writes the changes of one request. It runs after `editorAction` has admitted the call: the action is declared for this type, the client exists and the target is one object of one namespace.
func dataUpdate(ctx context.Context, client *clients.ClientSet, binding nativeType, request resourcev2.ActionRequest, namespace string) (result resourcev2.Value, err error) {
	name := request.Reference.Address.ID
	ctx, call := startDataCall(ctx, "kubernetes.data.update", "kubernetes data updated", request.Route.Connection, binding.Descriptor.Type, namespace, name)
	defer func() { call.end(err) }()

	if name == "" {
		return result, resourcev2.NewError("INVALID_REQUEST", "Updating data needs the name of the object")
	}
	edited, changes, err := dataUpdateInput(request.Input)
	if err != nil {
		return result, err
	}
	call.changes = len(changes)
	// The wire cannot require an incarnation, so the action does: an object deleted and made again under its name is another object, and the page that shows the old one has not been shown the new one.
	if request.Reference.Incarnation == nil || *request.Reference.Incarnation == "" {
		return result, resourcev2.NewError("INVALID_REQUEST", "Updating data needs the incarnation of the object the person was shown")
	}
	for attempt := 1; ; attempt++ {
		store, err := loadDataStore(ctx, client, binding, namespace, name)
		if err != nil {
			if apierrors.IsUnauthorized(err) {
				return result, resourcev2.NewError("UNAUTHORIZED", "The cluster could not authenticate the request")
			}
			return result, err
		}
		if store.uid != *request.Reference.Incarnation {
			return result, resourcev2.NewError("CONFLICT", "The object was replaced")
		}
		if store.immutable {
			return result, resourcev2.NewError("UNSUPPORTED", "An immutable object cannot be changed")
		}
		if differing := dataDiffering(store, changes, edited); len(differing) > 0 {
			call.conflicts = len(differing)
			return result, dataConflict(store.version, differing)
		}
		for _, change := range changes {
			if !change.set {
				delete(store.entries, change.key)
				delete(store.binary, change.key)
				continue
			}
			store.entries[change.key] = change.value
			store.binary[change.key] = change.binary
		}
		if dataSize(store.entries) > dataMaxBytes {
			// Never sent: a try before this one was refused as a conflict, or there was none.
			return result, resourcev2.WriteRefused(resourcev2.NewError("RESOURCE_LIMIT", "The data is larger than 1 MiB"))
		}
		version, err := store.write(ctx, store.entries, store.binary)
		if err != nil {
			// Another writer got in between the read and the write: read it again, and check each key against what it wrote.
			if apierrors.IsConflict(err) && attempt < dataAttempts {
				continue
			}
			if apierrors.IsRequestEntityTooLargeError(err) {
				return result, writeoutcome.Mark(err, resourcev2.NewError("RESOURCE_LIMIT", "The data is larger than 1 MiB"))
			}
			return result, writeoutcome.Mark(err, err)
		}
		return resourcev2.ValueFromNative(map[string]any{"status": "saved", "resourceVersion": version})
	}
}

// dataAccess asks the cluster whether the person may update the object. The cluster stays the judge of the write itself: a person who is told yes can still be refused (an admission policy), and says so then.
func dataAccess(ctx context.Context, client *clients.ClientSet, binding nativeType, request resourcev2.ActionRequest, namespace string) (result resourcev2.Value, err error) {
	name := request.Reference.Address.ID
	ctx, call := startDataCall(ctx, "kubernetes.data.access", "kubernetes data access checked", request.Route.Connection, binding.Descriptor.Type, namespace, name)
	defer func() { call.end(err) }()

	if name == "" || request.Input.Kind != "map" || len(request.Input.Map) != 0 {
		return result, resourcev2.NewError("INVALID_REQUEST", "The access check takes the name of the object and no parameters")
	}
	review, err := client.KubeClient.AuthorizationV1().SelfSubjectAccessReviews().Create(ctx, &authorizationv1.SelfSubjectAccessReview{
		Spec: authorizationv1.SelfSubjectAccessReviewSpec{ResourceAttributes: &authorizationv1.ResourceAttributes{
			Namespace: namespace, Verb: "update", Group: binding.GVR.Group, Version: binding.GVR.Version, Resource: binding.GVR.Resource, Name: name,
		}},
	}, metav1.CreateOptions{})
	if err != nil {
		return result, err
	}
	return resourcev2.ValueFromNative(map[string]any{"update": review.Status.Allowed && !review.Status.Denied})
}

// dataCall is the trail of one call: the connection and the object it was for, how long it took, how many keys it changed and how it ended. It holds no value, no key and no text of an error.
type dataCall struct {
	span      trace.Span
	startedAt time.Time
	message   string
	fields    []any
	changes   int
	conflicts int
}

func startDataCall(ctx context.Context, span, message, connection, resourceType, namespace, id string) (context.Context, *dataCall) {
	ctx, started := diag.Tracer().Start(ctx, span)
	started.SetAttributes(attribute.String("resource.type", resourceType))
	return ctx, &dataCall{
		span:      started,
		startedAt: time.Now(),
		message:   message,
		fields:    []any{"connection", connection, "resource_type", resourceType, "namespace", namespace, "resource_id", id},
	}
}

func (c *dataCall) end(err error) {
	elapsed := time.Since(c.startedAt)
	c.span.SetAttributes(attribute.Int64("duration_ms", elapsed.Milliseconds()), attribute.Int("changes", c.changes), attribute.Int("conflicts", c.conflicts))
	class := diag.EndSpan(c.span, err, false)
	fields := append(c.fields, "duration_ms", elapsed.Milliseconds(), "changes", c.changes, "conflicts", c.conflicts)
	zap.S().Named("native").Infow(c.message, append(fields, class.LogFields()...)...)
}
