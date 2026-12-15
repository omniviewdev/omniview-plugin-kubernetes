package certinfo

import (
	"crypto/x509"
	"crypto/x509/pkix"
	"flag"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

var update = flag.Bool("update", false, "rewrite the fixtures that are made by these tests, which are the same bytes every time")

// The chain of the TLS pair: a leaf and its issuing authority, made with Ed25519 keys whose seeds are in the tests, so that the file is the same bytes each time (an Ed25519 signature is deterministic). The leaf's private key is not in the file: a test
// that needs it derives it from its seed, `tlsPairLeafSeed`, and it is the key `ui/src/certs/fixtures` and the action's tests pair with it.
const (
	tlsPairLeafSeed     = "tls pair leaf"
	tlsPairFixture      = "tls-pair-chain.pem"
	tlsPairIntermediate = "tls pair intermediate"
)

var hundredYears = 100

func makeTLSPairChain(t testing.TB) []byte {
	t.Helper()
	root := newAuthority(t, "TLS Pair Root", nil)
	intermediateCert, intermediateDER := root.issue(t, pkix.Name{CommonName: "TLS Pair Issuing CA", Organization: []string{"Example Trust"}}, tlsPairIntermediate, func(c *x509.Certificate) {
		caTemplate(c)
		c.NotAfter = epoch.AddDate(hundredYears, 0, 0)
	})
	issuer := authority{cert: intermediateCert, key: seededKey(tlsPairIntermediate), der: intermediateDER}
	_, leafDER := issuer.issue(t, pkix.Name{CommonName: "pair.example.com", Organization: []string{"Example Corp"}}, tlsPairLeafSeed, func(c *x509.Certificate) {
		c.NotAfter = epoch.AddDate(hundredYears, 0, 0)
		c.DNSNames = []string{"pair.example.com", "*.pair.example.com"}
		c.KeyUsage = x509.KeyUsageDigitalSignature
		c.ExtKeyUsage = []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth, x509.ExtKeyUsageClientAuth}
	})
	return concat(pemText("CERTIFICATE", leafDER), pemText("CERTIFICATE", intermediateDER))
}

// TestMakeDeterministicFixtures keeps the fixtures that these tests make the same bytes as the committed ones: `go test ./pkg/certinfo -run TestMakeDeterministicFixtures -update` rewrites them.
func TestMakeDeterministicFixtures(t *testing.T) {
	made := makeTLSPairChain(t)
	path := filepath.Join("testdata", tlsPairFixture)
	if *update {
		require.NoError(t, os.WriteFile(path, made, 0o644))
	}
	assert.Equal(t, string(made), string(fixture(t, tlsPairFixture)), "the committed fixture is what the tests make; rewrite it with -update")
}

func TestTheTLSPairChainIsALeafAndItsIssuerWithTheKeyOfTheTestsSeed(t *testing.T) {
	bundle := parseFixture(t, tlsPairFixture)
	require.Len(t, bundle.Blocks, 2)
	assert.Equal(t, OrderLeafFirst, bundle.Chain.Order)
	leaf := certificateOf(t, bundle, 0)
	assert.Equal(t, spkiDigest(t, seededKey(tlsPairLeafSeed).Public()), leaf.PublicKey.SHA256, "the key of the seed is the leaf's key")
	assert.Equal(t, "Ed25519", leaf.PublicKey.Algorithm)
}
