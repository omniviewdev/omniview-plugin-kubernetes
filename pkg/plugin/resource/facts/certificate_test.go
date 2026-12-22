package facts

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"encoding/pem"
	"math/big"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// issuedCert is a certificate made for a test, with the key that goes with it.
type issuedCert struct {
	der  []byte
	key  crypto.Signer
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

// certIssueWith makes a certificate for key signed by parent, or by key itself when parent is nil. A parent whose key identifier is cleared is named by its name alone.
func certIssueWith(t testing.TB, key crypto.Signer, subject pkix.Name, notBefore, notAfter time.Time, authority bool, parent *issuedCert) issuedCert {
	t.Helper()
	certSerial++
	template := &x509.Certificate{SerialNumber: big.NewInt(certSerial), Subject: subject, NotBefore: notBefore, NotAfter: notAfter, BasicConstraintsValid: true, IsCA: authority, KeyUsage: x509.KeyUsageDigitalSignature}
	if authority {
		template.KeyUsage |= x509.KeyUsageCertSign
	}
	signer, issuer := key, template
	if parent != nil {
		signer, issuer = parent.key, parent.cert
	}
	der, err := x509.CreateCertificate(rand.Reader, template, issuer, key.Public(), signer)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	return issuedCert{der: der, key: key, cert: cert}
}

func certIssue(t testing.TB, subject pkix.Name, notBefore, notAfter time.Time, authority bool, parent *issuedCert) issuedCert {
	t.Helper()
	return certIssueWith(t, certKey(t), subject, notBefore, notAfter, authority, parent)
}

func (c issuedCert) pem() []byte {
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: c.der})
}

// keyPEM is the private key as the tool that made it writes it: SEC1 for an EC key and PKCS#1 for an RSA key.
func (c issuedCert) keyPEM(t testing.TB) []byte {
	t.Helper()
	switch key := c.key.(type) {
	case *ecdsa.PrivateKey:
		der, err := x509.MarshalECPrivateKey(key)
		if err != nil {
			t.Fatal(err)
		}
		return pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: der})
	case *rsa.PrivateKey:
		return pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(key)})
	}
	t.Fatalf("a key of %T", c.key)
	return nil
}

func (c issuedCert) pkcs8PEM(t testing.TB) []byte {
	t.Helper()
	der, err := x509.MarshalPKCS8PrivateKey(c.key)
	if err != nil {
		t.Fatal(err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})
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

func tlsOf(t testing.TB, crt, key []byte) *unstructured.Unstructured {
	t.Helper()
	values := map[string][]byte{"tls.crt": crt}
	if key != nil {
		values["tls.key"] = key
	}
	return secretOf(t, "kubernetes.io/tls", values)
}

func factsOf(t testing.TB, secret *unstructured.Unstructured) map[string]resource.FactValue {
	t.Helper()
	return derive(t, "", "secrets", "Secret", secret).Facts
}

var (
	certFrom  = time.Date(2026, time.March, 1, 8, 0, 0, 0, time.UTC)
	certUntil = time.Date(2027, time.March, 1, 8, 0, 0, 0, time.UTC)
)

func tlsSecret(t testing.TB) (secret *unstructured.Unstructured, leaf, root issuedCert) {
	t.Helper()
	root = certIssue(t, pkix.Name{CommonName: "Acme Root CA", Organization: []string{"Acme"}}, certFrom.Add(-24*time.Hour), certUntil.Add(24*time.Hour), true, nil)
	leaf = certIssue(t, pkix.Name{CommonName: "shop.example.com", Organization: []string{"Acme Shop"}}, certFrom, certUntil, false, &root)
	return tlsOf(t, append(leaf.pem(), root.pem()...), leaf.keyPEM(t)), leaf, root
}

func joined(parts ...[]byte) []byte {
	var all []byte
	for _, part := range parts {
		all = append(all, part...)
	}
	return all
}

// has says whether a fact is there, and fails for a fact of the wrong shape.
func has(facts map[string]resource.FactValue, name string) bool {
	_, found := facts[name]
	return found
}

func TestTLSSecretFactsSayWhatItsCertificateSaysOfItself(t *testing.T) {
	secret, _, _ := tlsSecret(t)
	facts := factsOf(t, secret)
	for name, want := range map[string]string{CertSubject: "shop.example.com", CertIssuer: "Acme Root CA", SecretType: "kubernetes.io/tls"} {
		if got, _ := factString(t, facts, name); got != want {
			t.Errorf("%s = %q, want %q", name, got, want)
		}
	}
	for name, want := range map[string]float64{CertNotBefore: float64(certFrom.UnixMilli()), CertNotAfter: float64(certUntil.UnixMilli()), CertChainLength: 2} {
		if got, ok := factNumber(t, facts, name); !ok || got != want {
			t.Errorf("%s = %v (%v), want %v", name, got, ok, want)
		}
	}
	if match, ok := factBool(t, facts, CertKeyMatch); !ok || !match {
		t.Errorf("key match = %v (%v)", match, ok)
	}
}

func TestTLSSecretFactsAreOfTheLeafWhateverOrderTheCertificatesAreIn(t *testing.T) {
	_, leaf, root := tlsSecret(t)
	for name, crt := range map[string][]byte{"leaf first": joined(leaf.pem(), root.pem()), "root first": joined(root.pem(), leaf.pem())} {
		facts := factsOf(t, tlsOf(t, crt, leaf.keyPEM(t)))
		if got, _ := factString(t, facts, CertSubject); got != "shop.example.com" {
			t.Errorf("%s: subject = %q: the leaf is the first certificate that issues none of the others", name, got)
		}
		if got, _ := factNumber(t, facts, CertChainLength); got != 2 {
			t.Errorf("%s: chain length = %v", name, got)
		}
		if match, _ := factBool(t, facts, CertKeyMatch); !match {
			t.Errorf("%s: the key belongs to the leaf", name)
		}
	}
}

// The chain is the path from the leaf by the issuer each certificate names: copies of one certificate do not lengthen it, and a path that is not clear is not said.
func TestChainLengthIsTheUnambiguousPathFromTheLeaf(t *testing.T) {
	root := certIssue(t, pkix.Name{CommonName: "Root"}, certFrom, certUntil, true, nil)
	middle := certIssue(t, pkix.Name{CommonName: "Middle"}, certFrom, certUntil, true, &root)
	leaf := certIssue(t, pkix.Name{CommonName: "leaf.example.com"}, certFrom, certUntil, false, &middle)

	// Two authorities with one name and no key identifier to tell them apart: either may have issued the leaf.
	twinA := certIssue(t, pkix.Name{CommonName: "Twin CA"}, certFrom, certUntil, true, nil)
	twinB := certIssue(t, pkix.Name{CommonName: "Twin CA"}, certFrom, certUntil, true, nil)
	unnamed := *twinA.cert
	unnamed.SubjectKeyId = nil
	byName := issuedCert{key: twinA.key, cert: &unnamed}
	twinLeaf := certIssue(t, pkix.Name{CommonName: "twin.example.com"}, certFrom, certUntil, false, &byName)

	for name, test := range map[string]struct {
		crt  []byte
		want float64 // zero: the fact is absent
	}{
		"the leaf alone":                        {leaf.pem(), 1},
		"the leaf and the one that issued it":   {joined(leaf.pem(), middle.pem()), 2},
		"the whole chain":                       {joined(leaf.pem(), middle.pem(), root.pem()), 3},
		"the whole chain, the root first":       {joined(root.pem(), middle.pem(), leaf.pem()), 3},
		"copies of a certificate count once":    {joined(leaf.pem(), middle.pem(), leaf.pem(), middle.pem()), 2},
		"a self-issued certificate is the top":  {root.pem(), 1},
		"two issuers that cannot be told apart": {joined(twinLeaf.pem(), twinA.pem(), twinB.pem()), 0},
	} {
		facts := factsOf(t, tlsOf(t, test.crt, nil))
		got, found := factNumber(t, facts, CertChainLength)
		if got != test.want || found != (test.want != 0) {
			t.Errorf("%s: chain length = %v (present %v), want %v", name, got, found, test.want)
		}
		if !has(facts, CertSubject) {
			t.Errorf("%s: what the leaf says of itself is said whether or not the chain is clear", name)
		}
	}
}

// Every certificate fact is of one certain leaf. When more than one certificate issues none of the others (a certificate that has nothing to do with the leaf is one) the first is not picked, and when every one issues another there is none: no certificate
// fact is said, the key match and the chain length with the subject, the issuer and the validity. The same bundle without the extra certificate has its leaf.
func TestNoCertificateFactIsSaidWhenItIsNotClearWhichCertificateIsTheLeaf(t *testing.T) {
	root := certIssue(t, pkix.Name{CommonName: "Root"}, certFrom, certUntil, true, nil)
	middle := certIssue(t, pkix.Name{CommonName: "Middle"}, certFrom, certUntil, true, &root)
	leaf := certIssue(t, pkix.Name{CommonName: "leaf.example.com"}, certFrom, certUntil, false, &middle)
	other := certIssue(t, pkix.Name{CommonName: "other.example.com"}, certFrom, certUntil, false, &root)
	stranger := certIssue(t, pkix.Name{CommonName: "Stranger"}, certFrom, certUntil, true, nil)

	// Two certificates that each name the other as their issuer: every one issues another, and none is the leaf.
	pairKey := certKey(t)
	base := certIssueWith(t, pairKey, pkix.Name{CommonName: "B"}, certFrom, certUntil, true, nil)
	a := certIssue(t, pkix.Name{CommonName: "A"}, certFrom, certUntil, true, &base)
	b := certIssueWith(t, pairKey, pkix.Name{CommonName: "B"}, certFrom, certUntil, true, &a)

	whole := joined(leaf.pem(), middle.pem(), root.pem())
	if !has(factsOf(t, tlsOf(t, whole, leaf.keyPEM(t))), CertSubject) {
		t.Fatal("the control has no leaf: a chain of one leaf is certain")
	}
	for name, crt := range map[string][]byte{
		"a certificate that has nothing to do with the leaf, after it":  joined(whole, stranger.pem()),
		"a certificate that has nothing to do with the leaf, before it": joined(stranger.pem(), whole),
		"two end certificates and no chain":                             joined(leaf.pem(), other.pem()),
		"two end certificates and the chain of one":                     joined(other.pem(), leaf.pem(), middle.pem(), root.pem()),
		"two certificates that name each other as their issuer":         joined(a.pem(), b.pem()),
	} {
		facts := factsOf(t, tlsOf(t, crt, leaf.keyPEM(t)))
		for _, declared := range certificateFields {
			if has(facts, declared.Name) {
				t.Errorf("%s: %s is said though it is not clear which certificate is the leaf", name, declared.Name)
			}
		}
	}
}

// The key fact is a boolean or nothing: it says whether tls.key belongs to the leaf, and when that cannot be said it says nothing and does not say why.
func TestKeyMatchIsABooleanOrAbsent(t *testing.T) {
	_, leaf, _ := tlsSecret(t)
	stranger := certIssue(t, pkix.Name{CommonName: "stranger"}, certFrom, certUntil, false, nil)
	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	rsaLeaf := certIssueWith(t, rsaKey, pkix.Name{CommonName: "rsa.example.com"}, certFrom, certUntil, false, nil)
	sealed := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Headers: map[string]string{"Proc-Type": "4,ENCRYPTED", "DEK-Info": "AES-128-CBC,00"}, Bytes: []byte("sealed")})
	sealedPKCS8 := pem.EncodeToMemory(&pem.Block{Type: "ENCRYPTED PRIVATE KEY", Bytes: []byte("sealed")})
	broken := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: []byte("not a key")})
	parameters := pem.EncodeToMemory(&pem.Block{Type: "EC PARAMETERS", Bytes: []byte{0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07}})
	tru, fls := true, false
	for name, test := range map[string]struct {
		crt, key []byte
		want     *bool
	}{
		"its own key (SEC1)":                          {leaf.pem(), leaf.keyPEM(t), &tru},
		"its own key (PKCS#8)":                        {leaf.pem(), leaf.pkcs8PEM(t), &tru},
		"its own key after the curve parameters":      {leaf.pem(), joined(parameters, leaf.keyPEM(t)), &tru},
		"an RSA key (PKCS#1)":                         {rsaLeaf.pem(), rsaLeaf.keyPEM(t), &tru},
		"an RSA key (PKCS#8)":                         {rsaLeaf.pem(), rsaLeaf.pkcs8PEM(t), &tru},
		"another key":                                 {leaf.pem(), stranger.keyPEM(t), &fls},
		"a key of another kind":                       {leaf.pem(), rsaLeaf.keyPEM(t), &fls},
		"no key":                                      {leaf.pem(), nil, nil},
		"a passphrase (legacy headers)":               {leaf.pem(), sealed, nil},
		"a passphrase (PKCS#8)":                       {leaf.pem(), sealedPKCS8, nil},
		"a key that does not parse":                   {leaf.pem(), broken, nil},
		"text that is no PEM":                         {leaf.pem(), []byte("not a key"), nil},
		"a key in the certificate value is no answer": {joined(leaf.pem(), leaf.keyPEM(t)), nil, nil},
		"a key in the certificate value does not stand for tls.key": {joined(leaf.pem(), leaf.keyPEM(t)), stranger.keyPEM(t), &fls},
	} {
		facts := factsOf(t, tlsOf(t, test.crt, test.key))
		got, found := factBool(t, facts, CertKeyMatch)
		switch {
		case test.want == nil && found:
			t.Errorf("%s: key match = %v, want nothing said", name, got)
		case test.want != nil && (!found || got != *test.want):
			t.Errorf("%s: key match = %v (present %v), want %v", name, got, found, *test.want)
		}
		if subject, _ := factString(t, facts, CertSubject); subject == "" {
			t.Errorf("%s: the certificate is read whatever the key says", name)
		}
	}
}

func TestAPrivateKeyOverTheBoundIsNotParsed(t *testing.T) {
	_, leaf, _ := tlsSecret(t)
	// A PKCS#1 key that states a modulus of 4,200 bits. It is no valid key: the bound is met from its encoding, before any parse that would validate it.
	modulus := new(big.Int).Lsh(big.NewInt(1), 4200)
	der, err := asn1.Marshal(struct {
		Version             int
		N                   *big.Int
		E                   int
		D, P, Q, Dp, Dq, Qi *big.Int
	}{0, modulus, 65537, big.NewInt(1), big.NewInt(1), big.NewInt(1), big.NewInt(1), big.NewInt(1), big.NewInt(1)})
	if err != nil {
		t.Fatal(err)
	}
	huge := pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: der})
	facts := factsOf(t, tlsOf(t, leaf.pem(), huge))
	if has(facts, CertKeyMatch) || !has(facts, CertSubject) {
		t.Errorf("an over-sized key is not checked, and the certificate is still summarized: %+v", facts)
	}
	// And one whose encoding is over the bound is not parsed either.
	large := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: make([]byte, maxPrivateKeyDER+1)})
	if has(factsOf(t, tlsOf(t, leaf.pem(), large)), CertKeyMatch) {
		t.Error("a key over the bound of its encoding is not checked")
	}
}

func TestValuesOverABoundHaveNoFactsAndNoError(t *testing.T) {
	_, leaf, _ := tlsSecret(t)
	var nine []byte
	for i := range maxCertificates + 1 {
		nine = append(nine, certIssue(t, pkix.Name{CommonName: strings.Repeat("c", i+1)}, certFrom, certUntil, false, nil).pem()...)
	}
	notes := func(n int) []byte {
		var blocks []byte
		for range n {
			blocks = append(blocks, pem.EncodeToMemory(&pem.Block{Type: "NOTE", Bytes: []byte("x")})...)
		}
		return blocks
	}
	for name, crt := range map[string][]byte{
		"more certificates than are read":     nine,
		"more text than is read":              joined(leaf.pem(), []byte(strings.Repeat("x", maxCertificateText))),
		"more PEM blocks than are looked at":  joined(leaf.pem(), notes(maxPEMBlocks)),
		"a certificate that is too large":     pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: make([]byte, maxCertificateDER+1)}),
		"a certificate that does not parse":   pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: []byte("not DER")}),
		"a chain of which one does not parse": joined(leaf.pem(), pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: []byte("not DER")})),
	} {
		facts := factsOf(t, tlsOf(t, crt, leaf.keyPEM(t)))
		for _, declared := range certificateFields {
			if has(facts, declared.Name) {
				t.Errorf("%s: %s is a fact of a value that is over a bound", name, declared.Name)
			}
		}
	}
	// The key is over its own bound: the certificate is still summarized, and the key is not checked.
	facts := factsOf(t, tlsOf(t, leaf.pem(), []byte(strings.Repeat("k", maxKeyText))))
	if !has(facts, CertSubject) || has(facts, CertKeyMatch) {
		t.Errorf("a key over the bound is not checked: %+v", facts)
	}
}

func TestSecretWithNoReadableCertificateHasNoCertificateFacts(t *testing.T) {
	_, leaf, _ := tlsSecret(t)
	for name, secret := range map[string]*unstructured.Unstructured{
		"no certificate key":     secretOf(t, "kubernetes.io/tls", map[string][]byte{"tls.key": leaf.keyPEM(t)}),
		"an empty certificate":   secretOf(t, "kubernetes.io/tls", map[string][]byte{"tls.crt": {}, "tls.key": leaf.keyPEM(t)}),
		"text that is no PEM":    tlsOf(t, []byte("hello"), leaf.keyPEM(t)),
		"only a private key":     tlsOf(t, leaf.keyPEM(t), nil),
		"not a TLS Secret":       secretOf(t, "Opaque", map[string][]byte{"tls.crt": leaf.pem(), "tls.key": leaf.keyPEM(t)}),
		"a service account CA":   secretOf(t, "kubernetes.io/service-account-token", map[string][]byte{"ca.crt": leaf.pem()}),
		"a value that is no b64": object(t, map[string]any{"apiVersion": "v1", "kind": "Secret", "type": "kubernetes.io/tls", "metadata": map[string]any{"name": "x"}, "data": map[string]any{"tls.crt": "***"}}),
		"metadata only, as a metadata-only listing returns a Secret": object(t, map[string]any{"apiVersion": "v1", "kind": "Secret", "type": "kubernetes.io/tls", "metadata": map[string]any{"name": "x"}}),
	} {
		facts := factsOf(t, secret)
		for _, declared := range certificateFields {
			if has(facts, declared.Name) {
				t.Errorf("%s: %s is a fact of a Secret that holds no certificate it can read", name, declared.Name)
			}
		}
	}
}

// A summary is made once for each value of the data. A change of a Secret's metadata (a label, an annotation, its managed fields) leaves its data as it was and finds the summary it made; a change of the data makes another.
func TestASummaryIsMadeOnceForEachValueOfTheData(t *testing.T) {
	secret, leaf, _ := tlsSecret(t)
	native := NewNative("", "secrets", "Secret", testKinds())
	extractor := native.For("kubernetes", "cluster")
	computed := &native.summaries.computed
	before := computed.Load()
	resource.Derive[*unstructured.Unstructured](extractor, secret)
	for _, label := range []string{"a", "b", "c"} {
		changed := secret.DeepCopy()
		changed.SetLabels(map[string]string{"edited": label})
		changed.SetResourceVersion(label)
		resource.Derive[*unstructured.Unstructured](extractor, changed)
	}
	if got := computed.Load() - before; got != 1 {
		t.Fatalf("%d summaries for one value of the data, want 1", got)
	}

	rotated := certIssue(t, pkix.Name{CommonName: "shop.example.com"}, certFrom, certUntil.Add(24*time.Hour), false, nil)
	resource.Derive[*unstructured.Unstructured](extractor, tlsOf(t, rotated.pem(), rotated.keyPEM(t)))
	resource.Derive[*unstructured.Unstructured](extractor, tlsOf(t, leaf.pem(), nil))
	if got := computed.Load() - before; got != 3 {
		t.Fatalf("%d summaries after two other values, want 3", got)
	}

	// What has nothing to say is remembered as well: a Secret that holds no certificate is not parsed again for a change of its metadata.
	nothing := tlsOf(t, []byte("hello"), nil)
	resource.Derive[*unstructured.Unstructured](extractor, nothing)
	mark := computed.Load()
	resource.Derive[*unstructured.Unstructured](extractor, nothing.DeepCopy())
	if computed.Load() != mark {
		t.Error("a value with nothing to say was summarized again")
	}
}

// A cache belongs to one connection: the catalog of each connection makes the facts of the Secret kind, with a cache of its own, so that what one connection read is read again by another.
func TestTwoConnectionsShareNoSummaries(t *testing.T) {
	secret, _, _ := tlsSecret(t)
	first, second := NewNative("", "secrets", "Secret", testKinds()), NewNative("", "secrets", "Secret", testKinds())
	for _, native := range []*Native{first, second, first, second} {
		resource.Derive[*unstructured.Unstructured](native.For("kubernetes", "cluster"), secret)
	}
	for name, native := range map[string]*Native{"first": first, "second": second} {
		if got := native.summaries.computed.Load(); got != 1 {
			t.Errorf("the %s connection made %d summaries of one value, want 1: it reads what it has not read, and not again what it has", name, got)
		}
		if native.Remembered() != 1 {
			t.Errorf("the %s connection remembers %d summaries, want 1", name, native.Remembered())
		}
	}
}

// What the cache keeps names an entry by an HMAC under a key of its own, and never by a digest that anyone can compute: two caches name one value differently, and none names it by the SHA-256 of it, which would let a guess of a certificate or of a key
// be checked against what is kept.
func TestTheCacheNamesWhatItKeepsByAKeyOfItsOwn(t *testing.T) {
	_, leaf, _ := tlsSecret(t)
	crt, key := base64.StdEncoding.EncodeToString(leaf.pem()), base64.StdEncoding.EncodeToString(leaf.keyPEM(t))
	named := func() [sha256.Size]byte {
		t.Helper()
		cache := newSummaryCache()
		cache.of(crt, key)
		cache.mu.Lock()
		defer cache.mu.Unlock()
		if len(cache.current) != 1 {
			t.Fatalf("a cache asked for one value holds %d", len(cache.current))
		}
		for name := range cache.current {
			return name
		}
		return [sha256.Size]byte{}
	}
	first, second := named(), named()
	if first == second {
		t.Error("two caches name one value alike: the key of a cache is not its own")
	}
	var prefixed []byte
	for _, text := range []string{crt, key} {
		prefixed = binary.BigEndian.AppendUint64(prefixed, uint64(len(text)))
		prefixed = append(prefixed, text...)
	}
	for what, digest := range map[string][sha256.Size]byte{
		"the digest of the two values":                  sha256.Sum256([]byte(crt + key)),
		"the digest of the two values with their sizes": sha256.Sum256(prefixed),
		"the digest of the key":                         sha256.Sum256([]byte(key)),
		"the digest of the certificate":                 sha256.Sum256([]byte(crt)),
	} {
		if first == digest || second == digest {
			t.Errorf("an entry is named by %s", what)
		}
	}
}

// A kind whose connection stopped remembers nothing: what it held is gone, and what is asked for after is summarized and not kept.
func TestRetiringAKindDropsItsSummariesAndKeepsNoMore(t *testing.T) {
	secret, _, _ := tlsSecret(t)
	native := NewNative("", "secrets", "Secret", testKinds())
	extractor := native.For("kubernetes", "cluster")
	resource.Derive[*unstructured.Unstructured](extractor, secret)
	if native.Remembered() != 1 {
		t.Fatalf("%d summaries remembered, want 1", native.Remembered())
	}

	native.Retire()
	if native.Remembered() != 0 {
		t.Fatalf("%d summaries remembered after the kind was retired", native.Remembered())
	}
	// An extractor that is still deriving derives as before, and keeps nothing.
	computed := native.summaries.computed.Load()
	derived := resource.Derive[*unstructured.Unstructured](extractor, secret.DeepCopy())
	resource.Derive[*unstructured.Unstructured](extractor, secret.DeepCopy())
	if !has(derived.Facts, CertSubject) {
		t.Error("a kind that was retired derives no facts")
	}
	if got := native.summaries.computed.Load() - computed; got != 2 || native.Remembered() != 0 {
		t.Errorf("after the kind was retired %d summaries were made for two derivations and %d are remembered, want 2 and 0", got, native.Remembered())
	}

	// A kind that keeps nothing, and no kind at all, are retired as well.
	var none *Native
	none.Retire()
	NewNative("apps", "deployments", "Deployment", testKinds()).Retire()
	if none.Remembered() != 0 || NewNative("apps", "deployments", "Deployment", testKinds()).Remembered() != 0 {
		t.Error("a kind that keeps no summaries remembers some")
	}
}

func TestTheSummaryCacheIsBoundedByTwoGenerations(t *testing.T) {
	cache := newSummaryCache()
	for i := range 3*summaryCacheEntries + 1 {
		cache.of(strings.Repeat("a", i+1), "")
	}
	cache.mu.Lock()
	defer cache.mu.Unlock()
	if len(cache.current) > summaryCacheEntries || len(cache.previous) > summaryCacheEntries {
		t.Errorf("the cache holds %d and %d summaries, at most %d each", len(cache.current), len(cache.previous), summaryCacheEntries)
	}
}

func TestCertificateFactsNeverHoldAnyOfTheKey(t *testing.T) {
	secret, leaf, _ := tlsSecret(t)
	encoded, err := json.Marshal(factsOf(t, secret))
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalECPrivateKey(leaf.key.(*ecdsa.PrivateKey))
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
	facts := factsOf(t, tlsOf(t, long.pem(), nil))
	subject, ok := factString(t, facts, CertSubject)
	if !ok || len(subject) > resource.MaxFactTextBytes || !utf8.ValidString(subject) || !strings.HasPrefix(subject, "é") {
		t.Errorf("subject = %d bytes, valid %v", len(subject), utf8.ValidString(subject))
	}
	// A character that reorders the text around it, and a control character, are written as escapes: a name cannot hide what it says.
	spoof := certIssue(t, pkix.Name{CommonName: "evil\u202egpj.exe\x07"}, certFrom, certUntil, false, nil)
	if got, _ := factString(t, factsOf(t, tlsOf(t, spoof.pem(), nil)), CertSubject); got != `evil\u{202E}gpj.exe\u{7}` {
		t.Errorf("subject = %q", got)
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
		if got, _ := factString(t, factsOf(t, tlsOf(t, test.issued.pem(), nil)), CertSubject); got != test.want {
			t.Errorf("%s: subject = %q, want %q", name, got, test.want)
		}
	}
}

func TestCertificateFactsAreDeclaredAndNeverRecordedInHistory(t *testing.T) {
	declared := map[string]resource.FactField{}
	for _, field := range Fields("", "secrets") {
		declared[field.Name] = field
	}
	for name, kind := range map[string]resource.FactKind{
		CertSubject: resource.FactKindString, CertIssuer: resource.FactKindString, CertNotBefore: resource.FactKindNumber,
		CertNotAfter: resource.FactKindNumber, CertChainLength: resource.FactKindNumber, CertKeyMatch: resource.FactKindBool,
	} {
		field, ok := declared[name]
		if !ok {
			t.Errorf("%s is not declared for a Secret", name)
			continue
		}
		if field.Kind != kind {
			t.Errorf("%s is a %s fact, want %s", name, field.Kind, kind)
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
