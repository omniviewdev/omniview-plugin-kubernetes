package resource

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"go.uber.org/zap/zaptest/observer"
	authorizationv1 "k8s.io/api/authorization/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/fake"
	clienttesting "k8s.io/client-go/testing"
	"k8s.io/utils/ptr"
)

// The data of a ConfigMap and of a Secret, edited a key at a time: `kubernetes.data-update.v1` writes what the person changed and nothing else, against the version and the values the person saw, and
// `kubernetes.data-access.v1` says whether the person may. These tests hold both to what their descriptors promise.

const (
	dataUpdateID = "kubernetes.data-update.v1"
	dataAccessID = "kubernetes.data-access.v1"
	configMapUID = "uid-shop-settings"
	configMapNS  = "shop"
	configMapRef = "settings"
	configToken  = "k8s:/configmaps"
)

func b64(text string) string { return base64.StdEncoding.EncodeToString([]byte(text)) }

// sampleConfigMap is a ConfigMap of the cluster: text keys, a key of bytes that are no text, and an empty one.
func sampleConfigMap() *corev1.ConfigMap {
	return &corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{Name: configMapRef, Namespace: configMapNS, UID: configMapUID, ResourceVersion: "7", Labels: map[string]string{"app": "shop"}},
		Data:       map[string]string{"app.yaml": "debug: false\n", "greeting": "hello", "blank": ""},
		BinaryData: map[string][]byte{"blob": {0xff, 0x00, 0xfe, 0x80}},
	}
}

// dataRequest is the request a page makes for the action, for the object of the token: its incarnation is the one the cluster holds unless the test says another.
func dataRequest(t *testing.T, token, name, uid, action string, input any) resourcev2.ActionRequest {
	t.Helper()
	namespace := revealedNS
	if token == configToken {
		namespace = configMapNS
	}
	return resourcev2.ActionRequest{
		Route: resourcev2.AccessRoute{Connection: "route"},
		Reference: resourcev2.ResourceReference{
			Address:     resourcev2.ResourceAddress{Provider: "kubernetes", Authority: "authority", Type: token, ID: name, Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: namespace}}},
			Incarnation: &uid,
		},
		Action: action,
		Input:  editorTestValue(t, input),
	}
}

func secretUpdate(t *testing.T, input any) resourcev2.ActionRequest {
	return dataRequest(t, secretsToken, revealedSecret, revealedUID, dataUpdateID, input)
}

func configUpdate(t *testing.T, input any) resourcev2.ActionRequest {
	return dataRequest(t, configToken, configMapRef, configMapUID, dataUpdateID, input)
}

func change(op, key string, more map[string]any) map[string]any {
	item := map[string]any{"op": op, "key": key}
	for name, value := range more {
		item[name] = value
	}
	return item
}

func call(t *testing.T, token string, client *clients.ClientSet, request resourcev2.ActionRequest) (resourcev2.Value, error) {
	t.Helper()
	registrations, _ := secretsRegistrations(t)
	registration, ok := registrations[token]
	require.True(t, ok)
	require.NotNil(t, registration.Action)
	return registration.Action(context.Background(), client, request)
}

// valid is the host's own check of an action's input and of its answer against the schemas the descriptor declares: the page and the handler can drift from the declaration, and this is what notices.
func valid(t *testing.T, token string, request resourcev2.ActionRequest, answer *resourcev2.Value) {
	t.Helper()
	registrations, _ := secretsRegistrations(t)
	for _, descriptor := range registrations[token].Actions {
		if descriptor.ID != request.Action {
			continue
		}
		assert.NoError(t, resourcev2.ValidateActionInput(descriptor, request.Input), "the input the page sends is what the descriptor declares")
		if answer != nil {
			assert.NoError(t, resourcev2.ValidateActionOutput(descriptor, *answer), "the answer is what the descriptor declares")
		}
		return
	}
	t.Fatalf("%s does not declare %s", token, request.Action)
}

func updates(api *fake.Clientset, resource string) []clienttesting.UpdateAction {
	var found []clienttesting.UpdateAction
	for _, action := range api.Actions() {
		if update, ok := action.(clienttesting.UpdateAction); ok && update.GetResource().Resource == resource {
			found = append(found, update)
		}
	}
	return found
}

// versioned makes the API server's part that the fake leaves out: a write gets the next version.
func versioned(api *fake.Clientset, resource, next string) {
	api.PrependReactor("update", resource, func(action clienttesting.Action) (bool, runtime.Object, error) {
		object := action.(clienttesting.UpdateAction).GetObject()
		switch object := object.(type) {
		case *corev1.Secret:
			object.ResourceVersion = next
		case *corev1.ConfigMap:
			object.ResourceVersion = next
		}
		return false, nil, nil
	})
}

func TestDataUpdateIsDeclaredOnTheCoreConfigMapsAndSecretsOnlyAndAccessOnWhatCanBeUpdated(t *testing.T) {
	registrations, _ := secretsRegistrations(t)
	for token, registration := range registrations {
		var update, access *sdkaction.Descriptor
		for index := range registration.Actions {
			switch registration.Actions[index].ID {
			case dataUpdateID:
				update = &registration.Actions[index]
			case dataAccessID:
				access = &registration.Actions[index]
			}
		}
		if token != secretsToken && token != configToken {
			assert.Nil(t, update, token)
			continue
		}
		require.NotNil(t, update, token)
		require.NotNil(t, access, token)

		assert.Equal(t, sdkaction.ScopeInstance, update.Scope, "one object, never the type")
		assert.Equal(t, sdkaction.EffectWrite, update.Effect)
		assert.True(t, update.Hidden, "a protocol of the Data tab, not an action of the palette")
		assert.False(t, update.AgentEligible())
		require.NotNil(t, update.Presentation)
		assert.False(t, *update.Presentation.Agent, "an agent never rewrites a Secret")
		assert.Nil(t, update.Confirmation, "the review sheet of the page is the confirmation")
		assert.False(t, update.Streaming)
		assert.ElementsMatch(t, []string{"resourceVersion", "changes"}, update.ParamsSchema.Required)
		assert.ElementsMatch(t, []string{"status", "resourceVersion"}, update.OutputSchema.Required)
		assert.NoError(t, sdkaction.ValidateSchema(*update.ParamsSchema))
		assert.NoError(t, sdkaction.ValidateSchema(*update.OutputSchema))

		assert.Equal(t, sdkaction.EffectRead, access.Effect, "asking is a quiet read")
		assert.True(t, access.Hidden)
		assert.NoError(t, sdkaction.ValidateSchema(*access.ParamsSchema))
		assert.NoError(t, sdkaction.ValidateSchema(*access.OutputSchema))
	}

	// A kind of another group that is called `secrets`, and a cluster that does not let the plugin update (or read) the type, offer nothing to write with.
	for _, binding := range []nativeType{editorTestBinding("example.io", "v1", "secrets", "Secret", true), editorTestBinding("example.io", "v1", "configmaps", "ConfigMap", true)} {
		for _, descriptor := range editorActionDescriptors(binding) {
			assert.NotEqual(t, dataUpdateID, descriptor.ID, "a kind of another group")
		}
	}

	// The Editor asks of any object whether the person may update it, a kind of any group and of no namespace too.
	for _, binding := range []nativeType{editorTestBinding("", "v1", "services", "Service", true), editorTestBinding("rbac.authorization.k8s.io", "v1", "clusterroles", "ClusterRole", false)} {
		ids := []string{}
		for _, descriptor := range editorActionDescriptors(binding) {
			ids = append(ids, descriptor.ID)
		}
		assert.Contains(t, ids, dataAccessID, binding.GVR.Resource)
	}
	for _, verbs := range []metav1.Verbs{{"get", "list", "watch"}, {"update", "list", "watch"}} {
		secrets := editorTestBinding("", "v1", "secrets", "Secret", true)
		secrets.API.Verbs = verbs
		for _, descriptor := range editorActionDescriptors(secrets) {
			assert.NotContains(t, []string{dataUpdateID, dataAccessID}, descriptor.ID, "verbs %v", verbs)
		}
	}
}

func TestDataUpdateChangesTheKeysItIsToldToAndNoOther(t *testing.T) {
	client, api := typed(revealable())
	versioned(api, "secrets", "8")
	request := secretUpdate(t, map[string]any{"resourceVersion": "7", "changes": []any{
		change("set", "password", map[string]any{"encoding": "text", "value": "rotated"}),
		change("set", "cert", map[string]any{"encoding": "base64", "value": base64.StdEncoding.EncodeToString(binaryBlob)}),
		change("remove", "token", nil),
	}})

	answer, err := call(t, secretsToken, client, request)
	require.NoError(t, err)
	valid(t, secretsToken, request, &answer)
	assert.Equal(t, "saved", answer.Map["status"].String)
	assert.Equal(t, "8", answer.Map["resourceVersion"].String)

	written := updates(api, "secrets")
	require.Len(t, written, 1, "one write")
	secret := written[0].GetObject().(*corev1.Secret)
	assert.Equal(t, map[string][]byte{
		"username": []byte("sentinel-user-4b1d6e"), // untouched, and never in the request
		"password": []byte("rotated"),
		"cert":     binaryBlob,
		"blob":     binaryBlob,
		"blank":    {},
	}, secret.Data)
	assert.Equal(t, "7", secret.ResourceVersion, "the write carries the version it was read at, which the API server checks")
	assert.Equal(t, corev1.SecretTypeOpaque, secret.Type)
}

func TestDataUpdateKeepsABinaryKeyBinaryAndATextKeyText(t *testing.T) {
	client, api := typed(sampleConfigMap())
	request := configUpdate(t, map[string]any{"resourceVersion": "7", "changes": []any{
		change("set", "app.yaml", map[string]any{"encoding": "text", "value": "debug: true\n"}),
		change("set", "greeting", map[string]any{"encoding": "base64", "value": b64("bonjour")}), // now bytes: it moves to binaryData
		change("set", "blob", map[string]any{"encoding": "text", "value": "now text"}),           // now text: it moves to data
		change("set", "logo.bin", map[string]any{"encoding": "base64", "value": base64.StdEncoding.EncodeToString([]byte{0, 1, 2})}),
		change("remove", "blank", nil),
	}})

	answer, err := call(t, configToken, client, request)
	require.NoError(t, err)
	valid(t, configToken, request, &answer)
	assert.Equal(t, "saved", answer.Map["status"].String)

	written := updates(api, "configmaps")
	require.Len(t, written, 1)
	configMap := written[0].GetObject().(*corev1.ConfigMap)
	assert.Equal(t, map[string]string{"app.yaml": "debug: true\n", "blob": "now text"}, configMap.Data)
	assert.Equal(t, map[string][]byte{"greeting": []byte("bonjour"), "logo.bin": {0, 1, 2}}, configMap.BinaryData)
	assert.Equal(t, map[string]string{"app": "shop"}, configMap.Labels, "nothing but the data changes")
}

func TestDataUpdateLeavesAKeyAloneUnlessTheClusterStillHoldsWhatThePersonSaw(t *testing.T) {
	type outcome struct {
		name    string
		changes []any
		edited  string
		saved   bool
		keys    []string
	}
	seen := func(text string) map[string]any { return map[string]any{"encoding": "text", "value": text} }
	for _, test := range []outcome{
		{name: "the value is the one seen", edited: "7", saved: true,
			changes: []any{change("set", "greeting", map[string]any{"encoding": "text", "value": "bonjour", "base": seen("hello")})}},
		{name: "the object changed in a key the person did not touch, and the key is as it was", edited: "3", saved: true,
			changes: []any{change("set", "greeting", map[string]any{"encoding": "text", "value": "bonjour", "base": seen("hello")})}},
		{name: "the key holds another value", edited: "3", keys: []string{"greeting"},
			changes: []any{change("set", "greeting", map[string]any{"encoding": "text", "value": "bonjour", "base": seen("hi")})}},
		{name: "the key was removed by someone else", edited: "7", keys: []string{"gone"},
			changes: []any{change("set", "gone", map[string]any{"encoding": "text", "value": "back", "base": seen("it was")})}},
		{name: "a key the person added exists now", edited: "7", keys: []string{"greeting"},
			changes: []any{change("set", "greeting", map[string]any{"encoding": "text", "value": "bonjour", "base": map[string]any{"absent": true}})}},
		{name: "a key the person added is still absent", edited: "7", saved: true,
			changes: []any{change("set", "farewell", map[string]any{"encoding": "text", "value": "bye", "base": map[string]any{"absent": true}})}},
		{name: "a binary value is compared as bytes", edited: "3", saved: true,
			changes: []any{change("remove", "blob", map[string]any{"base": map[string]any{"encoding": "base64", "value": base64.StdEncoding.EncodeToString([]byte{0xff, 0x00, 0xfe, 0x80})}})}},
		{name: "no value was seen and the version is the one edited from", edited: "7", saved: true,
			changes: []any{change("set", "greeting", map[string]any{"encoding": "text", "value": "bonjour"})}},
		{name: "no value was seen and the object has moved on", edited: "3", keys: []string{"greeting"},
			changes: []any{change("set", "greeting", map[string]any{"encoding": "text", "value": "bonjour"})}},
		{name: "forced over the value of the version the person was shown", edited: "7", saved: true,
			changes: []any{change("set", "greeting", map[string]any{"encoding": "text", "value": "bonjour", "force": true, "base": seen("hi")})}},
		{name: "forced, and the object has moved on since the person was shown it", edited: "3", keys: []string{"greeting"},
			changes: []any{change("set", "greeting", map[string]any{"encoding": "text", "value": "bonjour", "force": true, "base": seen("hi")})}},
		{name: "forced holds the key to the version even when it still holds what was first seen", edited: "3", keys: []string{"greeting"},
			changes: []any{change("set", "greeting", map[string]any{"encoding": "text", "value": "bonjour", "force": true, "base": seen("hello")})}},
		{name: "forced and blind", edited: "7", saved: true,
			changes: []any{change("remove", "greeting", map[string]any{"force": true})}},
		{name: "forced and blind, and the object has moved on", edited: "3", keys: []string{"greeting"},
			changes: []any{change("remove", "greeting", map[string]any{"force": true})}},
		{name: "every key that differs is named, in order, and the rest are not", edited: "7", keys: []string{"app.yaml", "greeting"},
			changes: []any{
				change("set", "greeting", map[string]any{"encoding": "text", "value": "x", "base": seen("nope")}),
				change("set", "app.yaml", map[string]any{"encoding": "text", "value": "x", "base": seen("nope")}),
				change("set", "blank", map[string]any{"encoding": "text", "value": "x", "base": seen("")}),
			}},
	} {
		t.Run(test.name, func(t *testing.T) {
			client, api := typed(sampleConfigMap())
			request := configUpdate(t, map[string]any{"resourceVersion": test.edited, "changes": test.changes})
			answer, err := call(t, configToken, client, request)
			require.NoError(t, err)
			valid(t, configToken, request, &answer)
			if test.saved {
				assert.Equal(t, "saved", answer.Map["status"].String)
				assert.Len(t, updates(api, "configmaps"), 1)
				return
			}
			assert.Equal(t, "conflict", answer.Map["status"].String)
			assert.Equal(t, "7", answer.Map["resourceVersion"].String, "the version that holds the other value")
			var named []string
			for _, key := range answer.Map["keys"].List {
				named = append(named, key.String)
			}
			assert.Equal(t, test.keys, named)
			assert.Empty(t, updates(api, "configmaps"), "nothing is written when any key differs")
		})
	}
}

func TestDataUpdateReadsTheObjectAgainWhenAnotherWriterGetsInBetween(t *testing.T) {
	t.Run("and writes when the keys are still as they were", func(t *testing.T) {
		client, api := typed(sampleConfigMap())
		attempts := 0
		api.PrependReactor("update", "configmaps", func(clienttesting.Action) (bool, runtime.Object, error) {
			attempts++
			if attempts == 1 {
				return true, nil, apierrors.NewConflict(schema.GroupResource{Resource: "configmaps"}, configMapRef, fmt.Errorf("the object has been modified"))
			}
			return false, nil, nil
		})
		request := configUpdate(t, map[string]any{"resourceVersion": "7", "changes": []any{
			change("set", "greeting", map[string]any{"encoding": "text", "value": "bonjour", "base": map[string]any{"encoding": "text", "value": "hello"}}),
		}})
		answer, err := call(t, configToken, client, request)
		require.NoError(t, err)
		assert.Equal(t, "saved", answer.Map["status"].String)
		assert.Equal(t, 2, attempts)
	})

	t.Run("and reports the key the other writer changed, not overwriting it", func(t *testing.T) {
		client, api := typed(sampleConfigMap())
		attempts := 0
		api.PrependReactor("update", "configmaps", func(clienttesting.Action) (bool, runtime.Object, error) {
			attempts++
			if attempts > 1 {
				return false, nil, nil
			}
			// the other writer's change lands: the next read holds it
			other := sampleConfigMap()
			other.ResourceVersion = "8"
			other.Data["greeting"] = "salut"
			require.NoError(t, api.Tracker().Update(corev1.SchemeGroupVersion.WithResource("configmaps"), other, configMapNS))
			return true, nil, apierrors.NewConflict(schema.GroupResource{Resource: "configmaps"}, configMapRef, fmt.Errorf("the object has been modified"))
		})
		request := configUpdate(t, map[string]any{"resourceVersion": "7", "changes": []any{
			change("set", "greeting", map[string]any{"encoding": "text", "value": "bonjour", "base": map[string]any{"encoding": "text", "value": "hello"}}),
		}})
		answer, err := call(t, configToken, client, request)
		require.NoError(t, err)
		assert.Equal(t, "conflict", answer.Map["status"].String)
		assert.Equal(t, "8", answer.Map["resourceVersion"].String)
		assert.Equal(t, "greeting", answer.Map["keys"].List[0].String)
		assert.Equal(t, 1, attempts, "no second write")
	})

	t.Run("and does not write a forced key over what the other writer did", func(t *testing.T) {
		client, api := typed(sampleConfigMap())
		attempts := 0
		api.PrependReactor("update", "configmaps", func(clienttesting.Action) (bool, runtime.Object, error) {
			attempts++
			if attempts > 1 {
				return false, nil, nil
			}
			other := sampleConfigMap()
			other.ResourceVersion = "8"
			other.Data["greeting"] = "salut"
			require.NoError(t, api.Tracker().Update(corev1.SchemeGroupVersion.WithResource("configmaps"), other, configMapNS))
			return true, nil, apierrors.NewConflict(schema.GroupResource{Resource: "configmaps"}, configMapRef, fmt.Errorf("the object has been modified"))
		})
		request := configUpdate(t, map[string]any{"resourceVersion": "7", "changes": []any{
			change("set", "greeting", map[string]any{"encoding": "text", "value": "bonjour", "force": true}),
		}})
		answer, err := call(t, configToken, client, request)
		require.NoError(t, err)
		assert.Equal(t, "conflict", answer.Map["status"].String)
		assert.Equal(t, "8", answer.Map["resourceVersion"].String)
		assert.Equal(t, 1, attempts, "no second write")
	})

	t.Run("and gives up after three tries", func(t *testing.T) {
		client, api := typed(sampleConfigMap())
		attempts := 0
		api.PrependReactor("update", "configmaps", func(clienttesting.Action) (bool, runtime.Object, error) {
			attempts++
			return true, nil, apierrors.NewConflict(schema.GroupResource{Resource: "configmaps"}, configMapRef, fmt.Errorf("the object has been modified"))
		})
		_, err := call(t, configToken, client, configUpdate(t, map[string]any{"resourceVersion": "7", "changes": []any{change("remove", "greeting", nil)}}))
		require.Error(t, err)
		assert.Equal(t, 3, attempts)
		var failure *resourcev2.ResourceOperationError
		require.ErrorAs(t, err, &failure)
		assert.Equal(t, "CONFLICT", failure.Code)
	})
}

func TestDataUpdateNeedsTheIncarnationOfTheObjectThePersonSaw(t *testing.T) {
	changes := []any{change("remove", "greeting", nil)}
	for _, test := range []struct {
		name        string
		incarnation *string
		code        string
	}{
		{name: "none", incarnation: nil, code: "INVALID_REQUEST"},
		{name: "empty", incarnation: ptr.To(""), code: "INVALID_REQUEST"},
		{name: "another object made under the same name", incarnation: ptr.To("uid-shop-replaced"), code: "CONFLICT"},
	} {
		t.Run(test.name, func(t *testing.T) {
			client, api := typed(sampleConfigMap())
			request := configUpdate(t, map[string]any{"resourceVersion": "7", "changes": changes})
			request.Reference.Incarnation = test.incarnation
			_, err := call(t, configToken, client, request)
			var failure *resourcev2.ResourceOperationError
			require.ErrorAs(t, err, &failure)
			assert.Equal(t, test.code, failure.Code)
			assert.Empty(t, updates(api, "configmaps"))
			if test.incarnation == nil || *test.incarnation == "" {
				assert.Empty(t, api.Actions(), "refused before anything is read")
			}
		})
	}
}

func TestDataUpdateRefusesAnImmutableObjectBeforeWritingAnything(t *testing.T) {
	frozen := sampleConfigMap()
	frozen.Immutable = ptr.To(true)
	client, api := typed(frozen)
	_, err := call(t, configToken, client, configUpdate(t, map[string]any{"resourceVersion": "7", "changes": []any{change("remove", "greeting", nil)}}))
	var failure *resourcev2.ResourceOperationError
	require.ErrorAs(t, err, &failure)
	assert.Equal(t, "UNSUPPORTED", failure.Code)
	assert.Empty(t, updates(api, "configmaps"))

	locked := revealable()
	locked.Immutable = ptr.To(true)
	client, api = typed(locked)
	_, err = call(t, secretsToken, client, secretUpdate(t, map[string]any{"resourceVersion": "7", "changes": []any{change("remove", "token", nil)}}))
	require.ErrorAs(t, err, &failure)
	assert.Equal(t, "UNSUPPORTED", failure.Code)
	assert.Empty(t, updates(api, "secrets"))
}

func TestDataUpdateRefusesARequestThatIsNotWhatItIsDeclaredToTake(t *testing.T) {
	text := map[string]any{"encoding": "text", "value": "x"}
	many := make([]any, dataMaxChanges+1)
	for index := range many {
		many[index] = change("remove", fmt.Sprintf("k%d", index), nil)
	}
	for name, input := range map[string]any{
		"no version":                            map[string]any{"changes": []any{change("remove", "greeting", nil)}},
		"an empty version":                      map[string]any{"resourceVersion": "", "changes": []any{change("remove", "greeting", nil)}},
		"no changes":                            map[string]any{"resourceVersion": "7", "changes": []any{}},
		"too many changes":                      map[string]any{"resourceVersion": "7", "changes": many},
		"a member it does not know":             map[string]any{"resourceVersion": "7", "changes": []any{change("remove", "greeting", nil)}, "dryRun": true},
		"a change of a member it does not know": map[string]any{"resourceVersion": "7", "changes": []any{change("remove", "greeting", map[string]any{"mode": "x"})}},
		"a key the API refuses":                 map[string]any{"resourceVersion": "7", "changes": []any{change("set", "a b", text)}},
		"a key of dots":                         map[string]any{"resourceVersion": "7", "changes": []any{change("remove", "..", nil)}},
		"the same key twice":                    map[string]any{"resourceVersion": "7", "changes": []any{change("remove", "greeting", nil), change("set", "greeting", text)}},
		"a set with no value":                   map[string]any{"resourceVersion": "7", "changes": []any{change("set", "greeting", map[string]any{"encoding": "text"})}},
		"a set with no encoding":                map[string]any{"resourceVersion": "7", "changes": []any{change("set", "greeting", map[string]any{"value": "x"})}},
		"a remove with a value":                 map[string]any{"resourceVersion": "7", "changes": []any{change("remove", "greeting", text)}},
		"an operation it does not know":         map[string]any{"resourceVersion": "7", "changes": []any{change("replace", "greeting", text)}},
		"an encoding it does not know":          map[string]any{"resourceVersion": "7", "changes": []any{change("set", "greeting", map[string]any{"encoding": "hex", "value": "00"})}},
		"base64 that is not":                    map[string]any{"resourceVersion": "7", "changes": []any{change("set", "greeting", map[string]any{"encoding": "base64", "value": "not base64!"})}},
		"a base that is not base64":             map[string]any{"resourceVersion": "7", "changes": []any{change("remove", "greeting", map[string]any{"base": map[string]any{"encoding": "base64", "value": "%%"}})}},
		"a base with both":                      map[string]any{"resourceVersion": "7", "changes": []any{change("remove", "greeting", map[string]any{"base": map[string]any{"absent": true, "encoding": "text", "value": "x"}})}},
		"a base with nothing":                   map[string]any{"resourceVersion": "7", "changes": []any{change("remove", "greeting", map[string]any{"base": map[string]any{}})}},
		"an absent that is false":               map[string]any{"resourceVersion": "7", "changes": []any{change("remove", "greeting", map[string]any{"base": map[string]any{"absent": false}})}},
		"a force that is no flag":               map[string]any{"resourceVersion": "7", "changes": []any{change("remove", "greeting", map[string]any{"force": "yes"})}},
		"not an object":                         []any{"resourceVersion"},
	} {
		t.Run(name, func(t *testing.T) {
			client, api := typed(sampleConfigMap())
			request := configUpdate(t, input)
			_, err := call(t, configToken, client, request)
			var failure *resourcev2.ResourceOperationError
			require.ErrorAs(t, err, &failure)
			assert.Equal(t, "INVALID_REQUEST", failure.Code)
			assert.Empty(t, api.Actions(), "refused before anything is read")
		})
	}
}

func TestDataUpdateRefusesDataThatTheAPIServerWouldRefuseForItsSize(t *testing.T) {
	client, api := typed(sampleConfigMap())
	large := strings.Repeat("x", dataMaxBytes)
	_, err := call(t, configToken, client, configUpdate(t, map[string]any{"resourceVersion": "7", "changes": []any{change("set", "big", map[string]any{"encoding": "text", "value": large})}}))
	var failure *resourcev2.ResourceOperationError
	require.ErrorAs(t, err, &failure)
	assert.Equal(t, "RESOURCE_LIMIT", failure.Code)
	assert.True(t, resourcev2.IsWriteRefused(err), "nothing was sent, whatever the class")
	assert.Empty(t, updates(api, "configmaps"))
}

func TestDataUpdateAnswersARefusalWithTheTextOfItsClassAndNeverWhatTheServerSaid(t *testing.T) {
	const sentinel = "sentinel-server-words-91c0"
	for _, test := range []struct {
		name string
		err  error
		code string
	}{
		{"forbidden", apierrors.NewForbidden(schema.GroupResource{Resource: "secrets"}, revealedSecret, fmt.Errorf("%s", sentinel)), "FORBIDDEN"},
		{"invalid", apierrors.NewInvalid(schema.GroupKind{Kind: "Secret"}, revealedSecret, nil), "INVALID_REQUEST"},
		{"too large", apierrors.NewRequestEntityTooLargeError(sentinel), "RESOURCE_LIMIT"},
		{"gone", apierrors.NewNotFound(schema.GroupResource{Resource: "secrets"}, sentinel), "NOT_FOUND"},
	} {
		t.Run(test.name, func(t *testing.T) {
			client, api := typed(revealable())
			api.PrependReactor("update", "secrets", func(clienttesting.Action) (bool, runtime.Object, error) { return true, nil, test.err })
			_, err := call(t, secretsToken, client, secretUpdate(t, map[string]any{"resourceVersion": "7", "changes": []any{change("set", "password", map[string]any{"encoding": "text", "value": "x"})}}))
			var failure *resourcev2.ResourceOperationError
			require.ErrorAs(t, err, &failure)
			assert.Equal(t, test.code, failure.Code)
			assert.True(t, resourcev2.IsWriteRefused(err), "the cluster refused the only write")
			assert.NotContains(t, err.Error(), sentinel)
		})
	}
}

func TestDataUpdateLeavesNoKeyAndNoValueInItsTrail(t *testing.T) {
	core, logs := observer.New(zap.InfoLevel)
	restore := zap.ReplaceGlobals(zap.New(core))
	defer restore()

	client, api := typed(revealable())
	versioned(api, "secrets", "8")
	input := map[string]any{"resourceVersion": "7", "changes": []any{
		change("set", "sentinel-key-name-5c2e", map[string]any{"encoding": "text", "value": "sentinel-new-value-6d3f"}),
		change("remove", "token", map[string]any{"base": map[string]any{"encoding": "text", "value": "sentinel-token-52d0b8"}}),
	}}
	_, err := call(t, secretsToken, client, secretUpdate(t, input))
	require.NoError(t, err)
	_, err = call(t, secretsToken, client, secretUpdate(t, map[string]any{"resourceVersion": "7", "changes": []any{change("remove", "password", map[string]any{"base": map[string]any{"encoding": "text", "value": "wrong"}})}}))
	require.NoError(t, err)

	require.NotZero(t, logs.Len(), "a write of a Secret leaves a line to find it by")
	for _, entry := range logs.All() {
		encoded, marshalErr := json.Marshal(entry)
		require.NoError(t, marshalErr)
		for _, secret := range []string{"sentinel-key-name-5c2e", "sentinel-new-value-6d3f", "sentinel-token-52d0b8", "sentinel-password-7f3a9c", "sentinel-user-4b1d6e", "password", "token"} {
			assert.NotContains(t, string(encoded), secret, "a line of the trail")
		}
	}
	last := logs.All()[logs.Len()-1].ContextMap()
	assert.EqualValues(t, 1, last["changes"])
	assert.EqualValues(t, 1, last["conflicts"])
}

func TestDataUpdateOfASecretNeverSendsAValueItWasNotGiven(t *testing.T) {
	client, api := typed(revealable())
	versioned(api, "secrets", "8")
	request := secretUpdate(t, map[string]any{"resourceVersion": "7", "changes": []any{change("set", "password", map[string]any{"encoding": "text", "value": "rotated"})}})
	answer, err := call(t, secretsToken, client, request)
	require.NoError(t, err)
	encoded, marshalErr := json.Marshal(answer)
	require.NoError(t, marshalErr)
	requireNone(t, "the JSON of the answer", encoded, append(everyValueOfTheSecret(), "rotated"))
	wire, wireErr := resourcev2.ToProtoValue(answer)
	require.NoError(t, wireErr)
	message, protoErr := json.Marshal(wire)
	require.NoError(t, protoErr)
	requireNone(t, "the wire form of the answer", message, append(everyValueOfTheSecret(), "rotated"))
}

func TestDataAccessAsksTheClusterAboutUpdatingThisObject(t *testing.T) {
	for _, test := range []struct {
		name   string
		status authorizationv1.SubjectAccessReviewStatus
		want   bool
	}{
		{"allowed", authorizationv1.SubjectAccessReviewStatus{Allowed: true}, true},
		{"not allowed", authorizationv1.SubjectAccessReviewStatus{Allowed: false}, false},
		{"denied outright", authorizationv1.SubjectAccessReviewStatus{Allowed: true, Denied: true}, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			client, api := typed(sampleConfigMap())
			var asked *authorizationv1.SelfSubjectAccessReview
			api.PrependReactor("create", "selfsubjectaccessreviews", func(action clienttesting.Action) (bool, runtime.Object, error) {
				asked = action.(clienttesting.CreateAction).GetObject().(*authorizationv1.SelfSubjectAccessReview).DeepCopy()
				return true, &authorizationv1.SelfSubjectAccessReview{Status: test.status}, nil
			})
			request := dataRequest(t, configToken, configMapRef, configMapUID, dataAccessID, map[string]any{})
			answer, err := call(t, configToken, client, request)
			require.NoError(t, err)
			valid(t, configToken, request, &answer)
			assert.Equal(t, test.want, answer.Map["update"].Bool)
			require.NotNil(t, asked)
			assert.Equal(t, authorizationv1.ResourceAttributes{Namespace: configMapNS, Verb: "update", Version: "v1", Resource: "configmaps", Name: configMapRef}, *asked.Spec.ResourceAttributes)
		})
	}

	t.Run("for a Secret", func(t *testing.T) {
		client, api := typed(revealable())
		var asked *authorizationv1.SelfSubjectAccessReview
		api.PrependReactor("create", "selfsubjectaccessreviews", func(action clienttesting.Action) (bool, runtime.Object, error) {
			asked = action.(clienttesting.CreateAction).GetObject().(*authorizationv1.SelfSubjectAccessReview)
			return true, &authorizationv1.SelfSubjectAccessReview{Status: authorizationv1.SubjectAccessReviewStatus{Allowed: true}}, nil
		})
		_, err := call(t, secretsToken, client, dataRequest(t, secretsToken, revealedSecret, revealedUID, dataAccessID, map[string]any{}))
		require.NoError(t, err)
		assert.Equal(t, "secrets", asked.Spec.ResourceAttributes.Resource)
		assert.Equal(t, revealedNS, asked.Spec.ResourceAttributes.Namespace)
	})

	t.Run("and takes no parameters", func(t *testing.T) {
		client, api := typed(sampleConfigMap())
		_, err := call(t, configToken, client, dataRequest(t, configToken, configMapRef, configMapUID, dataAccessID, map[string]any{"verb": "delete"}))
		var failure *resourcev2.ResourceOperationError
		require.ErrorAs(t, err, &failure)
		assert.Equal(t, "INVALID_REQUEST", failure.Code)
		assert.Empty(t, api.Actions())
	})

	t.Run("and says when it could not ask", func(t *testing.T) {
		client, api := typed(sampleConfigMap())
		api.PrependReactor("create", "selfsubjectaccessreviews", func(clienttesting.Action) (bool, runtime.Object, error) {
			return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: "selfsubjectaccessreviews"}, "", fmt.Errorf("no"))
		})
		_, err := call(t, configToken, client, dataRequest(t, configToken, configMapRef, configMapUID, dataAccessID, map[string]any{}))
		var failure *resourcev2.ResourceOperationError
		require.ErrorAs(t, err, &failure)
		assert.Equal(t, "FORBIDDEN", failure.Code)
	})
}
