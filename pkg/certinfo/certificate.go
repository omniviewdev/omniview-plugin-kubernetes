package certinfo

import (
	"bytes"
	"crypto/sha1" //nolint:gosec // A SHA-1 fingerprint is what tools print for a certificate: it identifies, and nothing here relies on it.
	"crypto/sha256"
	"crypto/x509"
	"encoding/pem"
	"strings"

	"github.com/omniview/kubernetes/pkg/safetext"
)

var pssNames = map[x509.SignatureAlgorithm]string{
	x509.SHA256WithRSAPSS: "RSASSA-PSS with SHA-256",
	x509.SHA384WithRSAPSS: "RSASSA-PSS with SHA-384",
	x509.SHA512WithRSAPSS: "RSASSA-PSS with SHA-512",
}

// signatureAlgorithmOf reads the algorithm a certificate or a request is signed with from the structure the signature is in (a SEQUENCE of the signed part, the algorithm and the signature), and names it.
func signatureAlgorithmOf(raw []byte, parsed x509.SignatureAlgorithm) Algorithm {
	oid := signatureOID(raw)
	name := signatureAlgorithms[oid]
	if pss, isPSS := pssNames[parsed]; isPSS {
		name = pss
	}
	switch {
	case name != "":
	case oid != "":
		name = oid
	default:
		name = "unknown"
	}
	return Algorithm{Name: name, OID: oid}
}

// signatureOID is the OID of the algorithm in the outer SEQUENCE of a certificate or a request, or empty when the structure is not one this package reads.
func signatureOID(raw []byte) string {
	top, _, ok := readTLV(raw)
	if !ok {
		return ""
	}
	parts, ok := sequence(top)
	if !ok || len(parts) != 3 {
		return ""
	}
	algorithm, ok := sequence(parts[1])
	if !ok || len(algorithm) == 0 || !algorithm[0].universal(tagOID) {
		return ""
	}
	oid, _ := oidOf(algorithm[0].body)
	return oid
}

// nameOfRaw reads a name that the standard library has already parsed, and falls back to the standard library's own text when the structure is one this package does not read (it never happens for a name the standard library accepted, and is
// here so that nothing is left out).
func nameOfRaw(raw []byte, fallback string) Name {
	if name, ok := parseName(raw); ok {
		return name
	}
	return Name{Text: safetext.Printable(fallback), Attributes: []Attribute{}}
}

func pemOf(label string, der []byte) string {
	return string(pem.EncodeToMemory(&pem.Block{Type: label, Bytes: der}))
}

// serialOf is a serial number as hex: its magnitude, at least one octet.
func serialOf(cert *x509.Certificate) string {
	bytes := cert.SerialNumber.Bytes()
	if len(bytes) == 0 {
		return "00"
	}
	return hexOf(bytes)
}

// describeCertificate says what a parsed certificate holds.
func describeCertificate(cert *x509.Certificate) Certificate {
	sha1Sum := sha1.Sum(cert.Raw) //nolint:gosec // See the import.
	sha256Sum := sha256.Sum256(cert.Raw)
	described := Certificate{
		Version:            cert.Version,
		Serial:             serialOf(cert),
		SignatureAlgorithm: signatureAlgorithmOf(cert.Raw, cert.SignatureAlgorithm),
		Issuer:             nameOfRaw(cert.RawIssuer, cert.Issuer.String()),
		Subject:            nameOfRaw(cert.RawSubject, cert.Subject.String()),
		NotBefore:          cert.NotBefore.UnixMilli(),
		NotAfter:           cert.NotAfter.UnixMilli(),
		Signature:          hexOf(cert.Signature),
		Fingerprints:       Fingerprints{SHA1: hexOf(sha1Sum[:]), SHA256: hexOf(sha256Sum[:])},
		CA:                 cert.BasicConstraintsValid && cert.IsCA,
		SelfSigned:         selfSigned(cert),
	}
	if key, ok := publicKeyOf(cert.RawSubjectPublicKeyInfo); ok {
		described.PublicKey = key
	} else {
		described.PublicKey = PublicKey{Algorithm: cert.PublicKeyAlgorithm.String(), SHA256: digest(cert.RawSubjectPublicKeyInfo)}
	}
	for _, ext := range cert.Extensions {
		described.Extensions = append(described.Extensions, parseExtension(ext.Id.String(), ext.Critical, ext.Value))
	}
	return described
}

// selfSigned is whether a certificate is its own issuer and its signature verifies with its own key.
func selfSigned(cert *x509.Certificate) bool {
	return bytes.Equal(cert.RawIssuer, cert.RawSubject) && verify(cert, cert) == verified
}

// describeRequest says what a parsed certificate request holds. The request's attributes are not read: of what a request can carry beside the extensions it asks for, the challenge password is a secret.
func describeRequest(csr *x509.CertificateRequest) Request {
	sum := sha256.Sum256(csr.Raw)
	described := Request{
		Version:            csr.Version + 1,
		Subject:            nameOfRaw(csr.RawSubject, csr.Subject.String()),
		SignatureAlgorithm: signatureAlgorithmOf(csr.Raw, csr.SignatureAlgorithm),
		Signature:          hexOf(csr.Signature),
		SignatureValid:     csr.CheckSignature() == nil,
		SHA256:             hexOf(sum[:]),
	}
	if key, ok := publicKeyOf(csr.RawSubjectPublicKeyInfo); ok {
		described.PublicKey = key
	} else {
		described.PublicKey = PublicKey{Algorithm: csr.PublicKeyAlgorithm.String(), SHA256: digest(csr.RawSubjectPublicKeyInfo)}
	}
	for _, ext := range csr.Extensions {
		described.Extensions = append(described.Extensions, parseExtension(ext.Id.String(), ext.Critical, ext.Value))
	}
	return described
}

// The words of a block that does not parse. They are fixed: a block can be anything a person pasted, and what the standard library says of it is not repeated.
const (
	errCertificate = "The certificate could not be read"
	errRequest     = "The certificate request could not be read"
	errPublicKey   = "The public key could not be read"
)

// certificateError is the fixed words for why a certificate did not parse, by what the standard library said it was, without a byte of what it was told.
func certificateError(err error) string {
	text := err.Error()
	switch {
	case strings.Contains(text, "unsupported elliptic curve"):
		return "The certificate's public key uses an elliptic curve that is not supported"
	case strings.Contains(text, "duplicate extension"):
		return "The certificate lists the same extension twice"
	case strings.Contains(text, "negative serial"):
		return "The certificate's serial number is negative"
	case strings.Contains(text, "trailing data"):
		return "The certificate is followed by more data than it is"
	case strings.Contains(text, "unknown public key algorithm"), strings.Contains(text, "unsupported"):
		return "The certificate uses an algorithm that is not supported"
	}
	return errCertificate
}
