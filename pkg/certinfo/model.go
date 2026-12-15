package certinfo

// The model is plain data and its JSON is the contract with the page (`ui/src/certs/model.ts` reads it, and `testdata/golden` holds what it looks like for the fixtures, which both sides' tests read). A byte string is upper case hex with no
// separators; an instant is milliseconds since the epoch; a name that a page may draw has been through `printable`. A member that is absent says nothing: it was not in the block, or does not apply to it.

// The kinds of a block.
const (
	// KindCertificate is an X.509 certificate.
	KindCertificate = "certificate"
	// KindRequest is a PKCS#10 certificate request.
	KindRequest = "request"
	// KindPublicKey is a public key (PKIX or PKCS#1).
	KindPublicKey = "publicKey"
	// KindPrivateKey is a private key of any format. It carries what identifies the key and never the key.
	KindPrivateKey = "privateKey"
	// KindOther is a PEM block that is none of these (a CRL, a PKCS#7 bundle, DH parameters) or a DER value that none of them reads.
	KindOther = "other"
	// KindInvalid is a block of a kind this package reads whose body does not parse.
	KindInvalid = "invalid"
)

// The encodings a block can be found in.
const (
	EncodingPEM = "pem"
	EncodingDER = "der"
)

// The notes a value can carry as a whole.
const (
	// NoteBase64PEM: the value is the base64 text of PEM, which was encoded twice. What it holds was read through the outer layer.
	NoteBase64PEM = "base64-pem"
	// NoteBase64DER: the value is the base64 text of DER with no PEM armour. What it holds was read through the outer layer.
	NoteBase64DER = "base64-der"
)

// Bundle is what one value holds: its blocks in the order they appear, and how the certificates among them relate.
type Bundle struct {
	Blocks []Block `json:"blocks"`
	// Chain is present when the bundle holds at least one certificate.
	Chain *Chain `json:"chain,omitempty"`
	// Skipped is how many PEM armour lines opened a block that could not be read (a truncated or damaged block): a block that is lost is told, and never dropped silently.
	Skipped int `json:"skipped,omitempty"`
	// Truncated is how many blocks after the limit were counted and not described.
	Truncated int      `json:"truncated,omitempty"`
	Notes     []string `json:"notes,omitempty"`
}

// Block is one PEM block, or the one DER value a value is.
type Block struct {
	// Index is the block's place in the bundle (from 0): the chain and the key matches refer to blocks by it.
	Index int    `json:"index"`
	Kind  string `json:"kind"`
	// Label is what the PEM armour calls the block ("CERTIFICATE"); empty for DER.
	Label    string `json:"label,omitempty"`
	Encoding string `json:"encoding"`
	// Size is the length of the block's body in bytes, decoded.
	Size int `json:"size"`
	// Error says in fixed words why a block of a kind this package reads does not parse. It never holds a byte of the input.
	Error       string       `json:"error,omitempty"`
	Certificate *Certificate `json:"certificate,omitempty"`
	Request     *Request     `json:"request,omitempty"`
	PublicKey   *PublicKey   `json:"publicKey,omitempty"`
	PrivateKey  *PrivateKey  `json:"privateKey,omitempty"`
	// PEM is the block as PEM, for a certificate, a request and a public key: public material, which a person may copy and save. It is never set for a private key.
	PEM string `json:"pem,omitempty"`
}

// Algorithm is an algorithm as its OID and the name a person knows it by.
type Algorithm struct {
	Name string `json:"name"`
	OID  string `json:"oid"`
}

// Fingerprints are the digests of the certificate's DER, as the tools print them.
type Fingerprints struct {
	SHA1   string `json:"sha1"`
	SHA256 string `json:"sha256"`
}

// Certificate is what a certificate says of itself.
type Certificate struct {
	Version            int       `json:"version"`
	Serial             string    `json:"serial"`
	SignatureAlgorithm Algorithm `json:"signatureAlgorithm"`
	Issuer             Name      `json:"issuer"`
	Subject            Name      `json:"subject"`
	// NotBefore and NotAfter are the validity as instants: what they mean now is for the caller's clock.
	NotBefore  int64       `json:"notBefore"`
	NotAfter   int64       `json:"notAfter"`
	PublicKey  PublicKey   `json:"publicKey"`
	Extensions []Extension `json:"extensions,omitempty"`
	// Signature is the signature value of the certificate.
	Signature    string       `json:"signature"`
	Fingerprints Fingerprints `json:"fingerprints"`
	// SelfSigned: the issuer is the subject and the certificate's signature verifies with its own key.
	SelfSigned bool `json:"selfSigned"`
	// CA: its basic constraints say it is a certificate authority.
	CA bool `json:"ca"`
}

// Request is a PKCS#10 certificate request: what it asks to be certified, and no more. The attributes of a request that can hold a secret (the challenge password) are never read.
type Request struct {
	Version            int       `json:"version"`
	Subject            Name      `json:"subject"`
	SignatureAlgorithm Algorithm `json:"signatureAlgorithm"`
	PublicKey          PublicKey `json:"publicKey"`
	// Extensions are the extensions the request asks for.
	Extensions []Extension `json:"extensions,omitempty"`
	Signature  string      `json:"signature"`
	// SignatureValid: the request's signature verifies with the public key it carries.
	SignatureValid bool   `json:"signatureValid"`
	SHA256         string `json:"sha256"`
}

// Name is a distinguished name.
type Name struct {
	// Text is the name as RFC 4514 writes it: the most specific attribute first.
	Text string `json:"text"`
	// Attributes are in the order the certificate has them (the least specific first).
	Attributes []Attribute `json:"attributes"`
}

// Attribute is one attribute of a name.
type Attribute struct {
	// Type is the short name (`CN`), or the OID for an attribute with none.
	Type  string `json:"type"`
	OID   string `json:"oid"`
	Label string `json:"label"`
	Value string `json:"value"`
}

// PublicKey is a public key and what it is: its algorithm, its size and, for an elliptic one, its curve.
type PublicKey struct {
	// Algorithm is RSA, ECDSA, Ed25519, Ed448, X25519, X448, DSA, or the OID of one this package does not name.
	Algorithm string `json:"algorithm"`
	OID       string `json:"oid"`
	Bits      int    `json:"bits,omitempty"`
	Curve     string `json:"curve,omitempty"`
	// Exponent and Modulus are an RSA key's.
	Exponent int    `json:"exponent,omitempty"`
	Modulus  string `json:"modulus,omitempty"`
	// Key is the key's bytes for any other algorithm: the point of an elliptic key, the 32 bytes of an Ed25519 key.
	Key string `json:"key,omitempty"`
	// SHA256 is the digest of the key's DER SubjectPublicKeyInfo: what ties a private key to a certificate.
	SHA256 string `json:"sha256"`
}

// Private key formats, by the armour or the structure that says them.
const (
	FormatPKCS1   = "PKCS#1"
	FormatSEC1    = "SEC1"
	FormatPKCS8   = "PKCS#8"
	FormatOpenSSH = "OpenSSH"
	FormatLegacy  = "legacy"
	FormatUnknown = "unknown"
)

// PrivateKey is what identifies a private key. Nothing of the key itself is held: not its bytes in any encoding, not a part of it.
type PrivateKey struct {
	Format string `json:"format"`
	// Encrypted: the key is protected by a passphrase, so only what its armour says of it is known.
	Encrypted bool `json:"encrypted"`
	// Algorithm, Bits and Curve are absent for a key that is encrypted and whose format does not say them.
	Algorithm string `json:"algorithm,omitempty"`
	Bits      int    `json:"bits,omitempty"`
	Curve     string `json:"curve,omitempty"`
	// SHA256 is the digest of the DER SubjectPublicKeyInfo of the public key this is the private half of.
	SHA256 string `json:"sha256,omitempty"`
	// Matches are the certificates (and requests and public keys) whose public key this key belongs to, in the values that were read together.
	Matches []Ref `json:"matches,omitempty"`
}

// Ref names a block: of the value it is read in (Key, when a set of values was read together) and its index there.
type Ref struct {
	Key   string `json:"key,omitempty"`
	Block int    `json:"block"`
}

// The kinds of extension this package reads. An extension of another kind is `unknown`, with its value as hex.
const (
	ExtSubjectAltName        = "subjectAltName"
	ExtIssuerAltName         = "issuerAltName"
	ExtKeyUsage              = "keyUsage"
	ExtExtendedKeyUsage      = "extendedKeyUsage"
	ExtBasicConstraints      = "basicConstraints"
	ExtSubjectKeyID          = "subjectKeyId"
	ExtAuthorityKeyID        = "authorityKeyId"
	ExtCRLDistributionPoints = "crlDistributionPoints"
	ExtAuthorityInfoAccess   = "authorityInfoAccess"
	ExtSubjectInfoAccess     = "subjectInfoAccess"
	ExtCertificatePolicies   = "certificatePolicies"
	ExtSCTs                  = "signedCertificateTimestamps"
	ExtNameConstraints       = "nameConstraints"
	ExtPolicyConstraints     = "policyConstraints"
	ExtInhibitAnyPolicy      = "inhibitAnyPolicy"
	ExtPolicyMappings        = "policyMappings"
	ExtTLSFeature            = "tlsFeature"
	ExtPrecertificatePoison  = "precertificatePoison"
	ExtNetscapeCertType      = "netscapeCertType"
	ExtNetscapeComment       = "netscapeComment"
	ExtOCSPNoCheck           = "ocspNoCheck"
	ExtUnknown               = "unknown"
)

// Extension is one extension of a certificate or of a request, in the order it is in. Which members it has follows from its Kind.
type Extension struct {
	OID      string `json:"oid"`
	Name     string `json:"name,omitempty"`
	Critical bool   `json:"critical"`
	Kind     string `json:"kind"`
	// Error: the value does not parse as its OID says. Raw then holds it.
	Error string `json:"error,omitempty"`
	// Raw is the DER value as hex, for an extension this package does not read (cut at 1,024 bytes, with RawSize the whole length) and for one that does not parse.
	Raw     string `json:"raw,omitempty"`
	RawSize int    `json:"rawSize,omitempty"`

	// Names: subjectAltName and issuerAltName. Omitted is how many were left out beyond the limit.
	Names   []GeneralName `json:"names,omitempty"`
	Omitted int           `json:"omitted,omitempty"`
	// Usages: keyUsage and netscapeCertType, by name.
	Usages []string `json:"usages,omitempty"`
	// Purposes: extendedKeyUsage.
	Purposes []NamedOID `json:"purposes,omitempty"`
	// CA and PathLen: basicConstraints. PathLen is absent when the constraint is.
	CA      *bool `json:"ca,omitempty"`
	PathLen *int  `json:"pathLen,omitempty"`
	// KeyID: subjectKeyId, and the key identifier of authorityKeyId.
	KeyID string `json:"keyId,omitempty"`
	// AuthorityIssuer and AuthoritySerial: the rest of authorityKeyId.
	AuthorityIssuer []GeneralName `json:"authorityIssuer,omitempty"`
	AuthoritySerial string        `json:"authoritySerial,omitempty"`
	// Points: crlDistributionPoints.
	Points []DistributionPoint `json:"points,omitempty"`
	// Access: authorityInfoAccess and subjectInfoAccess.
	Access []AccessDescription `json:"access,omitempty"`
	// Policies: certificatePolicies.
	Policies []Policy `json:"policies,omitempty"`
	// SCTs: signedCertificateTimestamps.
	SCTs []SCT `json:"scts,omitempty"`
	// Permitted and Excluded: nameConstraints.
	Permitted []GeneralName `json:"permitted,omitempty"`
	Excluded  []GeneralName `json:"excluded,omitempty"`
	// RequireExplicitPolicy, InhibitPolicyMapping and SkipCerts: policyConstraints and inhibitAnyPolicy.
	RequireExplicitPolicy *int `json:"requireExplicitPolicy,omitempty"`
	InhibitPolicyMapping  *int `json:"inhibitPolicyMapping,omitempty"`
	SkipCerts             *int `json:"skipCerts,omitempty"`
	// Mappings: policyMappings.
	Mappings []PolicyMapping `json:"mappings,omitempty"`
	// Features: tlsFeature, by name.
	Features []string `json:"features,omitempty"`
	// Text: netscapeComment.
	Text string `json:"text,omitempty"`
}

// NamedOID is an OID and the name a person knows it by, when there is one.
type NamedOID struct {
	OID  string `json:"oid"`
	Name string `json:"name,omitempty"`
}

// The types of a general name.
const (
	NameDNS        = "dns"
	NameEmail      = "email"
	NameURI        = "uri"
	NameIP         = "ip"
	NameDirectory  = "directory"
	NameOther      = "other"
	NameRegistered = "registeredId"
	NameX400       = "x400"
	NameEDIParty   = "ediParty"
)

// GeneralName is an entry of a subject alternative name or of any other field that names something.
type GeneralName struct {
	Type  string `json:"type"`
	Value string `json:"value"`
	// OID and Label name the type of an `other` name (a user principal name).
	OID   string `json:"oid,omitempty"`
	Label string `json:"label,omitempty"`
}

// DistributionPoint is a place a certificate's revocations are published.
type DistributionPoint struct {
	Names   []GeneralName `json:"names,omitempty"`
	Reasons []string      `json:"reasons,omitempty"`
	Issuer  []GeneralName `json:"issuer,omitempty"`
}

// AccessDescription is a place a service of the issuer is: its OCSP responder, where to fetch its certificate.
type AccessDescription struct {
	Method   NamedOID    `json:"method"`
	Location GeneralName `json:"location"`
}

// Policy is a certificate policy, with the qualifiers it carries.
type Policy struct {
	OID        string      `json:"oid"`
	Name       string      `json:"name,omitempty"`
	Qualifiers []Qualifier `json:"qualifiers,omitempty"`
}

// Qualifier is a policy qualifier: a certification practice statement's address (`cps`), a notice's text (`notice`), or another.
type Qualifier struct {
	Kind  string `json:"kind"`
	Value string `json:"value"`
}

// PolicyMapping maps a policy of the issuer's domain to one of the subject's.
type PolicyMapping struct {
	Issuer  NamedOID `json:"issuer"`
	Subject NamedOID `json:"subject"`
}

// SCT is a signed certificate timestamp: a certificate transparency log's promise to log the certificate.
type SCT struct {
	Version int `json:"version"`
	// LogID is the SHA-256 of the log's public key.
	LogID     string `json:"logId"`
	Timestamp int64  `json:"timestamp"`
	Hash      string `json:"hash,omitempty"`
	Signature string `json:"signature,omitempty"`
}

// Link is how one certificate of a bundle relates to its issuer.
type Link struct {
	// Block is the certificate's block.
	Block int `json:"block"`
	// Status: selfSigned (the certificate is its own issuer and the signature verifies), signed (a certificate of the bundle is its issuer and the signature verifies), issuerAbsent (no certificate of the bundle has its issuer's name: normal for a chain that leaves the root out),
	// badSignature (a certificate has its issuer's name and the signature does not verify with its key), issuerNotCA (the signature verifies and that certificate may not sign certificates), unverified (a certificate has its issuer's name and this package cannot check the
	// signature: its algorithm is one the standard library does not verify, such as a key restricted to RSASSA-PSS).
	Status string `json:"status"`
	// Issuer is the block of the certificate that issued it, for every status but selfSigned and issuerAbsent.
	Issuer *int `json:"issuer,omitempty"`
}

// The statuses of a link.
const (
	LinkSelfSigned   = "selfSigned"
	LinkSigned       = "signed"
	LinkIssuerAbsent = "issuerAbsent"
	LinkBadSignature = "badSignature"
	LinkIssuerNotCA  = "issuerNotCA"
	LinkUnverified   = "unverified"
)

// The orders a bundle lists its certificates in.
const (
	// OrderSingle: one certificate.
	OrderSingle = "single"
	// OrderLeafFirst: the leaf, then its issuer, then that one's, up to the last: the order a TLS server sends.
	OrderLeafFirst = "leaf-first"
	// OrderRootFirst: the same chain, listed from its last certificate to the leaf.
	OrderRootFirst = "root-first"
	// OrderScrambled: one chain, in another order.
	OrderScrambled = "scrambled"
	// OrderSet: several certificates that issue no other (a bundle of authorities, or of several leaves): there is no one chain.
	OrderSet = "set"
)

// The codes of a problem with how a bundle is put together.
const (
	// ProblemOutOfOrder: the chain is not in the order a TLS server sends it. Blocks is the order it should be in.
	ProblemOutOfOrder = "outOfOrder"
	// ProblemUnrelated: certificates that are not part of the leaf's chain.
	ProblemUnrelated = "unrelated"
	// ProblemDuplicate: certificates that are a copy of an earlier one.
	ProblemDuplicate = "duplicate"
	// ProblemBadSignature: a certificate that names an issuer in the bundle and was not signed by it. Blocks is the certificate and the one it names.
	ProblemBadSignature = "badSignature"
	// ProblemIssuerNotCA: a certificate was signed by one that may not sign certificates. Blocks is the certificate and its signer.
	ProblemIssuerNotCA = "issuerNotCA"
)

// Problem is something wrong in how a bundle's certificates fit together.
type Problem struct {
	Code   string `json:"code"`
	Blocks []int  `json:"blocks"`
}

// Chain says how the certificates of a bundle relate to each other. It is a statement about the bundle and nothing more: it consults no trust store and no clock.
type Chain struct {
	// Links has one entry for each certificate, in the order they appear.
	Links []Link `json:"links"`
	// Leaves are the certificates that issue no other certificate of the bundle.
	Leaves []int `json:"leaves"`
	// Path is the chain from the one leaf upward, each the issuer of the one before it. Absent for a set.
	Path     []int     `json:"path,omitempty"`
	Order    string    `json:"order"`
	Problems []Problem `json:"problems,omitempty"`
}

// Source is a value read together with others: a key of a Secret and its bytes.
type Source struct {
	Key  string
	Data []byte
}

// Inspected is what one source holds.
type Inspected struct {
	Key    string `json:"key"`
	Size   int    `json:"size"`
	Bundle Bundle `json:"bundle"`
}
