package kubernetes_test

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"math/big"
	"strings"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/facts"
	"github.com/omniview/kubernetes/pkg/pluginid"
	"github.com/omniviewdev/plugin-sdk/pkg/check"
	"github.com/omniviewdev/plugin-sdk/pkg/check/eval"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// The checks that read a Secret are off until a person turns them on: a check that is on by default makes a host follow its type on every cluster.
func TestNoDefaultCheckReadsSecrets(t *testing.T) {
	var reading []string
	for _, pack := range packsOfManifest(t) {
		for _, c := range pack.Checks {
			if c.Target.Type == "k8s:/secrets" {
				reading = append(reading, c.ID)
				assert.Equal(t, check.MaturityIncubating, c.Maturity, c.ID)
			}
		}
	}
	assert.ElementsMatch(t, []string{pluginid.ID + "/certificate.expired", pluginid.ID + "/certificate.expires-soon"}, reading)
}

// A certificate check on a Secret as the plugin derives it, the host told that it is sensitive: nothing of the certificate or its key is in what it finds.
func TestCertificateChecksSayNothingOfTheSecret(t *testing.T) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)
	// A life of a year that ended a day ago, and one that ends in a week.
	secretEnding := func(end time.Time) *unstructured.Unstructured {
		template := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "canary.example"}, NotBefore: end.Add(-365 * 24 * time.Hour), NotAfter: end}
		der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
		require.NoError(t, err)
		private, err := x509.MarshalPKCS8PrivateKey(key)
		require.NoError(t, err)
		encoded := func(kind string, data []byte) string {
			return base64.StdEncoding.EncodeToString(pem.EncodeToMemory(&pem.Block{Type: kind, Bytes: data}))
		}
		return &unstructured.Unstructured{Object: map[string]any{"apiVersion": "v1", "kind": "Secret", "type": "kubernetes.io/tls", "metadata": map[string]any{"name": "s", "namespace": "shop"},
			"data": map[string]any{"tls.crt": encoded("CERTIFICATE", der), "tls.key": encoded("PRIVATE KEY", private)}}}
	}
	broken := secretEnding(checkedAt)
	broken.Object["data"].(map[string]any)["tls.crt"] = base64.StdEncoding.EncodeToString([]byte("canary"))

	native := facts.NewNative("", "secrets", "Secret", facts.NewKinds(0))
	judge := func(id string, secret *unstructured.Unstructured) []eval.Evaluation {
		derived := resource.Derive[*unstructured.Unstructured](native.For(pluginid.ResourceProvider, "cluster"), secret)
		require.NotNil(t, derived)
		for _, pack := range packsOfManifest(t) {
			library, issues := eval.Compile(pluginid.ID, pack)
			require.Empty(t, issues)
			compiled, ok := library.Check(pluginid.ID + "/" + id)
			if !ok {
				continue
			}
			program, problems := compiled.Program(eval.Env{})
			require.Empty(t, problems)
			evaluator := eval.NewEvaluator(shown{})
			evaluator.Reset(eval.Subject{Sensitive: true, Facts: derivedFacts(derived.Facts)})
			out, _, err := evaluator.Evaluate(context.Background(), program, eval.Request{Now: checkedAt}, nil)
			require.NoError(t, err)
			return out
		}
		require.FailNow(t, "no check "+id)
		return nil
	}

	for id, row := range map[string]struct {
		end     time.Time
		message string
	}{
		"certificate.expired":      {checkedAt.Add(-24 * time.Hour), "Its certificate has expired."},
		"certificate.expires-soon": {checkedAt.Add(7 * 24 * time.Hour), "Its certificate expires within two weeks."},
	} {
		t.Run(id, func(t *testing.T) {
			out := judge(id, secretEnding(row.end))
			require.Len(t, out, 1)
			require.Equal(t, check.OutcomeFire, out[0].Result.Outcome)
			assert.Equal(t, row.message, out[0].Result.Message)
			found, err := json.Marshal(out[0].Result)
			require.NoError(t, err)
			for _, secret := range []string{"canary", "PRIVATE", row.end.UTC().Format("2006-01-02")} {
				assert.False(t, strings.Contains(string(found), secret), "the finding holds %q: %s", secret, found)
			}
			assert.Equal(t, check.OutcomeUnknown, judge(id, broken)[0].Result.Outcome, "a certificate that cannot be read")
		})
	}
}
