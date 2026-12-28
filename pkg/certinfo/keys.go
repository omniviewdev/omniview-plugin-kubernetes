package certinfo

import (
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/binary"
	"math/big"
	"strings"
)

// maxKeyBytes cuts the key bytes of an algorithm this package does not know: a page has no use for the kilobytes of a post-quantum key, and the digest of the whole key is what ties it to anything.
const maxKeyBytes = 1024

var curveBits = map[string]int{
	"P-192":           192,
	"P-224":           224,
	"P-256":           256,
	"P-384":           384,
	"P-521":           521,
	"secp256k1":       256,
	"brainpoolP256r1": 256,
	"brainpoolP384r1": 384,
	"brainpoolP512r1": 512,
}

func digest(b []byte) string {
	sum := sha256.Sum256(b)
	return hexOf(sum[:])
}

// bitLength is the number of bits of an unsigned big-endian integer.
func bitLength(magnitude []byte) int {
	for len(magnitude) > 0 && magnitude[0] == 0 {
		magnitude = magnitude[1:]
	}
	if len(magnitude) == 0 {
		return 0
	}
	bits := (len(magnitude) - 1) * 8
	for top := magnitude[0]; top != 0; top >>= 1 {
		bits++
	}
	return bits
}

// publicKeyOf describes the key of a DER SubjectPublicKeyInfo.
func publicKeyOf(spki []byte) (PublicKey, bool) {
	top, rest, ok := readTLV(spki)
	if !ok || len(rest) != 0 {
		return PublicKey{}, false
	}
	parts, ok := sequence(top)
	if !ok || len(parts) != 2 || !parts[1].universal(tagBitString) {
		return PublicKey{}, false
	}
	algorithm, ok := sequence(parts[0])
	if !ok || len(algorithm) == 0 || !algorithm[0].universal(tagOID) {
		return PublicKey{}, false
	}
	oid, ok := oidOf(algorithm[0].body)
	if !ok {
		return PublicKey{}, false
	}
	key, _, ok := bitsOf(parts[1].body)
	if !ok {
		return PublicKey{}, false
	}
	described := PublicKey{Algorithm: oid, OID: oid, SHA256: digest(spki)}
	if name, known := publicKeyAlgorithms[oid]; known {
		described.Algorithm = name
	}
	switch oid {
	case oidRSAEncryption, oidRSAPSSKey:
		describeRSA(&described, key)
	case oidECPublicKey:
		describeEC(&described, algorithm[1:], key)
	case oidEd25519, oidX25519:
		described.Bits, described.Key = 256, hexOf(key)
	case oidEd448:
		described.Bits, described.Key = 456, hexOf(key)
	case oidX448:
		described.Bits, described.Key = 448, hexOf(key)
	case oidDSA:
		describeDSA(&described, algorithm[1:], key)
	default:
		described.Key = hexOf(key[:min(len(key), maxKeyBytes)])
	}
	return described, true
}

// describeRSA reads an RSAPublicKey (a SEQUENCE of the modulus and the exponent).
func describeRSA(described *PublicKey, key []byte) {
	top, _, ok := readTLV(key)
	if !ok {
		return
	}
	fields, ok := sequence(top)
	if !ok || len(fields) != 2 || !fields[0].universal(tagInteger) || !fields[1].universal(tagInteger) {
		return
	}
	modulus := fields[0].body
	for len(modulus) > 1 && modulus[0] == 0 {
		modulus = modulus[1:]
	}
	described.Bits = bitLength(modulus)
	described.Modulus = hexOf(modulus)
	if exponent, ok := intOf(fields[1].body); ok {
		described.Exponent = exponent
	}
}

// describeEC reads the curve an elliptic key names, and keeps the point.
func describeEC(described *PublicKey, params []tlv, key []byte) {
	described.Key = hexOf(key)
	if len(params) == 0 || !params[0].universal(tagOID) {
		described.Curve = "explicit parameters"
		return
	}
	oid, ok := oidOf(params[0].body)
	if !ok {
		return
	}
	described.Curve = oid
	if name, known := curves[oid]; known {
		described.Curve = name
		described.Bits = curveBits[name]
	}
}

// describeDSA reads the size of a DSA key from its prime.
func describeDSA(described *PublicKey, params []tlv, key []byte) {
	described.Key = hexOf(key[:min(len(key), maxKeyBytes)])
	if len(params) == 0 {
		return
	}
	fields, ok := sequence(params[0])
	if !ok || len(fields) < 1 || !fields[0].universal(tagInteger) {
		return
	}
	described.Bits = bitLength(fields[0].body)
}

// publicKeyBlock describes a PUBLIC KEY (a DER SubjectPublicKeyInfo) or an RSA PUBLIC KEY (a PKCS#1 key, which is turned into the first to be described the same way).
func publicKeyBlock(label string, der []byte) (PublicKey, bool) {
	if label != "RSA PUBLIC KEY" {
		return publicKeyOf(der)
	}
	top, rest, ok := readTLV(der)
	if !ok || len(rest) != 0 {
		return PublicKey{}, false
	}
	fields, ok := sequence(top)
	if !ok || len(fields) != 2 || !fields[0].universal(tagInteger) || !fields[1].universal(tagInteger) {
		return PublicKey{}, false
	}
	exponent, ok := intOf(fields[1].body)
	if !ok || exponent < 3 {
		return PublicKey{}, false
	}
	spki, err := x509.MarshalPKIXPublicKey(&rsa.PublicKey{N: new(big.Int).SetBytes(fields[0].body), E: exponent})
	if err != nil {
		return PublicKey{}, false
	}
	return publicKeyOf(spki)
}

// What a private key's armour says, in the words a person sees. They are fixed: an error about a private key never carries what the parser said of it.
const (
	errPrivateKeyRead      = "The private key could not be read"
	errPrivateKeyAlgorithm = "The private key is of an algorithm that is not read here"
)

// privateKeyBlock identifies the private key of a block by its armour, its headers and what it parses as, and holds nothing of it: the parsed key is dropped when the function returns. An encrypted key is known by its armour alone.
func privateKeyBlock(label string, headers map[string]string, der []byte) (*PrivateKey, string) {
	encryptedHeader := strings.Contains(headers["Proc-Type"], "ENCRYPTED") || headers["DEK-Info"] != ""
	switch label {
	case "RSA PRIVATE KEY":
		key := &PrivateKey{Format: FormatPKCS1, Encrypted: encryptedHeader, Algorithm: "RSA"}
		if encryptedHeader {
			return key, ""
		}
		parsed, err := x509.ParsePKCS1PrivateKey(der)
		if err != nil {
			return key, errPrivateKeyRead
		}
		return withPublic(key, parsed.Public())
	case "EC PRIVATE KEY":
		key := &PrivateKey{Format: FormatSEC1, Encrypted: encryptedHeader, Algorithm: "ECDSA"}
		if encryptedHeader {
			return key, ""
		}
		parsed, err := x509.ParseECPrivateKey(der)
		if err != nil {
			return key, errPrivateKeyRead
		}
		return withPublic(key, parsed.Public())
	case "PRIVATE KEY":
		key := &PrivateKey{Format: FormatPKCS8}
		parsed, err := x509.ParsePKCS8PrivateKey(der)
		if err != nil {
			return key, errPrivateKeyAlgorithm
		}
		switch typed := parsed.(type) {
		case *rsa.PrivateKey:
			return withPublic(key, typed.Public())
		case *ecdsa.PrivateKey:
			return withPublic(key, typed.Public())
		case ed25519.PrivateKey:
			return withPublic(key, typed.Public())
		case *ecdh.PrivateKey:
			return withPublic(key, typed.Public())
		}
		return key, errPrivateKeyAlgorithm
	case "ENCRYPTED PRIVATE KEY":
		return &PrivateKey{Format: FormatPKCS8, Encrypted: true}, ""
	case "DSA PRIVATE KEY":
		return &PrivateKey{Format: FormatLegacy, Encrypted: encryptedHeader, Algorithm: "DSA"}, ""
	case "OPENSSH PRIVATE KEY":
		return openSSHKey(der)
	}
	return &PrivateKey{Format: FormatUnknown, Encrypted: encryptedHeader}, ""
}

// withPublic gives a private key what its public half says: algorithm, size, curve and the digest that ties it to a certificate.
func withPublic(key *PrivateKey, public any) (*PrivateKey, string) {
	spki, err := x509.MarshalPKIXPublicKey(public)
	if err != nil {
		return key, errPrivateKeyAlgorithm
	}
	described, ok := publicKeyOf(spki)
	if !ok {
		return key, errPrivateKeyAlgorithm
	}
	key.Algorithm, key.Bits, key.Curve, key.SHA256 = described.Algorithm, described.Bits, described.Curve, described.SHA256
	return key, ""
}

const openSSHMagic = "openssh-key-v1\x00"

// sshReader reads the length-prefixed strings of the SSH wire format.
type sshReader struct{ b []byte }

func (r *sshReader) bytes() ([]byte, bool) {
	if len(r.b) < 4 {
		return nil, false
	}
	n := int(binary.BigEndian.Uint32(r.b))
	if n < 0 || len(r.b)-4 < n {
		return nil, false
	}
	out := r.b[4 : 4+n]
	r.b = r.b[4+n:]
	return out, true
}

// openSSHKey identifies the key of an OpenSSH private key file. The public half stands in the clear in the file even when the private half is encrypted, so the key's type is known either way, and only the public half is read: the private
// section is never opened.
func openSSHKey(der []byte) (*PrivateKey, string) {
	key := &PrivateKey{Format: FormatOpenSSH}
	if !strings.HasPrefix(string(der), openSSHMagic) {
		return key, errPrivateKeyRead
	}
	reader := &sshReader{b: der[len(openSSHMagic):]}
	cipher, ok := reader.bytes()
	if !ok {
		return key, errPrivateKeyRead
	}
	key.Encrypted = string(cipher) != "none"
	if _, ok = reader.bytes(); !ok { // the key derivation function
		return key, errPrivateKeyRead
	}
	if _, ok = reader.bytes(); !ok { // its options
		return key, errPrivateKeyRead
	}
	if len(reader.b) < 4 || binary.BigEndian.Uint32(reader.b) != 1 {
		return key, errPrivateKeyRead
	}
	reader.b = reader.b[4:]
	blob, ok := reader.bytes()
	if !ok {
		return key, errPrivateKeyRead
	}
	public := &sshReader{b: blob}
	kind, ok := public.bytes()
	if !ok {
		return key, errPrivateKeyRead
	}
	switch name := string(kind); {
	case name == "ssh-ed25519":
		point, ok := public.bytes()
		if !ok || len(point) != ed25519.PublicKeySize {
			return key, errPrivateKeyRead
		}
		return withPublic(key, ed25519.PublicKey(point))
	case name == "ssh-rsa":
		exponent, ok1 := public.bytes()
		modulus, ok2 := public.bytes()
		e := new(big.Int).SetBytes(exponent)
		if !ok1 || !ok2 || !e.IsInt64() || e.Int64() < 3 || e.Int64() > 1<<31-1 {
			return key, errPrivateKeyRead
		}
		return withPublic(key, &rsa.PublicKey{N: new(big.Int).SetBytes(modulus), E: int(e.Int64())})
	case strings.HasPrefix(name, "ecdsa-sha2-"):
		key.Algorithm = "ECDSA"
		curve, ok := public.bytes()
		if ok {
			key.Curve = map[string]string{"nistp256": "P-256", "nistp384": "P-384", "nistp521": "P-521"}[string(curve)]
			key.Bits = curveBits[key.Curve]
		}
		return key, ""
	case strings.HasPrefix(name, "sk-"):
		key.Algorithm = "FIDO security key"
		return key, ""
	}
	return key, errPrivateKeyAlgorithm
}
