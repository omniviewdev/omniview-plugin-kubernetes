package certinfo

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"math/big"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// What a bundle says of how its certificates fit together is said of the bundle alone: the same bytes say the same, and no clock, trust store or network is asked.
func TestHowTheCertificatesOfABundleFitTogether(t *testing.T) {
	for _, tc := range []struct {
		fixture  string
		order    string
		leaves   []int
		path     []int
		links    []Link
		problems []Problem
	}{
		{
			fixture: "self-signed-rsa.pem", order: OrderSingle, leaves: []int{0}, path: []int{0},
			links: []Link{{Block: 0, Status: LinkSelfSigned}},
		},
		{
			// What a TLS server sends: the leaf and its issuer, the root left out.
			fixture: "chain-leaf-first.pem", order: OrderLeafFirst, leaves: []int{0}, path: []int{0, 1},
			links: []Link{{Block: 0, Status: LinkSigned, Issuer: new(1)}, {Block: 1, Status: LinkIssuerAbsent}},
		},
		{
			fixture: "chain-with-root.pem", order: OrderLeafFirst, leaves: []int{0}, path: []int{0, 1, 2},
			links: []Link{{Block: 0, Status: LinkSigned, Issuer: new(1)}, {Block: 1, Status: LinkSigned, Issuer: new(2)}, {Block: 2, Status: LinkSelfSigned}},
		},
		{
			fixture: "chain-root-first.pem", order: OrderRootFirst, leaves: []int{2}, path: []int{2, 1, 0},
			links:    []Link{{Block: 0, Status: LinkSelfSigned}, {Block: 1, Status: LinkSigned, Issuer: new(0)}, {Block: 2, Status: LinkSigned, Issuer: new(1)}},
			problems: []Problem{{Code: ProblemOutOfOrder, Blocks: []int{2, 1, 0}}},
		},
		{
			fixture: "chain-scrambled.pem", order: OrderScrambled, leaves: []int{1}, path: []int{1, 0, 2},
			links:    []Link{{Block: 0, Status: LinkSigned, Issuer: new(2)}, {Block: 1, Status: LinkSigned, Issuer: new(0)}, {Block: 2, Status: LinkSelfSigned}},
			problems: []Problem{{Code: ProblemOutOfOrder, Blocks: []int{1, 0, 2}}},
		},
		{
			// A certificate with the issuer's name that its key did not sign.
			fixture: "chain-wrong-issuer.pem", order: OrderLeafFirst, leaves: []int{0, 1}, path: []int{0},
			links:    []Link{{Block: 0, Status: LinkBadSignature, Issuer: new(1)}, {Block: 1, Status: LinkIssuerAbsent}},
			problems: []Problem{{Code: ProblemBadSignature, Blocks: []int{0, 1}}, {Code: ProblemUnrelated, Blocks: []int{1}}},
		},
		{
			// Signed by a certificate whose basic constraints say it is no authority.
			fixture: "chain-issuer-not-ca.pem", order: OrderLeafFirst, leaves: []int{0}, path: []int{0, 1},
			links:    []Link{{Block: 0, Status: LinkIssuerNotCA, Issuer: new(1)}, {Block: 1, Status: LinkIssuerAbsent}},
			problems: []Problem{{Code: ProblemIssuerNotCA, Blocks: []int{0, 1}}},
		},
		{
			// An authority that has nothing to do with the leaf's chain is told, and does not stop the chain being read.
			fixture: "chain-unrelated.pem", order: OrderLeafFirst, leaves: []int{0, 2}, path: []int{0, 1},
			links:    []Link{{Block: 0, Status: LinkSigned, Issuer: new(1)}, {Block: 1, Status: LinkIssuerAbsent}, {Block: 2, Status: LinkSelfSigned}},
			problems: []Problem{{Code: ProblemUnrelated, Blocks: []int{2}}},
		},
		{
			fixture: "chain-duplicate.pem", order: OrderLeafFirst, leaves: []int{0}, path: []int{0, 1},
			links:    []Link{{Block: 0, Status: LinkSigned, Issuer: new(1)}, {Block: 1, Status: LinkIssuerAbsent}, {Block: 2, Status: LinkIssuerAbsent}},
			problems: []Problem{{Code: ProblemDuplicate, Blocks: []int{2}}},
		},
		{
			// Several authorities and no leaf: there is no one chain.
			fixture: "trust-bundle.pem", order: OrderSet, leaves: []int{0, 1},
			links: []Link{{Block: 0, Status: LinkSelfSigned}, {Block: 1, Status: LinkSelfSigned}},
		},
	} {
		t.Run(tc.fixture, func(t *testing.T) {
			chain := parseFixture(t, tc.fixture).Chain
			require.NotNil(t, chain)
			assert.Equal(t, tc.order, chain.Order)
			assert.Equal(t, tc.leaves, chain.Leaves)
			assert.Equal(t, tc.path, chain.Path)
			assert.Equal(t, tc.links, chain.Links)
			assert.Equal(t, tc.problems, chain.Problems)
		})
	}
}

func TestAChainIsNeverCalledTrustedOrValid(t *testing.T) {
	// The model has no word for it: nothing in it can be read as a claim of trust.
	out := jsonOf(t, parseFixture(t, "chain-with-root.pem"))
	for _, word := range []string{"trusted", "untrusted", "valid", "verified", "revoked", "expired"} {
		assert.NotContains(t, out, `"`+word+`"`, word)
		assert.NotContains(t, out, `":"`+word+`"`, word)
	}
}

func TestTwoCertificatesWithOneNameAndOneKeyAreTheSameAuthority(t *testing.T) {
	// A cross-signed authority: the same subject and key signed by two others. A certificate it issued is linked to the first one in the bundle that verifies.
	rootA := newAuthority(t, "Cross Root A", nil)
	rootB := newAuthority(t, "Cross Root B", nil)
	subject := pkix.Name{CommonName: "Cross Intermediate"}
	_, byA := rootA.issue(t, subject, "cross intermediate", caTemplate)
	_, byB := rootB.issue(t, subject, "cross intermediate", caTemplate)
	_, leaf := authorityOf(t, byA, "cross intermediate").issue(t, pkix.Name{CommonName: "leaf.example.com"}, "cross leaf", nil)

	bundle := Parse(concat(pemText("CERTIFICATE", leaf), pemText("CERTIFICATE", byA), pemText("CERTIFICATE", byB), pemText("CERTIFICATE", rootA.der)))
	chain := bundle.Chain
	require.NotNil(t, chain)
	assert.Equal(t, []int{0, 1, 3}, chain.Path, "the leaf, the first certificate that verifies it, the root above that")
	assert.Equal(t, OrderLeafFirst, chain.Order)
	assert.Equal(t, LinkSigned, chain.Links[0].Status)
	assert.Equal(t, 1, *chain.Links[0].Issuer)
	assert.Equal(t, LinkSigned, chain.Links[1].Status)
	assert.Equal(t, LinkIssuerAbsent, chain.Links[2].Status, "its issuer, B's root, is not in the bundle")
	assert.Equal(t, []Problem{{Code: ProblemUnrelated, Blocks: []int{2}}}, chain.Problems, "the other form of the authority is not on the leaf's path")
}

func caTemplate(c *x509.Certificate) {
	c.IsCA = true
	c.KeyUsage = x509.KeyUsageCertSign
	c.MaxPathLen = -1
}

func TestASelfSignedRootThatSomethingElseAlsoSignedIsStillSelfSigned(t *testing.T) {
	// The cross-signed form of a root has the root's subject and key and another issuer; the root itself is self-signed, and is told so whichever comes first.
	root := newAuthority(t, "Re-signed Root", nil)
	other := newAuthority(t, "Other Signer", nil)
	_, crossSigned := other.issue(t, pkix.Name{CommonName: "Re-signed Root"}, "authority Re-signed Root", caTemplate)

	for _, order := range [][][]byte{{crossSigned, root.der}, {root.der, crossSigned}} {
		bundle := Parse(concat(pemText("CERTIFICATE", order[0]), pemText("CERTIFICATE", order[1])))
		statuses := map[string]string{}
		for i, link := range bundle.Chain.Links {
			statuses[certificateOf(t, bundle, i).Issuer.Text] = link.Status
		}
		assert.Equal(t, LinkSelfSigned, statuses["CN=Re-signed Root"])
	}
}

func TestACycleOfIssuersHasNoLeafAndDoesNotLoop(t *testing.T) {
	// X is signed by Y's key and Y by X's: each verifies against the other, so each issues one and there is no leaf.
	keyX, keyY := seededKey("cycle x"), seededKey("cycle y")
	nameX, nameY := pkix.Name{CommonName: "Cycle X"}, pkix.Name{CommonName: "Cycle Y"}
	issued := func(subject, issuer pkix.Name, public ed25519.PublicKey, signer ed25519.PrivateKey) []byte {
		template := &x509.Certificate{SerialNumber: big.NewInt(7), Subject: subject, NotBefore: epoch, NotAfter: epoch.AddDate(1, 0, 0), IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign}
		parent := &x509.Certificate{Subject: issuer}
		der, err := x509.CreateCertificate(rand.Reader, template, parent, public, signer)
		require.NoError(t, err)
		return der
	}
	x := issued(nameX, nameY, keyX.Public().(ed25519.PublicKey), keyY)
	y := issued(nameY, nameX, keyY.Public().(ed25519.PublicKey), keyX)

	bundle := Parse(concat(pemText("CERTIFICATE", x), pemText("CERTIFICATE", y)))
	require.NotNil(t, bundle.Chain)
	assert.Equal(t, OrderSet, bundle.Chain.Order)
	assert.Empty(t, bundle.Chain.Leaves)
	assert.Empty(t, bundle.Chain.Path)
	assert.Equal(t, LinkSigned, bundle.Chain.Links[0].Status)
	assert.Equal(t, LinkSigned, bundle.Chain.Links[1].Status)
}

func TestACertificateIsLinkedWhenItsKeyIdentifiersAreAbsent(t *testing.T) {
	// The link is the name and the signature: a certificate with no key identifiers at all is linked the same.
	root := newAuthority(t, "No Identifiers Root", func(c *x509.Certificate) { c.SubjectKeyId = nil })
	_, leaf := root.issue(t, pkix.Name{CommonName: "plain.example.com"}, "plain", nil)
	bundle := Parse(concat(pemText("CERTIFICATE", leaf), pemText("CERTIFICATE", root.der)))
	assert.Equal(t, []int{0, 1}, bundle.Chain.Path)
	assert.Equal(t, LinkSigned, bundle.Chain.Links[0].Status)
}

func TestARootOfVersionOneMaySign(t *testing.T) {
	// A version 1 certificate says nothing of basic constraints or key usage, and old roots are that: it is not told off for signing.
	assert.True(t, canSign(&x509.Certificate{Version: 1}))
	assert.False(t, canSign(&x509.Certificate{Version: 3}), "a version 3 certificate must say it is an authority")
	assert.True(t, canSign(&x509.Certificate{Version: 3, BasicConstraintsValid: true, IsCA: true}))
	assert.False(t, canSign(&x509.Certificate{Version: 3, BasicConstraintsValid: true, IsCA: true, KeyUsage: x509.KeyUsageDigitalSignature}), "key usage that leaves out signing certificates")
	assert.True(t, canSign(&x509.Certificate{Version: 3, BasicConstraintsValid: true, IsCA: true, KeyUsage: x509.KeyUsageCertSign}))
}

func TestACertificateRequestHasNoChain(t *testing.T) {
	assert.Nil(t, parseFixture(t, "request-rsa.pem").Chain)
	assert.Nil(t, parseFixture(t, "public-key-ec.pem").Chain)
}
