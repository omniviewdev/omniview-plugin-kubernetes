package certinfo

import (
	"crypto"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/pem"
	"math/big"
	"strings"
	"sync"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

var (
	rsaOnce sync.Once
	rsaKey  *rsa.PrivateKey
)

// theRSAKey is a 2048 bit key made once for the tests that need one: nothing is kept of it after the run.
func theRSAKey(t testing.TB) *rsa.PrivateKey {
	t.Helper()
	rsaOnce.Do(func() {
		key, err := rsa.GenerateKey(rand.Reader, 2048)
		require.NoError(t, err)
		rsaKey = key
	})
	return rsaKey
}

// spkiDigest is the digest the model gives a public key: the SHA-256 of its DER SubjectPublicKeyInfo.
func spkiDigest(t testing.TB, public crypto.PublicKey) string {
	t.Helper()
	spki, err := x509.MarshalPKIXPublicKey(public)
	require.NoError(t, err)
	return digest(spki)
}

// secretsOf are all the bytes of a private key that must never be found in anything the package makes.
type privateKeyCase struct {
	name      string
	text      []byte
	secrets   [][]byte
	want      PrivateKey
	wantError string
}

func decimal(n *big.Int) []byte { return []byte(n.String()) }

// scalar is the secret number of an elliptic-curve key, as the bytes a file would hold it as.
func scalar(t *testing.T, key *ecdsa.PrivateKey) []byte {
	t.Helper()
	raw, err := key.Bytes()
	require.NoError(t, err)
	return raw
}

func privateKeyCases(t *testing.T) []privateKeyCase {
	t.Helper()
	rsaPrivate := theRSAKey(t)
	rsaPKCS1 := x509.MarshalPKCS1PrivateKey(rsaPrivate)
	rsaPKCS8, err := x509.MarshalPKCS8PrivateKey(rsaPrivate)
	require.NoError(t, err)
	rsaSecrets := [][]byte{rsaPKCS1, rsaPKCS8, rsaPrivate.D.Bytes(), rsaPrivate.Primes[0].Bytes(), rsaPrivate.Primes[1].Bytes(), decimal(rsaPrivate.D), decimal(rsaPrivate.Primes[0])}
	rsaDigest := spkiDigest(t, &rsaPrivate.PublicKey)

	ecPrivate, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)
	ecSEC1, err := x509.MarshalECPrivateKey(ecPrivate)
	require.NoError(t, err)
	ecPKCS8, err := x509.MarshalPKCS8PrivateKey(ecPrivate)
	require.NoError(t, err)
	ecScalar := scalar(t, ecPrivate)
	ecSecrets := [][]byte{ecSEC1, ecPKCS8, ecScalar, decimal(new(big.Int).SetBytes(ecScalar))}
	ecDigest := spkiDigest(t, &ecPrivate.PublicKey)

	p384, err := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	require.NoError(t, err)
	p384DER, err := x509.MarshalPKCS8PrivateKey(p384)
	require.NoError(t, err)
	p521, err := ecdsa.GenerateKey(elliptic.P521(), rand.Reader)
	require.NoError(t, err)
	p521DER, err := x509.MarshalPKCS8PrivateKey(p521)
	require.NoError(t, err)

	edPrivate := seededKey("a private key of the tests")
	edPKCS8, err := x509.MarshalPKCS8PrivateKey(edPrivate)
	require.NoError(t, err)
	edSecrets := [][]byte{edPKCS8, edPrivate.Seed(), []byte(edPrivate)}
	edDigest := spkiDigest(t, edPrivate.Public())

	x25519, err := ecdh.X25519().GenerateKey(rand.Reader)
	require.NoError(t, err)
	x25519DER, err := x509.MarshalPKCS8PrivateKey(x25519)
	require.NoError(t, err)

	encrypted, err := x509.EncryptPEMBlock(rand.Reader, "RSA PRIVATE KEY", rsaPKCS1, []byte("a passphrase"), x509.PEMCipherAES256) //nolint:staticcheck // The legacy format is what is being read.
	require.NoError(t, err)
	encryptedPKCS8 := make([]byte, 120)
	_, err = rand.Read(encryptedPKCS8)
	require.NoError(t, err)
	garbage := make([]byte, 90)
	_, err = rand.Read(garbage)
	require.NoError(t, err)

	sshPlain := openSSHFile("none", "none", "", "ssh-ed25519", sshString(edPrivate.Public().(ed25519.PublicKey)))
	sshEncrypted := openSSHFile("aes256-ctr", "bcrypt", "salt-and-rounds", "ssh-ed25519", sshString(edPrivate.Public().(ed25519.PublicKey)))
	sshRSA := openSSHFile("none", "none", "", "ssh-rsa", concat(sshMPInt(big.NewInt(int64(rsaPrivate.E))), sshMPInt(rsaPrivate.N)))
	ecPoint, err := ecPrivate.PublicKey.Bytes()
	require.NoError(t, err)
	sshEC := openSSHFile("none", "none", "", "ecdsa-sha2-nistp256", concat(sshString([]byte("nistp256")), sshString(ecPoint)))

	return []privateKeyCase{
		{"PKCS#1 RSA", pemText("RSA PRIVATE KEY", rsaPKCS1), rsaSecrets, PrivateKey{Format: FormatPKCS1, Algorithm: "RSA", Bits: 2048, SHA256: rsaDigest}, ""},
		{"PKCS#8 RSA", pemText("PRIVATE KEY", rsaPKCS8), rsaSecrets, PrivateKey{Format: FormatPKCS8, Algorithm: "RSA", Bits: 2048, SHA256: rsaDigest}, ""},
		{"SEC1 P-256", pemText("EC PRIVATE KEY", ecSEC1), ecSecrets, PrivateKey{Format: FormatSEC1, Algorithm: "ECDSA", Bits: 256, Curve: "P-256", SHA256: ecDigest}, ""},
		{"PKCS#8 P-256", pemText("PRIVATE KEY", ecPKCS8), ecSecrets, PrivateKey{Format: FormatPKCS8, Algorithm: "ECDSA", Bits: 256, Curve: "P-256", SHA256: ecDigest}, ""},
		{"PKCS#8 P-384", pemText("PRIVATE KEY", p384DER), [][]byte{p384DER, scalar(t, p384)}, PrivateKey{Format: FormatPKCS8, Algorithm: "ECDSA", Bits: 384, Curve: "P-384", SHA256: spkiDigest(t, &p384.PublicKey)}, ""},
		{"PKCS#8 P-521", pemText("PRIVATE KEY", p521DER), [][]byte{p521DER, scalar(t, p521)}, PrivateKey{Format: FormatPKCS8, Algorithm: "ECDSA", Bits: 521, Curve: "P-521", SHA256: spkiDigest(t, &p521.PublicKey)}, ""},
		{"PKCS#8 Ed25519", pemText("PRIVATE KEY", edPKCS8), edSecrets, PrivateKey{Format: FormatPKCS8, Algorithm: "Ed25519", Bits: 256, SHA256: edDigest}, ""},
		{"PKCS#8 X25519", pemText("PRIVATE KEY", x25519DER), [][]byte{x25519DER, x25519.Bytes()}, PrivateKey{Format: FormatPKCS8, Algorithm: "X25519", Bits: 256, SHA256: spkiDigest(t, x25519.PublicKey())}, ""},
		{"legacy encrypted RSA", pem.EncodeToMemory(encrypted), [][]byte{rsaPKCS1, rsaPrivate.D.Bytes(), rsaPrivate.Primes[0].Bytes(), encrypted.Bytes}, PrivateKey{Format: FormatPKCS1, Encrypted: true, Algorithm: "RSA"}, ""},
		{"PKCS#8 encrypted", pemText("ENCRYPTED PRIVATE KEY", encryptedPKCS8), [][]byte{encryptedPKCS8}, PrivateKey{Format: FormatPKCS8, Encrypted: true}, ""},
		{"OpenSSH Ed25519", pemText("OPENSSH PRIVATE KEY", sshPlain), [][]byte{edPrivate.Seed(), []byte(edPrivate), sshPlain}, PrivateKey{Format: FormatOpenSSH, Algorithm: "Ed25519", Bits: 256, SHA256: edDigest}, ""},
		{"OpenSSH Ed25519 encrypted", pemText("OPENSSH PRIVATE KEY", sshEncrypted), [][]byte{edPrivate.Seed(), sshEncrypted}, PrivateKey{Format: FormatOpenSSH, Encrypted: true, Algorithm: "Ed25519", Bits: 256, SHA256: edDigest}, ""},
		{"OpenSSH RSA", pemText("OPENSSH PRIVATE KEY", sshRSA), [][]byte{sshRSA, rsaPrivate.D.Bytes()}, PrivateKey{Format: FormatOpenSSH, Algorithm: "RSA", Bits: 2048, SHA256: rsaDigest}, ""},
		{"OpenSSH ECDSA", pemText("OPENSSH PRIVATE KEY", sshEC), [][]byte{sshEC, ecScalar}, PrivateKey{Format: FormatOpenSSH, Algorithm: "ECDSA", Bits: 256, Curve: "P-256"}, ""},
		{"DSA", pemText("DSA PRIVATE KEY", garbage), [][]byte{garbage}, PrivateKey{Format: FormatLegacy, Algorithm: "DSA"}, ""},
		{"a format nobody here knows", pemText("FOO PRIVATE KEY", garbage), [][]byte{garbage}, PrivateKey{Format: FormatUnknown}, ""},
		{"a PGP key block", pemText("PGP PRIVATE KEY BLOCK", garbage), [][]byte{garbage}, PrivateKey{Format: FormatUnknown}, ""},
		{"a PKCS#8 key that is damaged", pemText("PRIVATE KEY", garbage), [][]byte{garbage}, PrivateKey{Format: FormatPKCS8}, errPrivateKeyAlgorithm},
		{"a PKCS#1 key that is damaged", pemText("RSA PRIVATE KEY", garbage), [][]byte{garbage}, PrivateKey{Format: FormatPKCS1, Algorithm: "RSA"}, errPrivateKeyRead},
		{"a SEC1 key that is damaged", pemText("EC PRIVATE KEY", garbage), [][]byte{garbage}, PrivateKey{Format: FormatSEC1, Algorithm: "ECDSA"}, errPrivateKeyRead},
		{"an OpenSSH key that is damaged", pemText("OPENSSH PRIVATE KEY", garbage), [][]byte{garbage}, PrivateKey{Format: FormatOpenSSH}, errPrivateKeyRead},
	}
}

func sshString(b []byte) []byte {
	return concat(binary.BigEndian.AppendUint32(nil, uint32(len(b))), b)
}

func sshMPInt(n *big.Int) []byte {
	b := n.Bytes()
	if len(b) > 0 && b[0]&0x80 != 0 {
		b = append([]byte{0}, b...)
	}
	return sshString(b)
}

// openSSHFile is an OpenSSH private key file's bytes: the magic, the cipher and key derivation, one public key in the clear, and a private section that is not a real one (it holds filler, which the tests look for).
func openSSHFile(cipher, kdf, options, keyType string, keyFields []byte) []byte {
	public := concat(sshString([]byte(keyType)), keyFields)
	private := make([]byte, 96)
	_, _ = rand.Read(private)
	return concat([]byte(openSSHMagic), sshString([]byte(cipher)), sshString([]byte(kdf)), sshString([]byte(options)), binary.BigEndian.AppendUint32(nil, 1), sshString(public), sshString(private))
}

// The scan that holds every test above to "never carried" must be able to find a leak: this is its control. Each form below is a way a key could end up in the model, and each is found.
func TestTheLeakScanFindsTheFormsAKeyCouldTake(t *testing.T) {
	secret := []byte("0123456789abcdefghijklmnopqrstuvwxyz-secret-bytes-0123456789")
	encoded := base64.StdEncoding.EncodeToString(secret)
	for name, haystack := range map[string]string{
		"its base64":              `{"x":"` + encoded + `"}`,
		"a line of its PEM":       "-----BEGIN PRIVATE KEY-----\n" + encoded[:64] + "\n",
		"its lower case hex":      `{"x":"` + hex.EncodeToString(secret) + `"}`,
		"its upper case hex":      `{"x":"` + strings.ToUpper(hex.EncodeToString(secret)) + `"}`,
		"the start of it, as hex": `{"x":"` + strings.ToUpper(hex.EncodeToString(secret[:12])) + `"}`,
		"a window of its base64":  `{"x":"` + encoded[24:48] + `"}`,
		"the text it is":          `{"x":"` + string(secret) + `"}`,
	} {
		_, found := findLeak(haystack, secret)
		assert.True(t, found, name)
	}
	_, found := findLeak(`{"x":"nothing of it"}`, secret)
	assert.False(t, found)
}

func TestAPrivateKeyIsIdentifiedAndNeverCarried(t *testing.T) {
	for _, tc := range privateKeyCases(t) {
		t.Run(tc.name, func(t *testing.T) {
			bundle := Parse(tc.text)
			require.Len(t, bundle.Blocks, 1)
			block := bundle.Blocks[0]
			require.Equal(t, KindPrivateKey, block.Kind)
			require.NotNil(t, block.PrivateKey)
			assert.Equal(t, tc.want, *block.PrivateKey)
			assert.Equal(t, tc.wantError, block.Error)
			assert.Empty(t, block.PEM, "a private key is not exported")
			assert.Nil(t, bundle.Chain)

			// What a page receives of the key holds no byte of it, in any of the forms the bytes could be written in: not the DER, not the PEM's lines, not the numbers, not the seed.
			out := jsonOf(t, bundle)
			requireNoneOf(t, "the model", out, tc.secrets...)
			requireNoneOf(t, "the model", out, tc.text)

			// An error never repeats what the parser said: the words are fixed.
			if tc.wantError != "" {
				assert.Contains(t, []string{errPrivateKeyRead, errPrivateKeyAlgorithm}, block.Error)
			}
		})
	}
}

func TestAPrivateKeyOfAnotherLabelIsStillAPrivateKey(t *testing.T) {
	for _, label := range []string{"PRIVATE KEY", "RSA PRIVATE KEY", "EC PRIVATE KEY", "ENCRYPTED PRIVATE KEY", "ANYTHING PRIVATE KEY", "SOMETHING PRIVATE KEY BLOCK"} {
		bundle := Parse(pemText(label, []byte("not a real key at all")))
		require.Len(t, bundle.Blocks, 1, label)
		assert.Equal(t, KindPrivateKey, bundle.Blocks[0].Kind, label)
		assert.Empty(t, bundle.Blocks[0].PEM, label)
	}
	// A label that merely mentions a key is not one.
	assert.Equal(t, KindOther, Parse(pemText("PRIVATE KEY USAGE", []byte("x"))).Blocks[0].Kind)
}

func TestAKeyIsNotCarriedWhenSomethingElseIsLabelledAsACertificate(t *testing.T) {
	// A key that was pasted under a CERTIFICATE label does not parse as one. The error says so in fixed words, and nothing of the key.
	key := theRSAKey(t)
	der := x509.MarshalPKCS1PrivateKey(key)
	pkcs8, err := x509.MarshalPKCS8PrivateKey(key)
	require.NoError(t, err)
	for _, body := range [][]byte{der, pkcs8} {
		bundle := Parse(pemText("CERTIFICATE", body))
		require.Len(t, bundle.Blocks, 1)
		assert.Equal(t, KindInvalid, bundle.Blocks[0].Kind)
		assert.Equal(t, errCertificate, bundle.Blocks[0].Error)
		out := jsonOf(t, bundle)
		requireNoneOf(t, "the model", out, body, key.D.Bytes(), key.Primes[0].Bytes())
	}
}

func TestAPrivateKeyIsMatchedToTheCertificateItBelongsTo(t *testing.T) {
	root := newAuthority(t, "Match Root", nil)
	leaf, leafDER := root.issue(t, pkix.Name{CommonName: "match.example.com"}, "the leaf of a pair", nil)
	_ = leaf
	pair := seededKey("the leaf of a pair")
	pairDER, err := x509.MarshalPKCS8PrivateKey(pair)
	require.NoError(t, err)
	other, err := x509.MarshalPKCS8PrivateKey(seededKey("a key that belongs to nothing here"))
	require.NoError(t, err)

	// In one value, as a combined PEM holds them.
	combined := Parse(concat(pemText("CERTIFICATE", leafDER), pemText("PRIVATE KEY", pairDER)))
	assert.Equal(t, []Ref{{Block: 0}}, combined.Blocks[1].PrivateKey.Matches)

	// In several values read together, as the keys of a TLS Secret are.
	results := Inspect([]Source{
		{Key: "tls.crt", Data: concat(pemText("CERTIFICATE", leafDER), pemText("CERTIFICATE", root.der))},
		{Key: "tls.key", Data: pemText("PRIVATE KEY", pairDER)},
		{Key: "other.key", Data: pemText("PRIVATE KEY", other)},
	})
	assert.Equal(t, []Ref{{Key: "tls.crt", Block: 0}}, results[1].Bundle.Blocks[0].PrivateKey.Matches)
	assert.Empty(t, results[2].Bundle.Blocks[0].PrivateKey.Matches, "a key that belongs to none of them matches none")
	assert.Equal(t, results[0].Bundle.Blocks[0].Certificate.PublicKey.SHA256, results[1].Bundle.Blocks[0].PrivateKey.SHA256)

	// A request and a public key are matched too.
	request, err := x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{Subject: pkix.Name{CommonName: "match.example.com"}}, pair)
	require.NoError(t, err)
	spki, err := x509.MarshalPKIXPublicKey(pair.Public())
	require.NoError(t, err)
	both := Parse(concat(pemText("PRIVATE KEY", pairDER), pemText("CERTIFICATE REQUEST", request), pemText("PUBLIC KEY", spki)))
	assert.Equal(t, []Ref{{Block: 1}, {Block: 2}}, both.Blocks[0].PrivateKey.Matches)
}

func TestAPrivateKeyThatIsEncryptedIsMatchedToNothingBecauseNothingIsKnownOfIt(t *testing.T) {
	root := newAuthority(t, "Encrypted Root", nil)
	bundle := Parse(concat(root.certPEM(), pemText("ENCRYPTED PRIVATE KEY", []byte("encrypted bytes"))))
	assert.Empty(t, bundle.Blocks[1].PrivateKey.Matches)
	assert.Empty(t, bundle.Blocks[1].PrivateKey.SHA256)
}

func (a authority) certPEM() []byte { return pemText("CERTIFICATE", a.der) }

func TestEveryKindOfPrivateKeyInOneValueIsFoundAmongOtherBlocks(t *testing.T) {
	root := newAuthority(t, "Mixed Root", nil)
	key, err := x509.MarshalPKCS8PrivateKey(seededKey("mixed"))
	require.NoError(t, err)
	value := concat([]byte("# tls.pem\n"), root.certPEM(), pemText("PRIVATE KEY", key), pemText("CERTIFICATE REQUEST", mustRequest(t)), pemText("DH PARAMETERS", []byte("params")), pemText("X509 CRL", []byte("crl")))
	bundle := Parse(value)
	kinds := make([]string, len(bundle.Blocks))
	for i, block := range bundle.Blocks {
		kinds[i] = block.Kind
	}
	assert.Equal(t, []string{KindCertificate, KindPrivateKey, KindRequest, KindOther, KindOther}, kinds)
	assert.Equal(t, "DH PARAMETERS", bundle.Blocks[3].Label)
	assert.Empty(t, bundle.Blocks[3].Error, "a block of a kind that is not read is not an error")
	assert.Len(t, bundle.Chain.Links, 1, "the chain is of the certificates only")
}

func mustRequest(t testing.TB) []byte {
	t.Helper()
	request, err := x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{Subject: pkix.Name{CommonName: "mixed.example.com"}, DNSNames: []string{"mixed.example.com"}}, seededKey("mixed request"))
	require.NoError(t, err)
	return request
}
