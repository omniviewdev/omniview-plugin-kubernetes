package certinfo

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

// fixture is a file of testdata/.
func fixture(t testing.TB, name string) []byte {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", name))
	require.NoError(t, err)
	return data
}

// parseFixture is what Parse says of a file of testdata/.
func parseFixture(t testing.TB, name string) Bundle {
	t.Helper()
	return Parse(fixture(t, name))
}

// certificateOf is the certificate of the block at an index, and fails the test when the block is none.
func certificateOf(t testing.TB, bundle Bundle, index int) Certificate {
	t.Helper()
	require.Less(t, index, len(bundle.Blocks))
	block := bundle.Blocks[index]
	require.Equal(t, KindCertificate, block.Kind, "block %d: %s", index, block.Error)
	require.NotNil(t, block.Certificate)
	return *block.Certificate
}

// extensionOf is the first extension of a kind, and fails the test when there is none.
func extensionOf(t testing.TB, cert Certificate, kind string) Extension {
	t.Helper()
	for _, ext := range cert.Extensions {
		if ext.Kind == kind {
			return ext
		}
	}
	t.Fatalf("the certificate has no %s extension", kind)
	return Extension{}
}

func firstPEMBlock(t testing.TB, text []byte) *pem.Block {
	t.Helper()
	block, _ := pem.Decode(text)
	require.NotNil(t, block)
	return block
}

// jsonOf is what a page receives of a value.
func jsonOf(t testing.TB, value any) string {
	t.Helper()
	out, err := json.Marshal(value)
	require.NoError(t, err)
	return string(out)
}

// A throwaway authority and what it signs, made in memory with Ed25519 keys from fixed seeds: nothing here is secret, and nothing is kept.
type authority struct {
	cert *x509.Certificate
	key  ed25519.PrivateKey
	der  []byte
}

func seededKey(seed string) ed25519.PrivateKey {
	sum := sha256.Sum256([]byte(seed))
	return ed25519.NewKeyFromSeed(sum[:])
}

var epoch = time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC)

func newAuthority(t testing.TB, name string, mutate func(*x509.Certificate)) authority {
	t.Helper()
	template := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: name},
		NotBefore:             epoch,
		NotAfter:              epoch.AddDate(10, 0, 0),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	if mutate != nil {
		mutate(template)
	}
	key := seededKey("authority " + name)
	der, err := x509.CreateCertificate(rand.Reader, template, template, key.Public(), key)
	require.NoError(t, err)
	cert, err := x509.ParseCertificate(der)
	require.NoError(t, err)
	return authority{cert: cert, key: key, der: der}
}

// issue makes a certificate under the authority, for a subject whose key comes from `seed`.
func (a authority) issue(t testing.TB, subject pkix.Name, seed string, mutate func(*x509.Certificate)) (*x509.Certificate, []byte) {
	t.Helper()
	template := &x509.Certificate{
		SerialNumber:          big.NewInt(2),
		Subject:               subject,
		NotBefore:             epoch,
		NotAfter:              epoch.AddDate(1, 0, 0),
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
	}
	if mutate != nil {
		mutate(template)
	}
	key := seededKey(seed)
	der, err := x509.CreateCertificate(rand.Reader, template, a.cert, key.Public(), a.key)
	require.NoError(t, err)
	cert, err := x509.ParseCertificate(der)
	require.NoError(t, err)
	return cert, der
}

// authorityOf is an authority whose certificate is already made (by another) and whose key comes from `seed`.
func authorityOf(t testing.TB, der []byte, seed string) authority {
	t.Helper()
	cert, err := x509.ParseCertificate(der)
	require.NoError(t, err)
	return authority{cert: cert, key: seededKey(seed), der: der}
}

func pemText(label string, der []byte) []byte {
	return pem.EncodeToMemory(&pem.Block{Type: label, Bytes: der})
}

func concat(parts ...[]byte) []byte {
	var out []byte
	for _, part := range parts {
		out = append(out, part...)
	}
	return out
}

// needles are the forms in which a secret could be found in anything a package makes: its bytes as base64 (the whole, and windows of it, so that a part is found too), as hex in both cases, and as the decimal digits of a number.
func needles(secret []byte) []string {
	found := []string{base64.StdEncoding.EncodeToString(secret), hex.EncodeToString(secret), strings.ToUpper(hex.EncodeToString(secret))}
	encoded := base64.StdEncoding.EncodeToString(secret)
	for start := 0; start+24 <= len(encoded) && start < 4*24; start += 24 {
		found = append(found, encoded[start:start+24])
	}
	if len(secret) >= 12 {
		found = append(found, hex.EncodeToString(secret[:12]), strings.ToUpper(hex.EncodeToString(secret[:12])))
	}
	// A secret that is text (the digits of a number, a password) is itself what is looked for.
	if len(secret) >= 8 && isASCIIText(secret) {
		found = append(found, string(secret))
	}
	return found
}

func isASCIIText(b []byte) bool {
	for _, c := range b {
		if c < 0x20 || c > 0x7e {
			return false
		}
	}
	return true
}

// findLeak is the first form of any of the secrets that the haystack holds.
func findLeak(haystack string, secrets ...[]byte) (string, bool) {
	for _, secret := range secrets {
		for _, needle := range needles(secret) {
			if strings.Contains(haystack, needle) {
				return needle, true
			}
		}
	}
	return "", false
}

func requireNoneOf(t testing.TB, what, haystack string, secrets ...[]byte) {
	t.Helper()
	if needle, found := findLeak(haystack, secrets...); found {
		t.Fatalf("%s holds a secret as %q...", what, needle[:min(len(needle), 12)])
	}
}

// der builds a DER element: a tag byte and its content.
func der(tag byte, content ...[]byte) []byte {
	body := concat(content...)
	switch {
	case len(body) < 0x80:
		return concat([]byte{tag, byte(len(body))}, body)
	case len(body) < 0x100:
		return concat([]byte{tag, 0x81, byte(len(body))}, body)
	default:
		return concat([]byte{tag, 0x82, byte(len(body) >> 8), byte(len(body))}, body)
	}
}

func derOID(dotted string) []byte {
	arcs := strings.Split(dotted, ".")
	numbers := make([]*big.Int, len(arcs))
	for i, arc := range arcs {
		numbers[i], _ = new(big.Int).SetString(arc, 10)
	}
	first := new(big.Int).Add(new(big.Int).Mul(numbers[0], big.NewInt(40)), numbers[1])
	body := base128(first)
	for _, number := range numbers[2:] {
		body = append(body, base128(number)...)
	}
	return der(0x06, body)
}

func base128(n *big.Int) []byte {
	if n.Sign() == 0 {
		return []byte{0}
	}
	var digits []byte
	rest := new(big.Int).Set(n)
	for rest.Sign() > 0 {
		digits = append([]byte{byte(new(big.Int).And(rest, big.NewInt(0x7f)).Int64())}, digits...)
		rest.Rsh(rest, 7)
	}
	for i := 0; i < len(digits)-1; i++ {
		digits[i] |= 0x80
	}
	return digits
}

func derSequence(content ...[]byte) []byte { return der(0x30, content...) }
func derSet(content ...[]byte) []byte      { return der(0x31, content...) }
func derInt(n int) []byte {
	if n == 0 {
		return der(0x02, []byte{0})
	}
	var body []byte
	for v := n; v > 0; v >>= 8 {
		body = append([]byte{byte(v & 0xff)}, body...)
	}
	if body[0]&0x80 != 0 {
		body = append([]byte{0}, body...)
	}
	return der(0x02, body)
}
func derBool(v bool) []byte {
	if v {
		return der(0x01, []byte{0xff})
	}
	return der(0x01, []byte{0})
}
func derOctets(b []byte) []byte { return der(0x04, b) }
func derUTF8(s string) []byte   { return der(0x0c, []byte(s)) }
func derIA5(s string) []byte    { return der(0x16, []byte(s)) }
func derNull() []byte           { return der(0x05) }
func derBits(unused byte, b []byte) []byte {
	return der(0x03, []byte{unused}, b)
}
func ctxPrimitive(n byte, b []byte) []byte      { return der(0x80|n, b) }
func ctxConstructed(n byte, c ...[]byte) []byte { return der(0xa0|n, c...) }
