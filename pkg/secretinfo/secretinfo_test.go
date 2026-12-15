package secretinfo

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// Each secret names itself, so that a scan of any byte the package makes finds it.
const (
	sentinelPassword = "sentinel-password-7f3a9c41d2"
	sentinelToken    = "sentinel-identity-token-b8e04a"
	sentinelRegistry = "sentinel-registry-token-5d0c8f"
)

func auth(user, password string) string {
	return base64.StdEncoding.EncodeToString([]byte(user + ":" + password))
}

func configJSON(t testing.TB, auths map[string]any) []byte {
	t.Helper()
	out, err := json.Marshal(map[string]any{"auths": auths})
	require.NoError(t, err)
	return out
}

func TestEveryRegistryOfAPullSecretIsDescribedWithoutItsCredential(t *testing.T) {
	data := configJSON(t, map[string]any{
		"https://index.docker.io/v1/": map[string]any{"username": "alice", "password": sentinelPassword, "email": "alice@example.com", "auth": auth("alice", sentinelPassword)},
		"ghcr.io":                     map[string]any{"auth": auth("bob", sentinelPassword)},
		"registry.example.com:5000":   map[string]any{"identitytoken": sentinelToken},
		"quay.io":                     map[string]any{"registrytoken": sentinelRegistry},
		"no-credentials.example.com":  map[string]any{"email": "someone@example.com"},
		"123456789012.dkr.ecr.us-east-1.amazonaws.com": map[string]any{"username": "AWS", "password": sentinelPassword},
	})
	result := ParsePullSecret(data, false)
	assert.Empty(t, result.Problem)
	byServer := map[string]Registry{}
	for _, registry := range result.Registries {
		byServer[registry.Server] = registry
	}
	assert.Equal(t, Registry{Server: "https://index.docker.io/v1/", Host: "index.docker.io", Username: "alice", Credential: CredentialPassword}, byServer["https://index.docker.io/v1/"])
	assert.Equal(t, Registry{Server: "ghcr.io", Host: "ghcr.io", Username: "bob", Credential: CredentialPassword}, byServer["ghcr.io"], "a user is read from auth when the entry says none")
	assert.Equal(t, Registry{Server: "registry.example.com:5000", Host: "registry.example.com:5000", Credential: CredentialToken}, byServer["registry.example.com:5000"])
	assert.Equal(t, Registry{Server: "quay.io", Host: "quay.io", Credential: CredentialToken}, byServer["quay.io"])
	assert.Equal(t, Registry{Server: "no-credentials.example.com", Host: "no-credentials.example.com", Credential: CredentialNone}, byServer["no-credentials.example.com"])
	assert.Equal(t, "AWS", byServer["123456789012.dkr.ecr.us-east-1.amazonaws.com"].Username)
	require.Len(t, result.Registries, 6)

	// The registries come in the order of their names.
	servers := make([]string, len(result.Registries))
	for i, registry := range result.Registries {
		servers[i] = registry.Server
	}
	assert.IsIncreasing(t, servers)

	// No byte of any credential, or of the address of whoever the Secret was made for, is in what a page receives.
	out, err := json.Marshal(result)
	require.NoError(t, err)
	for _, secret := range []string{sentinelPassword, sentinelToken, sentinelRegistry, auth("alice", sentinelPassword), auth("bob", sentinelPassword), "alice@example.com", "someone@example.com"} {
		assert.NotContains(t, string(out), secret)
		assert.NotContains(t, string(out), base64.StdEncoding.EncodeToString([]byte(secret)))
	}
}

func TestAnOlderPullSecretHasItsRegistriesAtTheTop(t *testing.T) {
	data := []byte(fmt.Sprintf(`{"https://gcr.io": {"username": "_json_key", "password": %q, "auth": %q}}`, sentinelPassword, auth("_json_key", sentinelPassword)))
	result := ParsePullSecret(data, true)
	require.Len(t, result.Registries, 1)
	assert.Equal(t, Registry{Server: "https://gcr.io", Host: "gcr.io", Username: "_json_key", Credential: CredentialPassword}, result.Registries[0])
	out, _ := json.Marshal(result)
	assert.NotContains(t, string(out), sentinelPassword)

	// The same bytes read as the newer format have no `auths`, and are told so.
	assert.Equal(t, ProblemNoRegistries, ParsePullSecret(data, false).Problem)
}

func TestWhatIsWrongWithAnEntryIsToldInFixedWords(t *testing.T) {
	data := configJSON(t, map[string]any{
		"not-base64.example.com": map[string]any{"auth": "!!! not base64 " + sentinelPassword},
		"no-colon.example.com":   map[string]any{"auth": base64.StdEncoding.EncodeToString([]byte("just-a-user-" + sentinelPassword))},
		"empty-password.example": map[string]any{"auth": auth("carol", "")},
	})
	result := ParsePullSecret(data, false)
	byServer := map[string]Registry{}
	for _, registry := range result.Registries {
		byServer[registry.Server] = registry
	}
	assert.Equal(t, EntryBadAuth, byServer["not-base64.example.com"].Problem)
	assert.Equal(t, CredentialNone, byServer["not-base64.example.com"].Credential)
	assert.Equal(t, EntryBadAuth, byServer["no-colon.example.com"].Problem)
	assert.Empty(t, byServer["empty-password.example"].Problem, "a user with no password is not damaged, it has nothing to sign in with")
	assert.Equal(t, "carol", byServer["empty-password.example"].Username)
	assert.Equal(t, CredentialNone, byServer["empty-password.example"].Credential)
	out, _ := json.Marshal(result)
	assert.NotContains(t, string(out), sentinelPassword)
}

func TestAPullSecretThatIsNotOneIsToldSo(t *testing.T) {
	for name, tc := range map[string]struct {
		data    string
		legacy  bool
		problem string
	}{
		"nothing":                 {"", false, ProblemEmpty},
		"spaces":                  {"  \n ", false, ProblemEmpty},
		"words":                   {"not json " + sentinelPassword, false, ProblemInvalidJSON},
		"an array":                {"[1,2]", false, ProblemInvalidJSON},
		"null":                    {"null", false, ProblemInvalidJSON},
		"an object with no auths": {`{"credsStore": "desktop"}`, false, ProblemNoRegistries},
		"auths that is a string":  {`{"auths": "x"}`, false, ProblemInvalidJSON},
		"empty auths":             {`{"auths": {}}`, false, ProblemNoRegistries},
		"an empty older one":      {`{}`, true, ProblemNoRegistries},
	} {
		result := ParsePullSecret([]byte(tc.data), tc.legacy)
		assert.Equal(t, tc.problem, result.Problem, name)
		assert.NotNil(t, result.Registries, "%s: no registry is a list and not null", name)
		assert.Empty(t, result.Registries, name)
		out, _ := json.Marshal(result)
		assert.NotContains(t, string(out), sentinelPassword, name)
	}
}

func TestAnEntryThatIsNotAnObjectStillNamesItsRegistry(t *testing.T) {
	result := ParsePullSecret([]byte(`{"auths": {"odd.example.com": "a string, not an entry"}}`), false)
	require.Len(t, result.Registries, 1)
	assert.Equal(t, Registry{Server: "odd.example.com", Host: "odd.example.com", Credential: CredentialNone}, result.Registries[0])
}

func TestRegistryNamesAreDrawableAndTheirHostsAreHosts(t *testing.T) {
	for server, host := range map[string]string{
		"https://Index.Docker.io/v1/": "index.docker.io",
		"ghcr.io":                     "ghcr.io",
		"GHCR.IO/org/image":           "ghcr.io",
		"registry.example.com:5000/x": "registry.example.com:5000",
		"http://localhost:5000":       "localhost:5000",
		"https://":                    "https:",
		"://":                         ":",
	} {
		assert.Equal(t, host, hostOf(server), server)
	}
	result := ParsePullSecret(configJSON(t, map[string]any{"evil\u202Egnp.example\x00.com": map[string]any{"username": "us\x00er"}}), false)
	require.Len(t, result.Registries, 1)
	assert.Equal(t, `evil\u202Egnp.example\x00.com`, result.Registries[0].Server)
	assert.Equal(t, `us\x00er`, result.Registries[0].Username)

	long := strings.Repeat("a", 300) + ".example.com"
	assert.Len(t, ParsePullSecret(configJSON(t, map[string]any{long: map[string]any{}}), false).Registries[0].Server, maxServerBytes)
}

func TestARegistryListIsCappedAndTheRestAreCounted(t *testing.T) {
	auths := map[string]any{}
	for i := range MaxRegistries + 5 {
		auths[fmt.Sprintf("registry-%04d.example.com", i)] = map[string]any{"auth": auth("u", "p")}
	}
	result := ParsePullSecret(configJSON(t, auths), false)
	assert.Len(t, result.Registries, MaxRegistries)
	assert.Equal(t, 5, result.Omitted)
}

// A token the API server wrote for a long-lived Secret: its claims are flat, it has no expiry, and its signature is not looked at.
func legacyToken(signature string) string {
	header := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256","kid":"abc123"}`))
	claims := base64.RawURLEncoding.EncodeToString([]byte(`{"iss":"kubernetes/serviceaccount","kubernetes.io/serviceaccount/namespace":"shop","kubernetes.io/serviceaccount/secret.name":"builder-token-x7k2p","kubernetes.io/serviceaccount/service-account.name":"builder","kubernetes.io/serviceaccount/service-account.uid":"0b6f7b6c-aaaa-bbbb-cccc-1234567890ab","sub":"system:serviceaccount:shop:builder"}`))
	return header + "." + claims + "." + signature
}

func TestALongLivedServiceAccountTokenSaysWhoItIsForAndThatItNeverEnds(t *testing.T) {
	signature := base64.RawURLEncoding.EncodeToString([]byte(sentinelToken + sentinelToken))
	data := legacyToken(signature)
	token := ParseServiceAccountToken([]byte("  " + data + "\n"))
	assert.Equal(t, Token{
		Algorithm: "RS256", Issuer: "kubernetes/serviceaccount", Subject: "system:serviceaccount:shop:builder",
		Namespace: "shop", ServiceAccount: "builder", ServiceAccountUID: "0b6f7b6c-aaaa-bbbb-cccc-1234567890ab", SecretName: "builder-token-x7k2p",
	}, token)
	assert.Zero(t, token.ExpiresAt, "no expiry: it never ends")

	// Nothing of the token, in any form: not the whole, not a part of it, not the signature.
	out, err := json.Marshal(token)
	require.NoError(t, err)
	for _, secret := range []string{data, signature, strings.Split(data, ".")[0], strings.Split(data, ".")[1], sentinelToken} {
		assert.NotContains(t, string(out), secret)
	}
}

func TestABoundServiceAccountTokenHasItsTimesAndAudiences(t *testing.T) {
	claims := `{"aud":["https://kubernetes.default.svc","vault"],"exp":1800000000,"iat":1790000000.5,"nbf":1790000000,"iss":"https://kubernetes.default.svc","kubernetes.io":{"namespace":"shop","serviceaccount":{"name":"api","uid":"uid-1"},"pod":{"name":"api-0"}},"sub":"system:serviceaccount:shop:api"}`
	data := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"ES256"}`)) + "." + base64.RawURLEncoding.EncodeToString([]byte(claims)) + "." + "c2ln"
	token := ParseServiceAccountToken([]byte(data))
	assert.Equal(t, []string{"https://kubernetes.default.svc", "vault"}, token.Audience)
	assert.Equal(t, int64(1800000000000), token.ExpiresAt)
	assert.Equal(t, int64(1790000000500), token.IssuedAt)
	assert.Equal(t, int64(1790000000000), token.NotBefore)
	assert.Equal(t, "shop", token.Namespace)
	assert.Equal(t, "api", token.ServiceAccount)
	assert.Equal(t, "uid-1", token.ServiceAccountUID)
	assert.Equal(t, "ES256", token.Algorithm)

	single := base64.RawURLEncoding.EncodeToString([]byte(`{"aud":"one"}`))
	assert.Equal(t, []string{"one"}, ParseServiceAccountToken([]byte("e30."+single+".x")).Audience)
}

func TestATimeClaimThatIsNotATimeIsNone(t *testing.T) {
	for _, value := range []string{`"soon"`, `-5`, `0`, `1e300`, `true`, `null`} {
		claims := base64.RawURLEncoding.EncodeToString([]byte(`{"exp":` + value + `}`))
		assert.Zero(t, ParseServiceAccountToken([]byte("e30."+claims+".x")).ExpiresAt, value)
	}
}

func TestAValueThatIsNotATokenIsToldSoAndNothingOfItIsKept(t *testing.T) {
	for name, tc := range map[string]struct {
		data    string
		problem string
	}{
		"nothing":                     {"", TokenEmpty},
		"spaces":                      {" \n", TokenEmpty},
		"a word":                      {sentinelToken, TokenNotAToken},
		"two parts":                   {"aaa.bbb", TokenNotAToken},
		"four parts":                  {"a.b.c.d", TokenNotAToken},
		"a header that is not base64": {"!!!." + base64.RawURLEncoding.EncodeToString([]byte(`{}`)) + ".x", TokenNotAToken},
		"claims that are not JSON":    {"e30." + base64.RawURLEncoding.EncodeToString([]byte("not json "+sentinelToken)) + ".x", TokenNotAToken},
		"claims that are an array":    {"e30." + base64.RawURLEncoding.EncodeToString([]byte(`[1]`)) + ".x", TokenNotAToken},
		"claims that are null":        {"e30." + base64.RawURLEncoding.EncodeToString([]byte(`null`)) + ".x", TokenNotAToken},
	} {
		token := ParseServiceAccountToken([]byte(tc.data))
		assert.Equal(t, Token{Problem: tc.problem}, token, name)
	}
}

func TestTheClaimsOfATokenAreDrawableText(t *testing.T) {
	claims := base64.RawURLEncoding.EncodeToString([]byte(`{"iss":"evil\u202Egnp\u0000","sub":"a\nb","aud":["x\u200by"]}`))
	token := ParseServiceAccountToken([]byte("e30." + claims + ".x"))
	assert.Equal(t, `evil\u202Egnp\x00`, token.Issuer)
	assert.Equal(t, `a\x0Ab`, token.Subject)
	assert.Equal(t, []string{`x\u200By`}, token.Audience)
}
