package certinfo

import (
	"crypto/x509"
	"crypto/x509/pkix"
	"math/big"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func spkiOf(algorithm []byte, params []byte, key []byte) []byte {
	identifier := derSequence(derOID(algorithm2oid(algorithm)))
	if params != nil {
		identifier = derSequence(derOID(algorithm2oid(algorithm)), params)
	}
	return derSequence(identifier, derBits(0, key))
}

// algorithm2oid keeps the table of algorithms the tests build keys of readable: the argument is the dotted OID as bytes.
func algorithm2oid(algorithm []byte) string { return string(algorithm) }

func TestKeysOfAlgorithmsThatAreNotInTheStandardLibraryAreDescribedFromTheirStructure(t *testing.T) {
	big512 := make([]byte, 64)
	big512[0] = 0x80
	for name, tc := range map[string]struct {
		spki []byte
		want PublicKey
	}{
		"Ed448":  {spkiOf([]byte("1.3.101.113"), nil, make([]byte, 57)), PublicKey{Algorithm: "Ed448", OID: "1.3.101.113", Bits: 456}},
		"X448":   {spkiOf([]byte("1.3.101.111"), nil, make([]byte, 56)), PublicKey{Algorithm: "X448", OID: "1.3.101.111", Bits: 448}},
		"X25519": {spkiOf([]byte("1.3.101.110"), nil, make([]byte, 32)), PublicKey{Algorithm: "X25519", OID: "1.3.101.110", Bits: 256}},
		"DSA with a 512 bit prime": {
			spkiOf([]byte("1.2.840.10040.4.1"), derSequence(der(0x02, big512), derInt(5), derInt(7)), derInt(3)),
			PublicKey{Algorithm: "DSA", OID: "1.2.840.10040.4.1", Bits: 512},
		},
		"an algorithm nobody named": {
			spkiOf([]byte("1.2.3.4.5"), nil, []byte{1, 2, 3}),
			PublicKey{Algorithm: "1.2.3.4.5", OID: "1.2.3.4.5"},
		},
		"EC on a curve with no name here": {
			spkiOf([]byte("1.2.840.10045.2.1"), derOID("1.2.3.4"), []byte{4, 1, 2}),
			PublicKey{Algorithm: "ECDSA", OID: "1.2.840.10045.2.1", Curve: "1.2.3.4"},
		},
		"EC with parameters that are not a curve's name": {
			spkiOf([]byte("1.2.840.10045.2.1"), derSequence(derInt(1)), []byte{4, 1, 2}),
			PublicKey{Algorithm: "ECDSA", OID: "1.2.840.10045.2.1", Curve: "explicit parameters"},
		},
		"EC on secp256k1": {
			spkiOf([]byte("1.2.840.10045.2.1"), derOID("1.3.132.0.10"), []byte{4, 1, 2}),
			PublicKey{Algorithm: "ECDSA", OID: "1.2.840.10045.2.1", Curve: "secp256k1", Bits: 256},
		},
	} {
		got, ok := publicKeyOf(tc.spki)
		require.True(t, ok, name)
		assert.Equal(t, tc.want.Algorithm, got.Algorithm, name)
		assert.Equal(t, tc.want.OID, got.OID, name)
		assert.Equal(t, tc.want.Bits, got.Bits, name)
		assert.Equal(t, tc.want.Curve, got.Curve, name)
		assert.Equal(t, digest(tc.spki), got.SHA256, name)
	}
}

func TestAKeyOfAnUnknownAlgorithmKeepsOnlyTheStartOfItsBytes(t *testing.T) {
	long := make([]byte, maxKeyBytes+100)
	got, ok := publicKeyOf(spkiOf([]byte("1.2.3.4.5"), nil, long))
	require.True(t, ok)
	assert.Len(t, got.Key, 2*maxKeyBytes)
	assert.Equal(t, digest(spkiOf([]byte("1.2.3.4.5"), nil, long)), got.SHA256, "the digest is of the whole key")
}

func TestPublicKeysThatAreNotStructuredAsOneAreNotRead(t *testing.T) {
	good := spkiOf([]byte("1.3.101.112"), nil, make([]byte, 32))
	for name, input := range map[string][]byte{
		"empty":                     {},
		"not a sequence":            derSet(),
		"a sequence of one":         derSequence(derInt(1)),
		"an algorithm that is none": derSequence(derUTF8("x"), derBits(0, []byte{1})),
		"an algorithm of no OID":    derSequence(derSequence(derInt(1)), derBits(0, []byte{1})),
		"a key that is no bits":     derSequence(derSequence(derOID("1.3.101.112")), derInt(1)),
		"bits with too many unused": derSequence(derSequence(derOID("1.3.101.112")), der(0x03, []byte{9, 1})),
		"bytes after it":            append(append([]byte{}, good...), 0),
	} {
		_, ok := publicKeyOf(input)
		assert.False(t, ok, name)
	}
}

func TestAnRSAKeyWithoutAUsableStructureStillHasItsAlgorithm(t *testing.T) {
	// The key's bytes are not an RSAPublicKey: the algorithm is still said, with no size.
	got, ok := publicKeyOf(spkiOf([]byte("1.2.840.113549.1.1.1"), derNull(), []byte{1, 2, 3}))
	require.True(t, ok)
	assert.Equal(t, "RSA", got.Algorithm)
	assert.Zero(t, got.Bits)
	assert.Empty(t, got.Modulus)

	// A modulus with a leading zero octet (as DER writes one whose first bit is set) is measured without it.
	modulus := append([]byte{0x00, 0x80}, make([]byte, 255)...)
	rsaKey := derSequence(der(0x02, modulus), derInt(65537))
	got, ok = publicKeyOf(spkiOf([]byte("1.2.840.113549.1.1.1"), derNull(), rsaKey))
	require.True(t, ok)
	assert.Equal(t, 2048, got.Bits)
	assert.Len(t, got.Modulus, 512)
	assert.Equal(t, 65537, got.Exponent)
}

func TestARSAPublicKeyBlockMustBeAnRSAKey(t *testing.T) {
	for name, der := range map[string][]byte{
		"not a sequence":      derSet(),
		"one integer":         derSequence(derInt(5)),
		"an exponent of two":  derSequence(derInt(5), derInt(2)),
		"an exponent too big": derSequence(derInt(5), der(0x02, []byte{1, 0, 0, 0, 0})),
		"bytes after it":      append(derSequence(derInt(5), derInt(3)), 0),
	} {
		_, ok := publicKeyBlock("RSA PUBLIC KEY", der)
		assert.False(t, ok, name)
	}
}

func TestBitLength(t *testing.T) {
	assert.Equal(t, 0, bitLength(nil))
	assert.Equal(t, 0, bitLength([]byte{0, 0}))
	assert.Equal(t, 1, bitLength([]byte{0, 1}))
	assert.Equal(t, 8, bitLength([]byte{0xff}))
	assert.Equal(t, 9, bitLength([]byte{0x01, 0x00}))
	assert.Equal(t, 2048, bitLength(append([]byte{0x80}, make([]byte, 255)...)))
}

func TestOpenSSHKeysThatAreCutOrOfAnotherKindAreNotMistaken(t *testing.T) {
	good := openSSHFile("none", "none", "", "ssh-ed25519", sshString(make([]byte, 32)))
	for cut := range good {
		block, problem := openSSHKey(good[:cut])
		assert.NotNil(t, block, cut)
		if cut < len(good)-96-4 {
			assert.NotEmpty(t, problem, "cut at %d", cut)
		}
	}
	for name, tc := range map[string]struct {
		keyType string
		fields  []byte
		want    string
		problem string
	}{
		"a DSA key":                    {"ssh-dss", sshMPInt(big.NewInt(5)), "", errPrivateKeyAlgorithm},
		"a security key":               {"sk-ssh-ed25519@openssh.com", sshString(make([]byte, 32)), "FIDO security key", ""},
		"an Ed25519 key of 5 bytes":    {"ssh-ed25519", sshString(make([]byte, 5)), "", errPrivateKeyRead},
		"an RSA key with exponent 1":   {"ssh-rsa", concat(sshMPInt(big.NewInt(1)), sshMPInt(big.NewInt(77))), "", errPrivateKeyRead},
		"an ECDSA key on an odd curve": {"ecdsa-sha2-nistp999", concat(sshString([]byte("nistp999")), sshString([]byte{4})), "ECDSA", ""},
	} {
		block, problem := openSSHKey(openSSHFile("none", "none", "", tc.keyType, tc.fields))
		assert.Equal(t, tc.problem, problem, name)
		assert.Equal(t, tc.want, block.Algorithm, name)
	}
}

func TestACertificateWithASerialOfZeroHasOneOctet(t *testing.T) {
	root := newAuthority(t, "Zero Serial", func(c *x509.Certificate) { c.SerialNumber = big.NewInt(0) })
	cert := certificateOf(t, Parse(root.certPEM()), 0)
	assert.Equal(t, "00", cert.Serial)

	_, long := root.issue(t, pkix.Name{CommonName: "long serial"}, "long serial", func(c *x509.Certificate) {
		c.SerialNumber = new(big.Int).SetBytes([]byte{0x80, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19})
	})
	assert.Equal(t, "800102030405060708090A0B0C0D0E0F10111213", certificateOf(t, Parse(pemText("CERTIFICATE", long)), 0).Serial)
}

func TestASignatureAlgorithmNobodyNamedIsItsOID(t *testing.T) {
	signed := func(algorithm []byte) []byte {
		return derSequence(derSequence(derInt(1)), derSequence(algorithm), derBits(0, []byte{1}))
	}
	assert.Equal(t, Algorithm{Name: "1.2.3.4", OID: "1.2.3.4"}, signatureAlgorithmOf(signed(derOID("1.2.3.4")), x509.UnknownSignatureAlgorithm))
	assert.Equal(t, Algorithm{Name: "ECDSA with SHA-256", OID: "1.2.840.10045.4.3.2"}, signatureAlgorithmOf(signed(derOID("1.2.840.10045.4.3.2")), x509.ECDSAWithSHA256))
	assert.Equal(t, Algorithm{Name: "unknown"}, signatureAlgorithmOf([]byte{1, 2, 3}, x509.UnknownSignatureAlgorithm), "a structure that is not one says nothing it does not know")
	assert.Equal(t, Algorithm{Name: "RSASSA-PSS with SHA-384", OID: "1.2.840.113549.1.1.10"}, signatureAlgorithmOf(signed(derOID("1.2.840.113549.1.1.10")), x509.SHA384WithRSAPSS))
}

func TestANameThatTheStandardLibraryAcceptedAndThisPackageCannotReadFallsBackToTheLibrarysText(t *testing.T) {
	got := nameOfRaw([]byte{1, 2, 3}, "CN=from the library\x00")
	assert.Equal(t, `CN=from the library\x00`, got.Text, "and it is drawable text")
	assert.Equal(t, []Attribute{}, got.Attributes)
}
