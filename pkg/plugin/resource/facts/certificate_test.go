package facts

import (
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
	"unicode/utf8"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	"time"
)

// issuedCert is a certificate made for a test, with the key that goes with it.
type issuedCert struct {
	der  []byte
	key  *ecdsa.PrivateKey
	cert *x509.Certificate
}

func certKey(t testing.TB) *ecdsa.PrivateKey {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return key
}

var certSerial int64

// certIssue makes a certificate signed by parent, or by its own key when parent is nil.
func certIssue(t testing.TB, subject pkix.Name, notBefore, notAfter time.Time, authority bool, parent *issuedCert) issuedCert {
	t.Helper()
	certSerial++
	key := certKey(t)
	template := &x509.Certificate{SerialNumber: big.NewInt(certSerial), Subject: subject, NotBefore: notBefore, NotAfter: notAfter, BasicConstraintsValid: true, IsCA: authority, KeyUsage: x509.KeyUsageDigitalSignature}
	if authority {
		template.KeyUsage |= x509.KeyUsageCertSign
	}
	signer, issuer := key, template
	if parent != nil {
		signer, issuer = parent.key, parent.cert
	}
	der, err := x509.CreateCertificate(rand.Reader, template, issuer, &key.PublicKey, signer)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	return issuedCert{der: der, key: key, cert: cert}
}

func (c issuedCert) pem() []byte {
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: c.der})
}

func (c issuedCert) keyPEM(t testing.TB) []byte {
	t.Helper()
	der, err := x509.MarshalECPrivateKey(c.key)
	if err != nil {
		t.Fatal(err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: der})
}

// secretOf is a Secret as the API server sends it: its values are base64 text.
func secretOf(t testing.TB, secretType string, values map[string][]byte) *unstructured.Unstructured {
	t.Helper()
	data := make(map[string]any, len(values))
	for key, value := range values {
		data[key] = base64.StdEncoding.EncodeToString(value)
	}
	return object(t, map[string]any{"apiVersion": "v1", "kind": "Secret", "type": secretType, "metadata": map[string]any{"name": "web-tls", "namespace": "shop"}, "data": data})
}

var (
	certFrom  = time.Date(2026, time.March, 1, 8, 0, 0, 0, time.UTC)
	certUntil = time.Date(2027, time.March, 1, 8, 0, 0, 0, time.UTC)
)

func tlsSecret(t testing.TB) (secret *unstructured.Unstructured, leaf, root issuedCert) {
	t.Helper()
	root = certIssue(t, pkix.Name{CommonName: "Acme Root CA", Organization: []string{"Acme"}}, certFrom.Add(-24*time.Hour), certUntil.Add(24*time.Hour), true, nil)
	leaf = certIssue(t, pkix.Name{CommonName: "shop.example.com", Organization: []string{"Acme Shop"}}, certFrom, certUntil, false, &root)
	secret = secretOf(t, "kubernetes.io/tls", map[string][]byte{"tls.crt": append(leaf.pem(), root.pem()...), "tls.key": leaf.keyPEM(t)})
	return secret, leaf, root
}

func TestTLSSecretFactsSayWhatItsCertificateSaysOfItself(t *testing.T) {
	secret, _, _ := tlsSecret(t)
	facts := derive(t, "", "secrets", "Secret", secret).Facts
	for name, want := range map[string]string{CertSubject: "shop.example.com", CertIssuer: "Acme Root CA", CertKeyMatch: KeyMatches, SecretType: "kubernetes.io/tls"} {
		if got, _ := factString(t, facts, name); got != want {
			t.Errorf("%s = %q, want %q", name, got, want)
		}
	}
	for name, want := range map[string]float64{CertNotBefore: float64(certFrom.UnixMilli()), CertNotAfter: float64(certUntil.UnixMilli()), CertChainLength: 2} {
		if got, ok := factNumber(t, facts, name); !ok || got != want {
			t.Errorf("%s = %v (%v), want %v", name, got, ok, want)
		}
	}
}

func TestTLSSecretFactsAreOfTheLeafWhateverOrderTheCertificatesAreIn(t *testing.T) {
	_, leaf, root := tlsSecret(t)
	secret := secretOf(t, "kubernetes.io/tls", map[string][]byte{"tls.crt": append(root.pem(), leaf.pem()...), "tls.key": leaf.keyPEM(t)})
	facts := derive(t, "", "secrets", "Secret", secret).Facts
	if got, _ := factString(t, facts, CertSubject); got != "shop.example.com" {
		t.Errorf("subject = %q: the leaf is the certificate nothing else in the value was issued by", got)
	}
	if got, _ := factString(t, facts, CertKeyMatch); got != KeyMatches {
		t.Errorf("key match = %q", got)
	}
	if got, _ := factNumber(t, facts, CertChainLength); got != 2 {
		t.Errorf("chain length = %v", got)
	}
}

func TestTLSSecretKeyFactIsAWordAndAbsentWhenThereIsNoKey(t *testing.T) {
	_, leaf, _ := tlsSecret(t)
	stranger := certIssue(t, pkix.Name{CommonName: "stranger"}, certFrom, certUntil, false, nil)
	// An encrypted PKCS#8 key says that a passphrase protects it and nothing of whose it is.
	encrypted := pem.EncodeToMemory(&pem.Block{Type: "ENCRYPTED PRIVATE KEY", Bytes: []byte("sealed")})
	for name, test := range map[string]struct {
		values map[string][]byte
		want   string
	}{
		"its own key":        {map[string][]byte{"tls.crt": leaf.pem(), "tls.key": leaf.keyPEM(t)}, KeyMatches},
		"another key":        {map[string][]byte{"tls.crt": leaf.pem(), "tls.key": stranger.keyPEM(t)}, KeyMismatch},
		"a protected key":    {map[string][]byte{"tls.crt": leaf.pem(), "tls.key": encrypted}, KeyUnchecked},
		"no key":             {map[string][]byte{"tls.crt": leaf.pem()}, ""},
		"a key that is none": {map[string][]byte{"tls.crt": leaf.pem(), "tls.key": []byte("not a key")}, ""},
	} {
		facts := derive(t, "", "secrets", "Secret", secretOf(t, "kubernetes.io/tls", test.values)).Facts
		got, present := factString(t, facts, CertKeyMatch)
		if got != test.want || present != (test.want != "") {
			t.Errorf("%s: key match = %q (present %v), want %q", name, got, present, test.want)
		}
		if subject, _ := factString(t, facts, CertSubject); subject != "shop.example.com" {
			t.Errorf("%s: the certificate is read whatever the key says: subject = %q", name, subject)
		}
	}
}

func TestSecretWithNoReadableCertificateHasNoCertificateFacts(t *testing.T) {
	_, leaf, _ := tlsSecret(t)
	for name, secret := range map[string]*unstructured.Unstructured{
		"no certificate key":     secretOf(t, "kubernetes.io/tls", map[string][]byte{"tls.key": leaf.keyPEM(t)}),
		"an empty certificate":   secretOf(t, "kubernetes.io/tls", map[string][]byte{"tls.crt": {}, "tls.key": leaf.keyPEM(t)}),
		"text that is no PEM":    secretOf(t, "kubernetes.io/tls", map[string][]byte{"tls.crt": []byte("hello"), "tls.key": leaf.keyPEM(t)}),
		"only a private key":     secretOf(t, "kubernetes.io/tls", map[string][]byte{"tls.crt": leaf.keyPEM(t)}),
		"not a TLS Secret":       secretOf(t, "Opaque", map[string][]byte{"tls.crt": leaf.pem(), "tls.key": leaf.keyPEM(t)}),
		"a bundle of its kind":   secretOf(t, "kubernetes.io/service-account-token", map[string][]byte{"ca.crt": leaf.pem()}),
		"a value that is no b64": object(t, map[string]any{"apiVersion": "v1", "kind": "Secret", "type": "kubernetes.io/tls", "metadata": map[string]any{"name": "x"}, "data": map[string]any{"tls.crt": "***"}}),
	} {
		facts := derive(t, "", "secrets", "Secret", secret).Facts
		for _, declared := range certificateFields {
			if _, found := facts[declared.Name]; found {
				t.Errorf("%s: %s is a fact of a Secret that holds no certificate it can read", name, declared.Name)
			}
		}
	}
}

func TestCertificateFactsNeverHoldAnyOfTheKey(t *testing.T) {
	secret, leaf, _ := tlsSecret(t)
	encoded, err := json.Marshal(derive(t, "", "secrets", "Secret", secret).Facts)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalECPrivateKey(leaf.key)
	if err != nil {
		t.Fatal(err)
	}
	for _, secretText := range []string{"PRIVATE KEY", base64.StdEncoding.EncodeToString(der)[:40], base64.StdEncoding.EncodeToString(leaf.keyPEM(t))[:40]} {
		if strings.Contains(string(encoded), secretText) {
			t.Errorf("the facts hold %q", secretText)
		}
	}
}

func TestCertificateNamesAreCutToWhatAFactMayHoldAndStayText(t *testing.T) {
	long := certIssue(t, pkix.Name{CommonName: strings.Repeat("é", 200)}, certFrom, certUntil, false, nil)
	facts := derive(t, "", "secrets", "Secret", secretOf(t, "kubernetes.io/tls", map[string][]byte{"tls.crt": long.pem()})).Facts
	subject, ok := factString(t, facts, CertSubject)
	if !ok || len(subject) > resource.MaxFactTextBytes || !utf8.ValidString(subject) || !strings.HasPrefix(subject, "é") {
		t.Errorf("subject = %d bytes, valid %v", len(subject), utf8.ValidString(subject))
	}
}

func TestNameTitleIsTheNameAPersonReadsInALine(t *testing.T) {
	organization := certIssue(t, pkix.Name{Organization: []string{"Acme"}, OrganizationalUnit: []string{"Web"}}, certFrom, certUntil, false, nil)
	unit := certIssue(t, pkix.Name{OrganizationalUnit: []string{"Web"}}, certFrom, certUntil, false, nil)
	country := certIssue(t, pkix.Name{Country: []string{"SE"}}, certFrom, certUntil, false, nil)
	nameless := certIssue(t, pkix.Name{}, certFrom, certUntil, false, nil)
	for name, test := range map[string]struct {
		issued issuedCert
		want   string
	}{
		"an organization": {organization, "Acme"},
		"a unit":          {unit, "Web"},
		"the whole name":  {country, "C=SE"},
		"no name":         {nameless, "No name"},
	} {
		facts := derive(t, "", "secrets", "Secret", secretOf(t, "kubernetes.io/tls", map[string][]byte{"tls.crt": test.issued.pem()})).Facts
		if got, _ := factString(t, facts, CertSubject); got != test.want {
			t.Errorf("%s: subject = %q, want %q", name, got, test.want)
		}
	}
}

func TestCertificateFactsAreDeclaredAndNeverRecordedInHistory(t *testing.T) {
	declared := map[string]resource.FactField{}
	for _, field := range Fields("", "secrets") {
		declared[field.Name] = field
	}
	for _, name := range []string{CertSubject, CertIssuer, CertNotBefore, CertNotAfter, CertChainLength, CertKeyMatch} {
		field, ok := declared[name]
		if !ok {
			t.Errorf("%s is not declared for a Secret", name)
			continue
		}
		if field.Track != resource.FactTrackNone {
			t.Errorf("%s is tracked as %q: a Secret is a sensitive kind and history keeps none of its facts", name, field.Track)
		}
	}
	for _, field := range Fields("", "configmaps") {
		if strings.HasPrefix(field.Name, "cert") {
			t.Errorf("a ConfigMap declares %s", field.Name)
		}
	}
}
