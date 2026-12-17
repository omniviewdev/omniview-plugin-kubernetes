package resource

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"go.uber.org/zap/zaptest/observer"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	clienttesting "k8s.io/client-go/testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
)

// `kubernetes.data-inspect.v1` describes what the keys of a ConfigMap or a Secret hold without saying anything that is secret. These tests hold it to what its comment promises: what it answers (certificates, chains, key types and matches, registries, token claims), what it never
// answers (a private key, a password, a token, in any form), that it reads the cluster each time and only for the incarnation the person was shown, that its errors carry nothing the server said, and that its trail is ids and an outcome. The secrets name themselves,
// so that a scan of any byte the action produces finds them.

const (
	inspectID        = "kubernetes.data-inspect.v1"
	inspectedSecret  = "tls-credentials"
	inspectedUID     = "uid-inspected"
	inspectedVersion = "41"
	certFixtures     = "../../certinfo/testdata"
)

var updateCertificateGoldens = flag.Bool("update-certificate-goldens", false, "rewrite the JSON the page's tests read of what the action answers (ui/src/certs/fixtures)")

func certFixture(t testing.TB, name string) []byte {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(certFixtures, name))
	require.NoError(t, err)
	return data
}

// seededPrivateKey is the private key of the TLS pair fixture, derived from the seed the fixture's tests use: it is in no file.
func seededPrivateKey(seed string) ed25519.PrivateKey {
	sum := sha256.Sum256([]byte(seed))
	return ed25519.NewKeyFromSeed(sum[:])
}

func pkcs8PEM(t testing.TB, key ed25519.PrivateKey) []byte {
	t.Helper()
	der, err := x509.MarshalPKCS8PrivateKey(key)
	require.NoError(t, err)
	return pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})
}

func inspectedObject(name string, secretType corev1.SecretType, data map[string][]byte) *corev1.Secret {
	return &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: revealedNS, UID: inspectedUID, ResourceVersion: inspectedVersion},
		Type:       secretType,
		Data:       data,
	}
}

func inspectedConfigMap(name string, data map[string]string, binary map[string][]byte) *corev1.ConfigMap {
	return &corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: revealedNS, UID: inspectedUID, ResourceVersion: inspectedVersion},
		Data:       data,
		BinaryData: binary,
	}
}

func inspectRequest(t testing.TB, resourceType, name string) resourcev2.ActionRequest {
	t.Helper()
	uid := inspectedUID
	return resourcev2.ActionRequest{
		Route:     resourcev2.AccessRoute{Connection: "route"},
		Reference: resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{Provider: "kubernetes", Authority: "authority", Type: resourceType, ID: name, Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: revealedNS}}}, Incarnation: &uid},
		Action:    inspectID,
		Input:     editorTestValue(t, map[string]any{}),
	}
}

func inspect(t *testing.T, client *clients.ClientSet, request resourcev2.ActionRequest) (resourcev2.Value, error) {
	t.Helper()
	return inspectWith(t, context.Background(), client, request)
}

func inspectWith(t *testing.T, ctx context.Context, client *clients.ClientSet, request resourcev2.ActionRequest) (resourcev2.Value, error) {
	t.Helper()
	registrations, _ := secretsRegistrations(t)
	token := request.Reference.Address.Type
	if request.TypeTarget != nil {
		token = request.TypeTarget.Type
	}
	registration, ok := registrations[token]
	require.True(t, ok, token)
	require.NotNil(t, registration.Action)
	return registration.Action(ctx, client, request)
}

// answerOf is the answer as the page reads it: the JSON of the value.
func answerOf(t testing.TB, value resourcev2.Value) map[string]any {
	t.Helper()
	require.Equal(t, "map", value.Kind)
	native, err := resourcev2.NativeFromValue(value)
	require.NoError(t, err)
	answer, ok := native.(map[string]any)
	require.True(t, ok)
	return answer
}

func listOf(t testing.TB, value any) []any {
	t.Helper()
	list, ok := value.([]any)
	require.True(t, ok, "%v is no list", value)
	return list
}

func mapOf(t testing.TB, value any) map[string]any {
	t.Helper()
	m, ok := value.(map[string]any)
	require.True(t, ok, "%v is no map", value)
	return m
}

// sourceNamed is the source of a key in an answer.
func sourceNamed(t testing.TB, answer map[string]any, key string) map[string]any {
	t.Helper()
	for _, item := range listOf(t, answer["sources"]) {
		if source := mapOf(t, item); source["key"] == key {
			return source
		}
	}
	t.Fatalf("no source for %s", key)
	return nil
}

func blocksOf(t testing.TB, source map[string]any) []any {
	t.Helper()
	return listOf(t, mapOf(t, source["bundle"])["blocks"])
}

func TestDataInspectIsDeclaredForTheCoreSecretsAndConfigMapsAndNothingElse(t *testing.T) {
	registrations, _ := secretsRegistrations(t)
	for token, registration := range registrations {
		var declared *sdkaction.Descriptor
		for index := range registration.Actions {
			if registration.Actions[index].ID == inspectID {
				declared = &registration.Actions[index]
			}
		}
		require.NotNil(t, declared, "%s offers the action", token)
		assert.Equal(t, sdkaction.ScopeInstance, declared.Scope, "one object, never the type")
		assert.Equal(t, sdkaction.EffectRead, declared.Effect)
		assert.True(t, declared.Hidden, "a protocol for the page, not an action in a menu")
		assert.False(t, declared.AgentEligible())
		require.NotNil(t, declared.Presentation)
		require.NotNil(t, declared.Presentation.Agent)
		assert.False(t, *declared.Presentation.Agent)
		assert.Nil(t, declared.Confirmation, "what it hands out is public: a certificate is what its holder gives to anyone who connects")
		assert.False(t, declared.Streaming)
		assert.True(t, declared.Idempotent)
		require.NotNil(t, declared.ParamsSchema)
		assert.Empty(t, declared.ParamsSchema.Properties, "it takes no input")
		require.NotNil(t, declared.ParamsSchema.AdditionalProperties)
		assert.False(t, *declared.ParamsSchema.AdditionalProperties)
		require.NotNil(t, declared.OutputSchema)
		assert.ElementsMatch(t, []string{"resourceVersion", "sources"}, declared.OutputSchema.Required)
		assert.NoError(t, sdkaction.ValidateSchema(*declared.ParamsSchema))
		assert.NoError(t, sdkaction.ValidateSchema(*declared.OutputSchema))
	}

	// A kind of another group that is called `secrets` is no Secret, and a connection that cannot `get` has nothing to read with.
	other := editorTestBinding("example.io", "v1", "secrets", "Secret", true)
	for _, descriptor := range editorActionDescriptors(other) {
		assert.NotEqual(t, inspectID, descriptor.ID, "a kind of another group")
	}
	for _, kind := range []struct{ plural, name string }{{"secrets", "Secret"}, {"configmaps", "ConfigMap"}} {
		core := editorTestBinding("", "v1", kind.plural, kind.name, true)
		core.API.Verbs = metav1.Verbs{"list", "watch"}
		for _, descriptor := range editorActionDescriptors(core) {
			assert.NotEqual(t, inspectID, descriptor.ID, "no get verb: %s", kind.plural)
		}
		core.API.Verbs = metav1.Verbs{"get"}
		found := false
		for _, descriptor := range editorActionDescriptors(core) {
			found = found || descriptor.ID == inspectID
		}
		assert.True(t, found, kind.plural)
	}
}

// tlsPairSecret is a TLS Secret whose key belongs to its certificate: the leaf and its issuer, and the key of the seed.
func tlsPairSecret(t testing.TB, seed string) *corev1.Secret {
	return inspectedObject(inspectedSecret, corev1.SecretTypeTLS, map[string][]byte{
		corev1.TLSCertKey:       certFixture(t, "tls-pair-chain.pem"),
		corev1.TLSPrivateKeyKey: pkcs8PEM(t, seededPrivateKey(seed)),
	})
}

func TestDataInspectDescribesATLSSecretAndTiesItsKeyToItsCertificateWithoutCarryingTheKey(t *testing.T) {
	client, _ := typed(tlsPairSecret(t, "tls pair leaf"))
	value, err := inspect(t, client, inspectRequest(t, secretsType, inspectedSecret))
	require.NoError(t, err)
	answer := answerOf(t, value)

	assert.Equal(t, inspectedVersion, answer["resourceVersion"])
	assert.Equal(t, "kubernetes.io/tls", answer["type"])
	require.Len(t, listOf(t, answer["sources"]), 2)

	chain := sourceNamed(t, answer, "tls.crt")
	blocks := blocksOf(t, chain)
	require.Len(t, blocks, 2)
	leaf := mapOf(t, mapOf(t, blocks[0])["certificate"])
	assert.Equal(t, "CN=pair.example.com,O=Example Corp", mapOf(t, leaf["subject"])["text"])
	assert.Equal(t, "leaf-first", mapOf(t, mapOf(t, chain["bundle"])["chain"])["order"])

	keyBlock := mapOf(t, blocksOf(t, sourceNamed(t, answer, "tls.key"))[0])
	assert.Equal(t, "privateKey", keyBlock["kind"])
	private := mapOf(t, keyBlock["privateKey"])
	assert.Equal(t, "Ed25519", private["algorithm"])
	assert.Equal(t, "PKCS#8", private["format"])
	assert.Equal(t, []any{map[string]any{"key": "tls.crt", "block": int64(0)}}, private["matches"], "the key is the private half of the certificate in tls.crt")
	assert.Equal(t, mapOf(t, leaf["publicKey"])["sha256"], private["sha256"])
	assert.NotContains(t, keyBlock, "pem", "a private key is not exported")

	// Nothing of the key, in any form, is in what the plugin sends: not as the SDK's value, not as JSON, not on the wire.
	seed := seededPrivateKey("tls pair leaf")
	der, err := x509.MarshalPKCS8PrivateKey(seed)
	require.NoError(t, err)
	secrets := [][]byte{der, seed.Seed(), []byte(seed), pkcs8PEM(t, seed)}
	asJSON, err := json.Marshal(value)
	require.NoError(t, err)
	wire, err := resourcev2.ToProtoValue(value)
	require.NoError(t, err)
	onTheWire, err := json.Marshal(wire)
	require.NoError(t, err)
	for what, text := range map[string]string{"the value": fmt.Sprintf("%#v", value), "its JSON": string(asJSON), "its wire form": string(onTheWire)} {
		for _, secret := range secrets {
			assertNoneOf(t, what, text, secret)
		}
	}

	// The host checks the answer against the declared schema: it must pass.
	registrations, _ := secretsRegistrations(t)
	for _, descriptor := range registrations[secretsType].Actions {
		if descriptor.ID == inspectID {
			request := inspectRequest(t, secretsType, inspectedSecret)
			assert.NoError(t, resourcev2.ValidateActionInput(descriptor, request.Input))
			assert.NoError(t, resourcev2.ValidateActionOutput(descriptor, value))
		}
	}
}

// assertNoneOf fails when the text holds the secret as its base64, its hex, or the text itself.
func assertNoneOf(t testing.TB, what, text string, secret []byte) {
	t.Helper()
	forms := []string{base64.StdEncoding.EncodeToString(secret), fmt.Sprintf("%x", secret), strings.ToUpper(fmt.Sprintf("%x", secret))}
	if len(secret) >= 12 {
		forms = append(forms, base64.StdEncoding.EncodeToString(secret)[:24], fmt.Sprintf("%X", secret[:12]), fmt.Sprintf("%x", secret[:12]))
	}
	for _, form := range forms {
		if strings.Contains(text, form) {
			t.Fatalf("%s holds a secret as %.12q...", what, form)
		}
	}
}

func TestDataInspectSaysWhenTheKeyDoesNotBelongToTheCertificate(t *testing.T) {
	client, _ := typed(tlsPairSecret(t, "a different key"))
	value, err := inspect(t, client, inspectRequest(t, secretsType, inspectedSecret))
	require.NoError(t, err)
	private := mapOf(t, mapOf(t, blocksOf(t, sourceNamed(t, answerOf(t, value), "tls.key"))[0])["privateKey"])
	assert.NotContains(t, private, "matches", "it belongs to no certificate here")
	assert.NotEmpty(t, private["sha256"])
}

func TestDataInspectSendsOnlyTheKeysThatHoldSomethingItReads(t *testing.T) {
	opaque := inspectedObject("opaque", corev1.SecretTypeOpaque, map[string][]byte{
		"ca.crt":      certFixture(t, "real-letsencrypt.pem"),
		"config.json": []byte(`{"user":"sentinel-user-4b1d6e","password":"sentinel-password-7f3a9c"}`),
		"blob":        append([]byte{0x00, 0x01, 0x02}, bytes.Repeat([]byte{0xfe}, 40)...),
		"notes.txt":   []byte("remember to rotate sentinel-notes-91e0c4"),
		"empty":       {},
	})
	client, _ := typed(opaque)
	value, err := inspect(t, client, inspectRequest(t, secretsType, "opaque"))
	require.NoError(t, err)
	answer := answerOf(t, value)

	sources := listOf(t, answer["sources"])
	require.Len(t, sources, 1, "the keys that hold no certificate, request or key are not named: a Secret's key names are not sent for the asking")
	assert.Equal(t, "ca.crt", mapOf(t, sources[0])["key"])
	assert.Len(t, blocksOf(t, mapOf(t, sources[0])), strings.Count(string(certFixture(t, "real-letsencrypt.pem")), "BEGIN CERTIFICATE"))
	assert.Equal(t, "Opaque", answer["type"])
	out, err := json.Marshal(value)
	require.NoError(t, err)
	for _, planted := range []string{"config.json", "notes.txt", "blob", "sentinel-"} {
		assert.NotContains(t, string(out), planted)
	}
}

func TestDataInspectSaysWhatIsMissingFromASecretOfATypeThatNeedsKeys(t *testing.T) {
	broken := inspectedObject("broken", corev1.SecretTypeTLS, map[string][]byte{
		corev1.TLSCertKey:       []byte(strings.Split(string(certFixture(t, "leaf-ec.pem")), "-----END")[0]),
		corev1.TLSPrivateKeyKey: {},
	})
	client, _ := typed(broken)
	value, err := inspect(t, client, inspectRequest(t, secretsType, "broken"))
	require.NoError(t, err)
	answer := answerOf(t, value)
	crt := sourceNamed(t, answer, "tls.crt")
	assert.Equal(t, int64(1), mapOf(t, crt["bundle"])["skipped"], "a certificate that was cut off is counted")
	assert.Empty(t, blocksOf(t, crt))
	assert.Empty(t, blocksOf(t, sourceNamed(t, answer, "tls.key")), "an empty key is named, since the type needs it")

	// A TLS Secret with no such keys names none of them: it has nothing to say about what it does not hold.
	client, _ = typed(inspectedObject("hollow", corev1.SecretTypeTLS, map[string][]byte{}))
	value, err = inspect(t, client, inspectRequest(t, secretsType, "hollow"))
	require.NoError(t, err)
	assert.Empty(t, listOf(t, answerOf(t, value)["sources"]))
}

func TestDataInspectDescribesAPullSecretWithoutItsCredentials(t *testing.T) {
	const password, token = "sentinel-password-7f3a9c", "sentinel-identity-token-b8e04a"
	config := fmt.Sprintf(`{"auths":{"https://index.docker.io/v1/":{"username":"alice","password":%q,"auth":%q},"ghcr.io":{"identitytoken":%q},"broken.example.com":{"auth":"!!!"}}}`,
		password, base64.StdEncoding.EncodeToString([]byte("alice:"+password)), token)
	secret := inspectedObject("pull", corev1.SecretTypeDockerConfigJson, map[string][]byte{corev1.DockerConfigJsonKey: []byte(config)})
	client, _ := typed(secret)
	value, err := inspect(t, client, inspectRequest(t, secretsType, "pull"))
	require.NoError(t, err)
	answer := answerOf(t, value)

	assert.Empty(t, listOf(t, answer["sources"]), "the config is no certificate, and its key is not looked into")
	pull := mapOf(t, answer["pullSecret"])
	registries := listOf(t, pull["registries"])
	require.Len(t, registries, 3)
	byHost := map[string]map[string]any{}
	for _, item := range registries {
		registry := mapOf(t, item)
		byHost[registry["host"].(string)] = registry
	}
	assert.Equal(t, "password", byHost["index.docker.io"]["credential"])
	assert.Equal(t, "alice", byHost["index.docker.io"]["username"])
	assert.Equal(t, "token", byHost["ghcr.io"]["credential"])
	assert.Equal(t, "bad-auth", byHost["broken.example.com"]["problem"])

	out, err := json.Marshal(value)
	require.NoError(t, err)
	for _, secretText := range []string{password, token, base64.StdEncoding.EncodeToString([]byte("alice:" + password)), config} {
		assert.NotContains(t, string(out), secretText)
	}

	// An older pull Secret keeps its registries at the top.
	legacy := inspectedObject("legacy", corev1.SecretTypeDockercfg, map[string][]byte{corev1.DockerConfigKey: []byte(fmt.Sprintf(`{"gcr.io":{"username":"_json_key","password":%q}}`, password))})
	client, _ = typed(legacy)
	value, err = inspect(t, client, inspectRequest(t, secretsType, "legacy"))
	require.NoError(t, err)
	registry := mapOf(t, listOf(t, mapOf(t, answerOf(t, value)["pullSecret"])["registries"])[0])
	assert.Equal(t, "gcr.io", registry["host"])
	out, _ = json.Marshal(value)
	assert.NotContains(t, string(out), password)
}

func TestDataInspectDescribesAServiceAccountTokenWithoutTheToken(t *testing.T) {
	signature := base64.RawURLEncoding.EncodeToString([]byte("sentinel-signature-6a2d5e-sentinel-signature-6a2d5e"))
	header := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256"}`))
	claims := base64.RawURLEncoding.EncodeToString([]byte(`{"iss":"kubernetes/serviceaccount","kubernetes.io/serviceaccount/namespace":"shop","kubernetes.io/serviceaccount/secret.name":"builder-token","kubernetes.io/serviceaccount/service-account.name":"builder","kubernetes.io/serviceaccount/service-account.uid":"uid-builder","sub":"system:serviceaccount:shop:builder"}`))
	jwt := header + "." + claims + "." + signature
	secret := inspectedObject("builder-token", corev1.SecretTypeServiceAccountToken, map[string][]byte{
		corev1.ServiceAccountTokenKey:  []byte(jwt),
		corev1.ServiceAccountRootCAKey: certFixture(t, "root-ec.pem"),
		"namespace":                    []byte("shop"),
	})
	client, _ := typed(secret)
	value, err := inspect(t, client, inspectRequest(t, secretsType, "builder-token"))
	require.NoError(t, err)
	answer := answerOf(t, value)

	token := mapOf(t, answer["token"])
	assert.Equal(t, "system:serviceaccount:shop:builder", token["subject"])
	assert.Equal(t, "builder", token["serviceAccount"])
	assert.Equal(t, "RS256", token["algorithm"])
	assert.NotContains(t, token, "expiresAt", "a long-lived token has none: it never ends")
	assert.Len(t, listOf(t, answer["sources"]), 1, "the cluster's CA is a certificate; the token and the namespace are not looked into")
	assert.Equal(t, "ca.crt", mapOf(t, listOf(t, answer["sources"])[0])["key"])

	out, err := json.Marshal(value)
	require.NoError(t, err)
	for _, planted := range []string{jwt, signature, header, claims} {
		assert.NotContains(t, string(out), planted)
	}
}

func TestDataInspectReadsAConfigMapsTextAndBinaryKeys(t *testing.T) {
	der := certFixture(t, "leaf-ec.der")
	configMap := inspectedConfigMap("trust", map[string]string{"ca-bundle.crt": string(certFixture(t, "trust-bundle.pem")), "readme": "words"}, map[string][]byte{"leaf.der": der})
	client, _ := typed(configMap)
	value, err := inspect(t, client, inspectRequest(t, configMapsType, "trust"))
	require.NoError(t, err)
	answer := answerOf(t, value)
	assert.NotContains(t, answer, "type", "a ConfigMap has no type")
	assert.Len(t, blocksOf(t, sourceNamed(t, answer, "ca-bundle.crt")), 2)
	derBlocks := blocksOf(t, sourceNamed(t, answer, "leaf.der"))
	require.Len(t, derBlocks, 1)
	assert.Equal(t, "der", mapOf(t, derBlocks[0])["encoding"])
	assert.Len(t, listOf(t, answer["sources"]), 2)
}

func TestDataInspectLooksIntoAtMostTheKeysItIsGivenAndSaysHowManyItLeftOut(t *testing.T) {
	data := map[string][]byte{}
	for i := range dataInspectMaxKeys + 7 {
		data[fmt.Sprintf("key-%04d", i)] = []byte("text")
	}
	data["zzz-last.crt"] = certFixture(t, "leaf-ec.pem")
	data["aaa-first.crt"] = certFixture(t, "leaf-ec.pem")
	client, _ := typed(inspectedObject("many", corev1.SecretTypeOpaque, data))
	value, err := inspect(t, client, inspectRequest(t, secretsType, "many"))
	require.NoError(t, err)
	answer := answerOf(t, value)
	assert.Equal(t, int64(9), answer["omittedKeys"], "the keys are taken in the order of their names")
	keys := []string{}
	for _, item := range listOf(t, answer["sources"]) {
		keys = append(keys, mapOf(t, item)["key"].(string))
	}
	assert.Equal(t, []string{"aaa-first.crt"}, keys)
}

func TestDataInspectNeedsTheIncarnationOfTheObjectThePersonSaw(t *testing.T) {
	empty, other := "", "uid-replaced"
	for _, test := range []struct {
		name        string
		incarnation *string
		code        string
		reads       int
	}{
		{"none: an object deleted and made again under its name would be described to a page that showed the old one", nil, "INVALID_REQUEST", 0},
		{"empty", &empty, "INVALID_REQUEST", 0},
		{"another object's", &other, "CONFLICT", 1},
	} {
		t.Run(test.name, func(t *testing.T) {
			client, typedClient := typed(tlsPairSecret(t, "tls pair leaf"))
			request := inspectRequest(t, secretsType, inspectedSecret)
			request.Reference.Incarnation = test.incarnation
			value, err := inspect(t, client, request)
			require.Error(t, err)
			assert.Equal(t, test.code, resourcev2.ErrorCode(err))
			assert.Empty(t, value.Kind, "nothing is handed back with a refusal")
			assert.Equal(t, test.reads, secretGets(typedClient), "a request without an incarnation reads nothing")
		})
	}
	client, _ := typed(tlsPairSecret(t, "tls pair leaf"))
	_, err := inspect(t, client, inspectRequest(t, secretsType, inspectedSecret))
	assert.NoError(t, err, "the incarnation that was shown is the one that is read")
}

func TestDataInspectRefusesWhatIsNotAnEmptyInputOnOneObject(t *testing.T) {
	for name, mutate := range map[string]func(*testing.T, *resourcev2.ActionRequest){
		"no input at all": func(t *testing.T, r *resourcev2.ActionRequest) { r.Input = resourcev2.Value{} },
		"a member": func(t *testing.T, r *resourcev2.ActionRequest) {
			r.Input = editorTestValue(t, map[string]any{"key": "tls.crt"})
		},
		"an input that is no object": func(t *testing.T, r *resourcev2.ActionRequest) { r.Input = editorTestValue(t, "tls.crt") },
		"the type and not an instance": func(t *testing.T, r *resourcev2.ActionRequest) {
			r.Reference = resourcev2.ResourceReference{}
			namespaces := []string{revealedNS}
			r.TypeTarget = &resourcev2.TypeActionTarget{Provider: "kubernetes", Authority: "authority", Type: secretsType, Scope: resourcev2.QueryScope{{Dimension: "namespace", Match: resourcev2.ScopeOneOf, Values: &namespaces}}}
		},
		"no namespace": func(t *testing.T, r *resourcev2.ActionRequest) { r.Reference.Address.Scope = nil },
		"no name":      func(t *testing.T, r *resourcev2.ActionRequest) { r.Reference.Address.ID = "" },
	} {
		t.Run(name, func(t *testing.T) {
			client, typedClient := typed(tlsPairSecret(t, "tls pair leaf"))
			request := inspectRequest(t, secretsType, inspectedSecret)
			mutate(t, &request)
			value, err := inspect(t, client, request)
			require.Error(t, err)
			assert.Equal(t, "INVALID_REQUEST", resourcev2.ErrorCode(err))
			assert.Empty(t, value.Kind)
			assert.Zero(t, apiCalls(typedClient), "a request that is not one object reaches no API")
		})
	}
}

func TestDataInspectReadsTheClusterEveryTimeAndKeepsNothing(t *testing.T) {
	client, typedClient := typed(tlsPairSecret(t, "tls pair leaf"))
	registrations, _ := secretsRegistrations(t)
	action := registrations[secretsType].Action

	first, err := action(context.Background(), client, inspectRequest(t, secretsType, inspectedSecret))
	require.NoError(t, err)
	assert.Equal(t, inspectedVersion, answerOf(t, first)["resourceVersion"])

	// The Secret changes in the cluster between two calls: the second answer is the cluster's, not the first one's.
	changed := tlsPairSecret(t, "tls pair leaf")
	changed.ResourceVersion = "42"
	changed.Data[corev1.TLSCertKey] = certFixture(t, "leaf-ec.pem")
	require.NoError(t, typedClient.Tracker().Update(schema.GroupVersionResource{Version: "v1", Resource: "secrets"}, changed, revealedNS))
	second, err := action(context.Background(), client, inspectRequest(t, secretsType, inspectedSecret))
	require.NoError(t, err)
	answer := answerOf(t, second)
	assert.Equal(t, "42", answer["resourceVersion"])
	assert.Len(t, blocksOf(t, sourceNamed(t, answer, "tls.crt")), 1)
	assert.Equal(t, 2, secretGets(typedClient), "two calls are two reads of the cluster")
	for _, recorded := range typedClient.Actions() {
		assert.Equal(t, "get", recorded.GetVerb(), "only point reads: no list, no watch")
	}
}

// An error is public text: a person's page shows it and a log keeps it, and what the API server said may carry anything, so it is replaced by a fixed text for its class. The Secret's own values are planted in everything the server says.
func TestDataInspectErrorsCarryNothingTheServerSaid(t *testing.T) {
	leak := "sentinel-password-7f3a9c sentinel-user-4b1d6e"
	secrets := schema.GroupResource{Resource: "secrets"}
	for _, test := range []struct {
		name string
		err  error
		code string
	}{
		{"denied", apierrors.NewForbidden(secrets, inspectedSecret, errors.New(leak)), "FORBIDDEN"},
		{"not signed in: the host reads UNAUTHORIZED as a login to renew", apierrors.NewUnauthorized(leak), "UNAUTHORIZED"},
		{"the server failed", apierrors.NewInternalError(errors.New(leak)), "UNAVAILABLE"},
		{"a transport failure", errors.New(leak), "UNAVAILABLE"},
		{"gone", apierrors.NewNotFound(secrets, leak), "NOT_FOUND"},
	} {
		t.Run(test.name, func(t *testing.T) {
			client, typedClient := typed(tlsPairSecret(t, "tls pair leaf"))
			typedClient.PrependReactor("get", "secrets", func(clienttesting.Action) (bool, runtime.Object, error) { return true, nil, test.err })
			value, err := inspect(t, client, inspectRequest(t, secretsType, inspectedSecret))
			require.Error(t, err)
			assert.Equal(t, test.code, resourcev2.ErrorCode(err))
			assert.Empty(t, value.Kind)
			for _, shape := range []string{err.Error(), fmt.Sprintf("%v", err), fmt.Sprintf("%+v", err), fmt.Sprintf("%#v", err)} {
				assert.NotContains(t, shape, "sentinel-", "the error carries what the server said")
			}
		})
	}
}

func TestDataInspectDoesNotStartForAContextThatIsOverOrWithoutAClient(t *testing.T) {
	client, typedClient := typed(tlsPairSecret(t, "tls pair leaf"))
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err := inspectWith(t, ctx, client, inspectRequest(t, secretsType, inspectedSecret))
	require.ErrorIs(t, err, context.Canceled)
	assert.Zero(t, apiCalls(typedClient))

	for _, none := range []*clients.ClientSet{nil, {}} {
		_, err := inspect(t, none, inspectRequest(t, secretsType, inspectedSecret))
		assert.Equal(t, "UNAVAILABLE", resourcev2.ErrorCode(err))
	}
}

// What the plugin leaves of a call (its log and its span) is the ids of what was read and how it ended: not a value, not the name of a key, not the text of an error.
func TestDataInspectTrailHasIdsAndOutcomeOnly(t *testing.T) {
	core, logs := observer.New(zap.DebugLevel)
	restore := zap.ReplaceGlobals(zap.New(core))
	t.Cleanup(restore)
	exporter := captureSpans(t)

	leak := "sentinel-password-7f3a9c"
	client, typedClient := typed(tlsPairSecret(t, "tls pair leaf"))
	_, err := inspect(t, client, inspectRequest(t, secretsType, inspectedSecret))
	require.NoError(t, err)
	typedClient.PrependReactor("get", "secrets", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: "secrets"}, inspectedSecret, errors.New(leak))
	})
	_, err = inspect(t, client, inspectRequest(t, secretsType, inspectedSecret))
	require.Error(t, err)

	var inspectSpans []map[string]string
	for _, span := range exporter.GetSpans() {
		if span.Name == dataInspectSpan {
			inspectSpans = append(inspectSpans, spanAttributes(span))
		}
	}
	require.Len(t, inspectSpans, 2)
	var trail strings.Builder
	for _, entry := range logs.All() {
		fmt.Fprintf(&trail, "%s %v\n", entry.Message, entry.ContextMap())
	}
	for _, attributes := range inspectSpans {
		fmt.Fprintf(&trail, "%v\n", attributes)
	}
	for _, planted := range []string{"sentinel-", "tls.crt", "tls.key", "BEGIN", "pair.example.com"} {
		assert.NotContains(t, trail.String(), planted, "the trail of a call")
	}
	assert.Equal(t, "success", inspectSpans[0]["outcome"])
	assert.Equal(t, "failure", inspectSpans[1]["outcome"])
	for _, attributes := range inspectSpans {
		for _, key := range []string{"connection", "resource.id", "resource.namespace"} {
			assert.NotContains(t, attributes, key, "the span carries no connection, name or namespace")
		}
	}
	var said []string
	for _, entry := range logs.All() {
		if strings.Contains(entry.Message, "inspected") {
			said = append(said, fmt.Sprint(entry.ContextMap()["outcome"]))
		}
	}
	assert.Equal(t, []string{"success", "failure"}, said)
}

// The JSON the page's tests read of what the action answers. It is the answer of this action for a set of objects made from the fixtures, in the form the page receives it, so that the page's decoder and every derivation of it are held to the Go side's real output:
// when the model changes, these files change, and the page's tests say what no longer fits. `go test ./pkg/plugin/resource -run TestInspectionGoldens -update-certificate-goldens` rewrites them.
func TestInspectionGoldens(t *testing.T) {
	const password = "sentinel-password-7f3a9c"
	pullConfig := fmt.Sprintf(`{"auths":{"https://index.docker.io/v1/":{"username":"alice","password":%q,"auth":%q},"ghcr.io":{"auth":%q},"registry.example.com:5000":{"identitytoken":"sentinel-identity-token-b8e04a"},"broken.example.com":{"auth":"!!!"},"empty.example.com":{"email":"x@example.com"}}}`,
		password, base64.StdEncoding.EncodeToString([]byte("alice:"+password)), base64.StdEncoding.EncodeToString([]byte("bob:"+password)))
	legacyToken := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256","kid":"k1"}`)) + "." +
		base64.RawURLEncoding.EncodeToString([]byte(`{"iss":"kubernetes/serviceaccount","kubernetes.io/serviceaccount/namespace":"shop","kubernetes.io/serviceaccount/secret.name":"builder-token-x7k2p","kubernetes.io/serviceaccount/service-account.name":"builder","kubernetes.io/serviceaccount/service-account.uid":"0b6f7b6c-aaaa-bbbb-cccc-1234567890ab","sub":"system:serviceaccount:shop:builder"}`)) + "." +
		base64.RawURLEncoding.EncodeToString([]byte("sentinel-signature-6a2d5e"))
	boundToken := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"ES256"}`)) + "." +
		base64.RawURLEncoding.EncodeToString([]byte(`{"aud":["https://kubernetes.default.svc"],"exp":4102444800,"iat":4070908800,"iss":"https://kubernetes.default.svc","kubernetes.io":{"namespace":"shop","serviceaccount":{"name":"api","uid":"uid-api"}},"sub":"system:serviceaccount:shop:api"}`)) + "." +
		base64.RawURLEncoding.EncodeToString([]byte("sentinel-signature-6a2d5e"))

	pairKey := pkcs8PEM(t, seededPrivateKey("tls pair leaf"))
	mixedRequest, err := x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{Subject: pkix.Name{CommonName: "mixed.example.com"}, DNSNames: []string{"mixed.example.com"}}, seededPrivateKey("mixed request"))
	require.NoError(t, err)
	mixedSPKI, err := x509.MarshalPKIXPublicKey(seededPrivateKey("mixed public").Public())
	require.NoError(t, err)
	objects := map[string]runtime.Object{
		"tls-pair":       tlsPairSecret(t, "tls pair leaf"),
		"tls-mismatch":   tlsPairSecret(t, "a key that belongs to nothing here"),
		"tls-broken":     inspectedObject(inspectedSecret, corev1.SecretTypeTLS, map[string][]byte{corev1.TLSCertKey: []byte(strings.Split(string(certFixture(t, "leaf-ec.pem")), "-----END")[0]), corev1.TLSPrivateKeyKey: {}}),
		"tls-expired":    inspectedObject(inspectedSecret, corev1.SecretTypeTLS, map[string][]byte{corev1.TLSCertKey: certFixture(t, "expired.pem"), corev1.TLSPrivateKeyKey: pairKey}),
		"tls-many-names": inspectedObject(inspectedSecret, corev1.SecretTypeTLS, map[string][]byte{corev1.TLSCertKey: certFixture(t, "many-sans.pem")}),
		"tls-rsa":        inspectedObject(inspectedSecret, corev1.SecretTypeTLS, map[string][]byte{corev1.TLSCertKey: certFixture(t, "self-signed-rsa.pem")}),
		"chain-real":     inspectedObject(inspectedSecret, corev1.SecretTypeOpaque, map[string][]byte{"ca.crt": certFixture(t, "real-letsencrypt.pem"), "tls.crt": certFixture(t, "real-github.pem"), "config.json": []byte(`{"a":1}`)}),
		"chain-problems": inspectedObject(inspectedSecret, corev1.SecretTypeOpaque, map[string][]byte{
			"wrong-issuer.crt": certFixture(t, "chain-wrong-issuer.pem"), "scrambled.crt": certFixture(t, "chain-scrambled.pem"),
		}),
		"mixed": inspectedObject(inspectedSecret, corev1.SecretTypeOpaque, map[string][]byte{"all.pem": append(append(append(append(append([]byte("# everything in one file\n"),
			certFixture(t, "tls-pair-chain.pem")...), pairKey...), pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE REQUEST", Bytes: mixedRequest})...),
			pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: mixedSPKI})...), pem.EncodeToMemory(&pem.Block{Type: "DH PARAMETERS", Bytes: []byte("parameters")})...)}),
		"pull":          inspectedObject("pull", corev1.SecretTypeDockerConfigJson, map[string][]byte{corev1.DockerConfigJsonKey: []byte(pullConfig)}),
		"token-legacy":  inspectedObject("builder-token", corev1.SecretTypeServiceAccountToken, map[string][]byte{corev1.ServiceAccountTokenKey: []byte(legacyToken), corev1.ServiceAccountRootCAKey: certFixture(t, "root-ec.pem"), "namespace": []byte("shop")}),
		"token-bound":   inspectedObject("api-token", corev1.SecretTypeServiceAccountToken, map[string][]byte{corev1.ServiceAccountTokenKey: []byte(boundToken)}),
		"config-bundle": inspectedConfigMap("trust", map[string]string{"ca-bundle.crt": string(certFixture(t, "trust-bundle.pem")), "readme": "words"}, map[string][]byte{"leaf.der": certFixture(t, "leaf-ec.der")}),
		"requests-keys": inspectedConfigMap("requests", map[string]string{"request-rsa.pem": string(certFixture(t, "request-rsa.pem")), "public-ec.pem": string(certFixture(t, "public-key-ec.pem")), "public-rsa.pem": string(certFixture(t, "public-key-rsa-pkcs1.pem"))}, nil),
		"nothing":       inspectedObject(inspectedSecret, corev1.SecretTypeOpaque, map[string][]byte{"password": []byte("sentinel")}),
	}

	directory := filepath.Join("..", "..", "..", "ui", "src", "certs", "fixtures")
	for name, object := range objects {
		t.Run(name, func(t *testing.T) {
			resourceType, objectName := secretsType, ""
			if configMap, isConfigMap := object.(*corev1.ConfigMap); isConfigMap {
				resourceType, objectName = configMapsType, configMap.Name
			} else {
				objectName = object.(*corev1.Secret).Name
			}
			client, _ := typed(object)
			value, err := inspect(t, client, inspectRequest(t, resourceType, objectName))
			require.NoError(t, err)
			wire, err := resourcev2.NativeFromValue(value)
			require.NoError(t, err)
			text, err := json.MarshalIndent(wire, "", "  ")
			require.NoError(t, err)
			text = append(text, '\n')

			for _, planted := range []string{password, "sentinel-"} {
				assert.NotContains(t, string(text), planted, "a golden holds nothing secret")
			}
			path := filepath.Join(directory, name+".json")
			if *updateCertificateGoldens {
				require.NoError(t, os.MkdirAll(directory, 0o755))
				require.NoError(t, os.WriteFile(path, text, 0o644))
			}
			golden, err := os.ReadFile(path)
			require.NoError(t, err, "the golden is missing: write it with -update-certificate-goldens")
			assert.Equal(t, string(golden), string(text), "the page's tests read this file: rewrite it with -update-certificate-goldens when the model changes on purpose")
		})
	}
}
