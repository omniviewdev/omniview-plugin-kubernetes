package resource

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
	"go.uber.org/zap"
	"go.uber.org/zap/zaptest/observer"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/fake"
	clienttesting "k8s.io/client-go/testing"
)

// The one deliberate read of a Secret's value: `kubernetes.secret-value.v1` answers ONE key of ONE Secret to a person who pressed Reveal, and nothing else. These tests hold it to what SEC1 and the container views design (section 8)
// promise: one key and no other, read from the cluster each time (nothing kept, nothing served from a cache), only for the incarnation the person was shown, an error that never carries a value, and a trail that has ids and
// an outcome and nothing that could be read back as a value or as the name of a key. Each Secret value names itself, so that a scan of any byte the action produces finds it.

const (
	secretValueID  = "kubernetes.secret-value.v1"
	revealedUID    = "uid-shop-credentials"
	revealedNS     = "shop"
	revealedSecret = "credentials"
)

// revealable is a Secret of the cluster: text keys that name themselves, a key of bytes that are no text, and an empty one.
func revealable() *corev1.Secret {
	return &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: revealedSecret, Namespace: revealedNS, UID: revealedUID, ResourceVersion: "7"},
		Type:       corev1.SecretTypeOpaque,
		Data: map[string][]byte{
			"username": []byte("sentinel-user-4b1d6e"),
			"password": []byte("sentinel-password-7f3a9c"),
			"token":    []byte("sentinel-token-52d0b8"),
			"blob":     binaryBlob,
			"blank":    {},
		},
	}
}

func revealRequest(t *testing.T, key string) resourcev2.ActionRequest {
	t.Helper()
	uid := revealedUID
	return resourcev2.ActionRequest{
		Route:     resourcev2.AccessRoute{Connection: "route"},
		Reference: resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{Provider: "kubernetes", Authority: "authority", Type: secretsToken, ID: revealedSecret, Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: revealedNS}}}, Incarnation: &uid},
		Action:    secretValueID,
		Input:     editorTestValue(t, map[string]any{"key": key, "namespace": revealedNS}),
	}
}

// reveal asks the plugin's registration of the Secrets, as the host does, for the action.
func reveal(t *testing.T, client *clients.ClientSet, request resourcev2.ActionRequest) (resourcev2.Value, error) {
	t.Helper()
	return revealWith(t, context.Background(), client, request)
}

func revealWith(t *testing.T, ctx context.Context, client *clients.ClientSet, request resourcev2.ActionRequest) (resourcev2.Value, error) {
	t.Helper()
	registrations, _ := secretsRegistrations(t)
	registration, ok := registrations[secretsToken]
	require.True(t, ok)
	require.NotNil(t, registration.Action)
	return registration.Action(ctx, client, request)
}

func typed(objects ...runtime.Object) (*clients.ClientSet, *fake.Clientset) {
	typedClient := fake.NewSimpleClientset(objects...)
	return &clients.ClientSet{KubeClient: typedClient}, typedClient
}

// everyValueOfTheSecret is every form in which the value of any key of the Secret could be found in a byte the action produces.
func everyValueOfTheSecret(only ...string) []string {
	held := revealable().Data
	var found []string
	for key, value := range held {
		if len(only) > 0 && !contains(only, key) {
			continue
		}
		if len(value) > 8 {
			found = append(found, needles(value)...)
		}
	}
	return found
}

func contains(list []string, want string) bool {
	for _, item := range list {
		if item == want {
			return true
		}
	}
	return false
}

func requireNone(t *testing.T, what string, haystack []byte, needlesOf []string) {
	t.Helper()
	for _, needle := range needlesOf {
		if bytes.Contains(haystack, []byte(needle)) {
			t.Errorf("%s holds %q...", what, needle[:min(len(needle), 12)])
		}
	}
}

func secretGets(typedClient *fake.Clientset) int {
	gets := 0
	for _, action := range typedClient.Actions() {
		if action.GetVerb() == "get" && action.GetResource().Resource == "secrets" {
			gets++
		}
	}
	return gets
}

func apiCalls(typedClient *fake.Clientset) int { return len(typedClient.Actions()) }

func TestSecretValueIsDeclaredOnTheCoreSecretsAndOnNothingElse(t *testing.T) {
	registrations, _ := secretsRegistrations(t)
	for token, registration := range registrations {
		var declared *sdkaction.Descriptor
		for index := range registration.Actions {
			if registration.Actions[index].ID == secretValueID {
				declared = &registration.Actions[index]
			}
		}
		if token != secretsToken {
			assert.Nil(t, declared, "%s must not offer to reveal a value", token)
			continue
		}
		require.NotNil(t, declared, "the Secrets offer the action")
		assert.Equal(t, sdkaction.ScopeInstance, declared.Scope, "one Secret, never the type")
		assert.Equal(t, sdkaction.EffectRead, declared.Effect)
		assert.Equal(t, "access", declared.Group)
		assert.Equal(t, int32(60), declared.Order)
		require.NotNil(t, declared.Presentation)
		require.NotNil(t, declared.Presentation.Agent)
		assert.False(t, *declared.Presentation.Agent, "revealed credentials must not be offered to agents")
		assert.False(t, declared.AgentEligible())
		require.NotNil(t, declared.Confirmation, "a sensitive read still requires confirmation")
		assert.False(t, declared.Streaming)
		require.NotNil(t, declared.ParamsSchema)
		assert.Equal(t, []string{"key", "namespace"}, declared.ParamsSchema.Required)
		assert.Equal(t, sdkaction.SchemaString, declared.ParamsSchema.Properties["key"].Type)
		require.NotNil(t, declared.OutputSchema)
		assert.ElementsMatch(t, []string{"key", "size", "encoding", "value"}, declared.OutputSchema.Required)
		assert.Equal(t, []string{"base64"}, declared.OutputSchema.Properties["encoding"].Enum)
		assert.Equal(t, sdkaction.SchemaInteger, declared.OutputSchema.Properties["size"].Type)
		assert.NoError(t, sdkaction.ValidateSchema(*declared.ParamsSchema))
		assert.NoError(t, sdkaction.ValidateSchema(*declared.OutputSchema))
	}

	// A kind of another group that is called `secrets` is no Secret, and a connection that cannot `get` Secrets offers nothing to read one with.
	other := editorTestBinding("example.io", "v1", "secrets", "Secret", true)
	for _, descriptor := range editorActionDescriptors(other) {
		assert.NotEqual(t, secretValueID, descriptor.ID, "a kind of another group")
	}
	core := editorTestBinding("", "v1", "secrets", "Secret", true)
	core.API.Verbs = metav1.Verbs{"list", "watch"}
	for _, descriptor := range editorActionDescriptors(core) {
		assert.NotEqual(t, secretValueID, descriptor.ID, "no get verb")
	}
}

func TestSecretValueAnswersTheOneKeyAskedFor(t *testing.T) {
	held := revealable().Data
	for _, key := range []string{"password", "username", "token", "blob", "blank"} {
		t.Run(key, func(t *testing.T) {
			client, _ := typed(revealable())
			result, err := reveal(t, client, revealRequest(t, key))
			require.NoError(t, err)

			// exactly what the output schema names, and the key and the bytes asked for
			require.Equal(t, "map", result.Kind)
			assert.Len(t, result.Map, 4, "key, size, encoding and value: nothing else of the Secret")
			assert.Equal(t, key, result.Map["key"].String)
			assert.Equal(t, "base64", result.Map["encoding"].String)
			assert.Equal(t, fmt.Sprint(len(held[key])), result.Map["size"].Int)
			decoded, decodeErr := base64.StdEncoding.DecodeString(result.Map["value"].String)
			require.NoError(t, decodeErr)
			assert.True(t, bytes.Equal(held[key], decoded), "the bytes of the key, whatever they are")

			// no other key's value, in any form, is in any byte the plugin sends for it
			others := make([]string, 0, len(held))
			for other := range held {
				if other != key {
					others = append(others, other)
				}
			}
			encoded, marshalErr := json.Marshal(result)
			require.NoError(t, marshalErr)
			requireNone(t, "the JSON of the answer", encoded, everyValueOfTheSecret(others...))
			wire, wireErr := resourcev2.ToProtoValue(result)
			require.NoError(t, wireErr)
			message, protoErr := json.Marshal(wire)
			require.NoError(t, protoErr)
			requireNone(t, "the wire form of the answer", message, everyValueOfTheSecret(others...))

			// the host checks the answer against the declared schema: it must pass
			registrations, _ := secretsRegistrations(t)
			for _, descriptor := range registrations[secretsToken].Actions {
				if descriptor.ID == secretValueID {
					assert.NoError(t, resourcev2.ValidateActionInput(descriptor, revealRequest(t, key).Input))
					assert.NoError(t, resourcev2.ValidateActionOutput(descriptor, result))
				}
			}
		})
	}
}

func TestSecretValueNeedsTheIncarnationOfTheSecretThePersonSaw(t *testing.T) {
	empty, other := "", "uid-shop-replaced"
	for _, test := range []struct {
		name        string
		incarnation *string
		code        string
		reads       int
	}{
		{"none: a Secret deleted and made again under its name would be revealed to a page that showed the old one", nil, "INVALID_REQUEST", 0},
		{"empty", &empty, "INVALID_REQUEST", 0},
		{"another Secret's", &other, "CONFLICT", 1},
	} {
		t.Run(test.name, func(t *testing.T) {
			client, typedClient := typed(revealable())
			request := revealRequest(t, "password")
			request.Reference.Incarnation = test.incarnation
			result, err := reveal(t, client, request)
			require.Error(t, err)
			assert.Equal(t, test.code, resourcev2.ErrorCode(err))
			assert.Empty(t, result.Kind, "no value is handed back with a refusal")
			assert.Equal(t, test.reads, secretGets(typedClient), "a request without an incarnation reads nothing")
			requireNone(t, "the error", []byte(fmt.Sprintf("%v %+v", err, err)), everyValueOfTheSecret())
		})
	}

	client, _ := typed(revealable())
	_, err := reveal(t, client, revealRequest(t, "password"))
	assert.NoError(t, err, "the incarnation that was shown is the one that is read")
}

// The page shows a Secret at a version: its size, and the key it asked for. The action reads the latest, so a value of a newer version could be shown beside the size of an older one until the watch catches up. A request may say the version it
// was shown, and the value is then handed out only for that version; a request that says none is not refused (a caller that reads the latest wants the latest).
func TestSecretValueHandsOutTheVersionThePersonSawWhenItIsGiven(t *testing.T) {
	for _, test := range []struct {
		name    string
		version any
		code    string
	}{
		{"the version that was shown", "7", ""},
		{"a newer one than the page has: the value would stand beside the size of an older Secret", "6", "CONFLICT"},
		{"an older one", "8", "CONFLICT"},
		{"not a version", "", "INVALID_REQUEST"},
		{"not a string", int64(7), "INVALID_REQUEST"},
	} {
		t.Run(test.name, func(t *testing.T) {
			client, typedClient := typed(revealable())
			request := revealRequest(t, "password")
			request.Input = editorTestValue(t, map[string]any{"namespace": revealedNS, "key": "password", "resourceVersion": test.version})
			result, err := reveal(t, client, request)
			if test.code == "" {
				require.NoError(t, err)
				assert.Equal(t, base64.StdEncoding.EncodeToString([]byte("sentinel-password-7f3a9c")), result.Map["value"].String)
				return
			}
			require.Error(t, err)
			assert.Equal(t, test.code, resourcev2.ErrorCode(err))
			assert.Empty(t, result.Kind, "no value is handed back with a refusal")
			requireNone(t, "the error", []byte(fmt.Sprintf("%v %+v", err, err)), everyValueOfTheSecret())
			if test.code == "INVALID_REQUEST" {
				assert.Zero(t, apiCalls(typedClient), "a version that is none is refused before anything is read")
			}
		})
	}

	registrations, _ := secretsRegistrations(t)
	for _, descriptor := range registrations[secretsToken].Actions {
		if descriptor.ID == secretValueID {
			assert.Equal(t, sdkaction.SchemaString, descriptor.ParamsSchema.Properties["resourceVersion"].Type)
			assert.Equal(t, []string{"key", "namespace"}, descriptor.ParamsSchema.Required, "the version is a precondition a caller may add, never one it must")
		}
	}
}

func TestSecretValueReadsTheClusterEveryTimeAndKeepsNothing(t *testing.T) {
	client, typedClient := typed(revealable())
	registrations, _ := secretsRegistrations(t)
	action := registrations[secretsToken].Action

	first, err := action(context.Background(), client, revealRequest(t, "password"))
	require.NoError(t, err)
	assert.Equal(t, base64.StdEncoding.EncodeToString([]byte("sentinel-password-7f3a9c")), first.Map["value"].String)

	// the Secret changes in the cluster between two presses: the second answer is the cluster's, not the first one's
	changed := revealable()
	changed.Data["password"] = []byte("sentinel-rotated-91e0c4")
	changed.ResourceVersion = "8"
	require.NoError(t, typedClient.Tracker().Update(schema.GroupVersionResource{Version: "v1", Resource: "secrets"}, changed, revealedNS))
	second, err := action(context.Background(), client, revealRequest(t, "password"))
	require.NoError(t, err)
	assert.Equal(t, base64.StdEncoding.EncodeToString([]byte("sentinel-rotated-91e0c4")), second.Map["value"].String)
	assert.Equal(t, 2, secretGets(typedClient), "two presses are two reads of the cluster")

	// and the same press twice reads twice: nothing is shared between two calls
	_, err = action(context.Background(), client, revealRequest(t, "password"))
	require.NoError(t, err)
	assert.Equal(t, 3, secretGets(typedClient))

	// the read is the API server's: not the informer cache the sources fill (which holds whole Secrets), not a listing. A client that has the typed API and nothing else is enough, and no list or watch is made.
	for _, action := range typedClient.Actions() {
		assert.Equal(t, "get", action.GetVerb(), "only point reads")
	}
}

func TestSecretValueRefusesWhatIsNotOneKeyOfOneSecret(t *testing.T) {
	longKey := strings.Repeat("k", 254)
	for _, test := range []struct {
		name   string
		mutate func(*testing.T, *resourcev2.ActionRequest)
	}{
		{"no input at all", func(t *testing.T, request *resourcev2.ActionRequest) { request.Input = resourcev2.Value{} }},
		{"no key", func(t *testing.T, request *resourcev2.ActionRequest) {
			request.Input = editorTestValue(t, map[string]any{"namespace": revealedNS})
		}},
		{"an empty key", func(t *testing.T, request *resourcev2.ActionRequest) {
			request.Input = editorTestValue(t, map[string]any{"namespace": revealedNS, "key": ""})
		}},
		{"a key that is no string", func(t *testing.T, request *resourcev2.ActionRequest) {
			request.Input = editorTestValue(t, map[string]any{"namespace": revealedNS, "key": int64(1)})
		}},
		{"a list of keys: one key, never several", func(t *testing.T, request *resourcev2.ActionRequest) {
			request.Input = editorTestValue(t, map[string]any{"namespace": revealedNS, "key": []any{"password", "token"}})
		}},
		{"a second member: the input is the key and nothing else", func(t *testing.T, request *resourcev2.ActionRequest) {
			request.Input = editorTestValue(t, map[string]any{"namespace": revealedNS, "key": "password", "all": true})
		}},
		{"another namespace than that of the Secret: the question named it", func(t *testing.T, request *resourcev2.ActionRequest) {
			request.Input = editorTestValue(t, map[string]any{"namespace": "another", "key": "password"})
		}},
		{"an input that is no object", func(t *testing.T, request *resourcev2.ActionRequest) {
			request.Input = editorTestValue(t, "password")
		}},
		{"a key that no Secret has: a path, a space, a wildcard", func(t *testing.T, request *resourcev2.ActionRequest) {
			request.Input = editorTestValue(t, map[string]any{"namespace": revealedNS, "key": "../password"})
		}},
		{"a key longer than the API allows", func(t *testing.T, request *resourcev2.ActionRequest) {
			request.Input = editorTestValue(t, map[string]any{"namespace": revealedNS, "key": longKey})
		}},
		{"the type and not an instance", func(t *testing.T, request *resourcev2.ActionRequest) {
			request.Reference = resourcev2.ResourceReference{}
			namespaces := []string{revealedNS}
			request.TypeTarget = &resourcev2.TypeActionTarget{Provider: "kubernetes", Authority: "authority", Type: secretsToken, Scope: resourcev2.QueryScope{{Dimension: "namespace", Match: resourcev2.ScopeOneOf, Values: &namespaces}}}
		}},
		{"no namespace", func(t *testing.T, request *resourcev2.ActionRequest) { request.Reference.Address.Scope = nil }},
		{"no name", func(t *testing.T, request *resourcev2.ActionRequest) { request.Reference.Address.ID = "" }},
	} {
		t.Run(test.name, func(t *testing.T) {
			client, typedClient := typed(revealable())
			request := revealRequest(t, "password")
			test.mutate(t, &request)
			result, err := reveal(t, client, request)
			require.Error(t, err)
			assert.Equal(t, "INVALID_REQUEST", resourcev2.ErrorCode(err))
			assert.Empty(t, result.Kind)
			assert.Zero(t, apiCalls(typedClient), "a request that is not one key of one Secret reaches no API")
		})
	}
}

func TestSecretValueSaysWhenTheSecretOrTheKeyIsNotThere(t *testing.T) {
	client, _ := typed()
	_, err := reveal(t, client, revealRequest(t, "password"))
	assert.Equal(t, "NOT_FOUND", resourcev2.ErrorCode(err), "no such Secret")

	client, _ = typed(revealable())
	result, err := reveal(t, client, revealRequest(t, "no-such-key"))
	assert.Equal(t, "NOT_FOUND", resourcev2.ErrorCode(err), "no such key")
	assert.Empty(t, result.Kind)
	requireNone(t, "the error", []byte(fmt.Sprintf("%v", err)), everyValueOfTheSecret())
	assert.NotContains(t, err.Error(), "no-such-key", "the text of a refusal is fixed")
}

// An error is public text: a person's page shows it and a log keeps it, and what the API server said may carry anything, so it is replaced by a fixed text for its class. The Secret's own values are planted in everything the server says.
func TestSecretValueErrorsCarryNoValue(t *testing.T) {
	leak := "sentinel-password-7f3a9c sentinel-user-4b1d6e " + base64.StdEncoding.EncodeToString([]byte("sentinel-password-7f3a9c"))
	secrets := schema.GroupResource{Resource: "secrets"}
	for _, test := range []struct {
		name string
		err  error
		code string
	}{
		{"denied", apierrors.NewForbidden(secrets, revealedSecret, errors.New(leak)), "FORBIDDEN"},
		{"not signed in: the host reads UNAUTHORIZED as a login to renew, and FORBIDDEN as a refusal of this Secret", apierrors.NewUnauthorized(leak), "UNAUTHORIZED"},
		{"the server failed", apierrors.NewInternalError(errors.New(leak)), "UNAVAILABLE"},
		{"the server is away", apierrors.NewServiceUnavailable(leak), "UNAVAILABLE"},
		{"a transport failure", errors.New(leak), "UNAVAILABLE"},
		{"gone", apierrors.NewNotFound(secrets, leak), "NOT_FOUND"},
	} {
		t.Run(test.name, func(t *testing.T) {
			client, typedClient := typed(revealable())
			typedClient.PrependReactor("get", "secrets", func(clienttesting.Action) (bool, runtime.Object, error) {
				return true, nil, test.err
			})
			result, err := reveal(t, client, revealRequest(t, "password"))
			require.Error(t, err)
			assert.Equal(t, test.code, resourcev2.ErrorCode(err))
			assert.Empty(t, result.Kind)
			for _, shape := range []string{err.Error(), fmt.Sprintf("%v", err), fmt.Sprintf("%+v", err), fmt.Sprintf("%#v", err)} {
				for _, planted := range append(everyValueOfTheSecret(), "sentinel-") {
					assert.NotContains(t, shape, planted, "the error carries what the server said")
				}
			}
		})
	}
}

func TestSecretValueDoesNotStartForAContextThatIsOver(t *testing.T) {
	client, typedClient := typed(revealable())
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	result, err := revealWith(t, ctx, client, revealRequest(t, "password"))
	require.Error(t, err)
	assert.ErrorIs(t, err, context.Canceled)
	assert.Empty(t, result.Kind)
	assert.Zero(t, apiCalls(typedClient), "a press that was withdrawn reads nothing")
}

func TestSecretValueNeedsTheTypedClient(t *testing.T) {
	for _, client := range []*clients.ClientSet{nil, {}} {
		result, err := reveal(t, client, revealRequest(t, "password"))
		assert.Equal(t, "UNAVAILABLE", resourcev2.ErrorCode(err))
		assert.Empty(t, result.Kind)
	}
}

// What the plugin leaves of a reveal (its log and its span) is the ids of what was read and how it ended: not a value in any form, not the key that was asked for and not the text of anything an error said.
func TestSecretValueTrailHasIdsAndOutcomeOnly(t *testing.T) {
	core, logs := observer.New(zap.DebugLevel)
	restore := zap.ReplaceGlobals(zap.New(core))
	t.Cleanup(restore)
	exporter := captureSpans(t)

	leak := "sentinel-password-7f3a9c"
	client, typedClient := typed(revealable())
	_, err := reveal(t, client, revealRequest(t, "password"))
	require.NoError(t, err)
	_, err = reveal(t, client, revealRequest(t, "no-such-key"))
	require.Error(t, err)
	typedClient.PrependReactor("get", "secrets", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: "secrets"}, revealedSecret, errors.New(leak))
	})
	_, err = reveal(t, client, revealRequest(t, "password"))
	require.Error(t, err)

	spans := exporter.GetSpans()
	var revealSpans []map[string]string
	for _, span := range spans {
		if strings.Contains(span.Name, "secret") {
			revealSpans = append(revealSpans, spanAttributes(span))
		}
	}
	require.Len(t, revealSpans, 3, "one span for each press: %v", spanNames(spans))

	var trail strings.Builder
	for _, entry := range logs.All() {
		fmt.Fprintf(&trail, "%s %v\n", entry.Message, entry.ContextMap())
	}
	for _, attributes := range revealSpans {
		fmt.Fprintf(&trail, "%v\n", attributes)
	}
	text := trail.String()
	for _, planted := range append(everyValueOfTheSecret(), "sentinel-", "password", "no-such-key") {
		assert.NotContains(t, text, planted, "the trail of a reveal")
	}

	// what the span says: how it ended, never which Secret or connection or kind (that stays on the local log line)
	outcomes := []string{}
	for _, attributes := range revealSpans {
		for _, key := range []string{"connection", "resource.id", "resource.namespace", "resource.type", "omniview.resource.kind_class"} {
			assert.NotContains(t, attributes, key)
		}
		assert.NotContains(t, fmt.Sprint(attributes), revealedSecret)
		outcomes = append(outcomes, attributes["outcome"])
	}
	assert.Equal(t, []string{"success", "failure", "failure"}, outcomes)
	var said []string
	for _, entry := range logs.All() {
		if strings.Contains(entry.Message, "secret") {
			said = append(said, fmt.Sprint(entry.ContextMap()["outcome"]))
			assert.Equal(t, revealedSecret, entry.ContextMap()["resource_id"])
			assert.Equal(t, revealedNS, entry.ContextMap()["namespace"])
		}
	}
	assert.Equal(t, []string{"success", "failure", "failure"}, said, "one line for each press, at a level an operator sees")
}

func spanNames(spans tracetest.SpanStubs) string {
	names := make([]string, 0, len(spans))
	for _, span := range spans {
		names = append(names, span.Name)
	}
	return strings.Join(names, ",")
}
