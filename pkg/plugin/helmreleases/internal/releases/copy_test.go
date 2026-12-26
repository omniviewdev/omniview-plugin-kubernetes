package releases

import (
	"slices"
	"testing"

	v1 "k8s.io/api/core/v1"
)

// The texts that nobody may hand on are those of the Secrets, and what other objects say under the name of one.
func TestWhereAReleaseKeepsItsSecrets(t *testing.T) {
	secret := stored(t, 1, map[string]any{"manifest": `apiVersion: v1
kind: Secret
metadata: {name: s}
data: {a: c2VjcmV0LWE=}
stringData: {b: secret-b}
---
apiVersion: v1
kind: ConfigMap
metadata: {name: c}
data: {DB_PASSWORD: secret-c, LOG_LEVEL: open-1}
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: d}
spec: {template: {spec: {volumes: [{name: v, secret: {secretName: open-2}}], containers: [{name: x, env: [{name: API_TOKEN, value: secret-d}, {name: MODE, value: open-3}, {name: P, valueFrom: {secretKeyRef: {name: open-4, key: open-5}}}]}]}}}
---
apiVersion: lab.test/v1
kind: Database
metadata: {name: e}
spec: {login: {password: secret-e, passwordKey: open-6, apiKey: secret-f}}
`})
	of := One{In: &Stores{Reader: serve(t, secret), second: serve(t, []v1.Secret{}...)}, Key: Key{Namespace: secret.Namespace, Name: secret.Labels["name"]}, Revision: 1}
	got, err := of.Original(t.Context())
	if err != nil || got.Problem != "" {
		t.Fatal(err, got.Problem)
	}
	slices.Sort(got.Secrets)
	if want := []string{"c2VjcmV0LWE=", "secret-a", "secret-b", "secret-c", "secret-d", "secret-e", "secret-f"}; !slices.Equal(got.Secrets, want) {
		t.Errorf("%q", got.Secrets)
	}
}
