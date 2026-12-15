package certinfo

import (
	"crypto/sha1" //nolint:gosec // A fingerprint is what the tools print.
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/pem"
	"net"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func hexUpper(b []byte) string { return strings.ToUpper(hex.EncodeToString(b)) }

func goCertificate(t testing.TB, name string) *x509.Certificate {
	t.Helper()
	cert, err := x509.ParseCertificate(firstPEMBlock(t, fixture(t, name)).Bytes)
	require.NoError(t, err)
	return cert
}

func TestASelfSignedRSACertificateIsDescribedInFull(t *testing.T) {
	text := fixture(t, "self-signed-rsa.pem")
	bundle := Parse(text)
	require.Len(t, bundle.Blocks, 1)
	block := bundle.Blocks[0]
	reference := goCertificate(t, "self-signed-rsa.pem")

	assert.Equal(t, KindCertificate, block.Kind)
	assert.Equal(t, "CERTIFICATE", block.Label)
	assert.Equal(t, EncodingPEM, block.Encoding)
	assert.Equal(t, len(reference.Raw), block.Size)
	assert.Empty(t, block.Error)
	cert := certificateOf(t, bundle, 0)

	assert.Equal(t, 3, cert.Version)
	assert.Equal(t, hexUpper(reference.SerialNumber.Bytes()), cert.Serial)
	assert.Equal(t, Algorithm{Name: "SHA-256 with RSA", OID: "1.2.840.113549.1.1.11"}, cert.SignatureAlgorithm)
	assert.Equal(t, reference.NotBefore.UnixMilli(), cert.NotBefore)
	assert.Equal(t, reference.NotAfter.UnixMilli(), cert.NotAfter)
	assert.Equal(t, int64(36500*24*60*60*1000), cert.NotAfter-cert.NotBefore, "openssl's -days 36500")
	assert.True(t, cert.SelfSigned)
	assert.False(t, cert.CA)

	sha1Sum := sha1.Sum(reference.Raw) //nolint:gosec // See the import.
	sha256Sum := sha256.Sum256(reference.Raw)
	assert.Equal(t, Fingerprints{SHA1: hexUpper(sha1Sum[:]), SHA256: hexUpper(sha256Sum[:])}, cert.Fingerprints)
	assert.Equal(t, hexUpper(reference.Signature), cert.Signature)

	// The name, attribute by attribute, in the order the certificate holds them, and in RFC 4514 text.
	assert.Equal(t, cert.Subject, cert.Issuer)
	types := make([]string, 0, 6)
	for _, attribute := range cert.Subject.Attributes {
		types = append(types, attribute.Type+"="+attribute.Value)
	}
	assert.Equal(t, []string{"C=US", "ST=California", "L=San Francisco", "O=Example Corp", "OU=Platform", "CN=shop.example.com"}, types)
	assert.Equal(t, "CN=shop.example.com,OU=Platform,O=Example Corp,L=San Francisco,ST=California,C=US", cert.Subject.Text)

	// The key.
	assert.Equal(t, "RSA", cert.PublicKey.Algorithm)
	assert.Equal(t, "1.2.840.113549.1.1.1", cert.PublicKey.OID)
	assert.Equal(t, 2048, cert.PublicKey.Bits)
	assert.Equal(t, 65537, cert.PublicKey.Exponent)
	assert.Len(t, cert.PublicKey.Modulus, 512)
	spki := sha256.Sum256(reference.RawSubjectPublicKeyInfo)
	assert.Equal(t, hexUpper(spki[:]), cert.PublicKey.SHA256)

	// The extensions, in the order the certificate has them, each as what it is.
	require.Len(t, cert.Extensions, len(reference.Extensions))
	for i, ext := range reference.Extensions {
		assert.Equal(t, ext.Id.String(), cert.Extensions[i].OID)
		assert.Equal(t, ext.Critical, cert.Extensions[i].Critical)
	}
	assert.Equal(t, []GeneralName{
		{Type: NameDNS, Value: "shop.example.com"},
		{Type: NameDNS, Value: "*.shop.example.com"},
		{Type: NameIP, Value: "10.0.0.7"},
		{Type: NameIP, Value: "2001:db8::7"},
		{Type: NameEmail, Value: "ops@example.com"},
		{Type: NameURI, Value: "https://shop.example.com/"},
		{Type: NameOther, Value: "alice@example.com", OID: "1.3.6.1.4.1.311.20.2.3", Label: "User Principal Name"},
		{Type: NameRegistered, Value: "1.2.3.4.5"},
	}, extensionOf(t, cert, ExtSubjectAltName).Names, "every kind of name a subject alternative name can hold")

	usage := extensionOf(t, cert, ExtKeyUsage)
	assert.True(t, usage.Critical)
	assert.Equal(t, []string{"Digital Signature", "Key Encipherment"}, usage.Usages)
	assert.Equal(t, []NamedOID{
		{OID: "1.3.6.1.5.5.7.3.1", Name: "TLS Web Server Authentication"},
		{OID: "1.3.6.1.5.5.7.3.2", Name: "TLS Web Client Authentication"},
		{OID: "1.2.3.4.5.6"},
	}, extensionOf(t, cert, ExtExtendedKeyUsage).Purposes, "a purpose nobody named is its OID, with no name made up")
	constraints := extensionOf(t, cert, ExtBasicConstraints)
	assert.True(t, constraints.Critical)
	require.NotNil(t, constraints.CA)
	assert.False(t, *constraints.CA)
	assert.Nil(t, constraints.PathLen)

	unknown := extensionOf(t, cert, ExtUnknown)
	assert.Equal(t, "1.2.3.4.5.6.7", unknown.OID)
	assert.True(t, unknown.Critical, "an extension nobody here knows still says it is critical")
	assert.Empty(t, unknown.Name)
	assert.Equal(t, "0C1E616E20657874656E73696F6E206E6F626F64792068657265206B6E6F7773", unknown.Raw)
	assert.Equal(t, 32, unknown.RawSize)

	// What is exported is the certificate, as public PEM.
	assert.Equal(t, reference.Raw, firstPEMBlock(t, []byte(block.PEM)).Bytes)
	assert.Equal(t, "CERTIFICATE", firstPEMBlock(t, []byte(block.PEM)).Type)
}

func TestTheSameCertificateIsTheSameInEveryWrapping(t *testing.T) {
	reference := certificateOf(t, parseFixture(t, "leaf-ec.pem"), 0)
	for _, name := range []string{"leaf-ec.der", "leaf-ec-with-text.pem", "leaf-ec-crlf.pem"} {
		bundle := parseFixture(t, name)
		require.Len(t, bundle.Blocks, 1, name)
		assert.Equal(t, reference, certificateOf(t, bundle, 0), name)
	}
	assert.Equal(t, EncodingDER, parseFixture(t, "leaf-ec.der").Blocks[0].Encoding)
	assert.Empty(t, parseFixture(t, "leaf-ec.der").Blocks[0].Label)
}

func TestKeysOfEveryAlgorithmAreNamedWithTheirSize(t *testing.T) {
	for name, want := range map[string]PublicKey{
		"self-signed-rsa4096.pem": {Algorithm: "RSA", OID: "1.2.840.113549.1.1.1", Bits: 4096, Exponent: 65537},
		"self-signed-ed25519.pem": {Algorithm: "Ed25519", OID: "1.3.101.112", Bits: 256},
		"root-ec.pem":             {Algorithm: "ECDSA", OID: "1.2.840.10045.2.1", Bits: 384, Curve: "P-384"},
		"leaf-ec.pem":             {Algorithm: "ECDSA", OID: "1.2.840.10045.2.1", Bits: 256, Curve: "P-256"},
		"self-signed-rsa-pss.pem": {Algorithm: "RSA", OID: "1.2.840.113549.1.1.1", Bits: 2048, Exponent: 65537},
	} {
		got := certificateOf(t, parseFixture(t, name), 0).PublicKey
		assert.Equal(t, want.Algorithm, got.Algorithm, name)
		assert.Equal(t, want.Bits, got.Bits, name)
		assert.Equal(t, want.Curve, got.Curve, name)
		assert.Equal(t, want.Exponent, got.Exponent, name)
		assert.Len(t, got.SHA256, 64, name)
	}
}

func TestSignatureAlgorithmsAreNamedAsThePeopleWhoReadThemKnowThem(t *testing.T) {
	for name, want := range map[string]Algorithm{
		"leaf-ec.pem":             {Name: "ECDSA with SHA-256", OID: "1.2.840.10045.4.3.2"},
		"root-ec.pem":             {Name: "ECDSA with SHA-384", OID: "1.2.840.10045.4.3.3"},
		"self-signed-rsa4096.pem": {Name: "SHA-512 with RSA", OID: "1.2.840.113549.1.1.13"},
		"self-signed-ed25519.pem": {Name: "Ed25519", OID: "1.3.101.112"},
	} {
		assert.Equal(t, want, certificateOf(t, parseFixture(t, name), 0).SignatureAlgorithm, name)
	}
}

func TestAnRSAPSSKeyIsDescribedAndItsSignatureIsNotClaimedToBeBad(t *testing.T) {
	// The standard library does not verify a key that is restricted to RSASSA-PSS, so this package cannot say whether the signature is good. It says so, and never says the signature is bad.
	bundle := parseFixture(t, "self-signed-rsa-pss.pem")
	cert := certificateOf(t, bundle, 0)
	assert.Equal(t, "RSASSA-PSS", cert.SignatureAlgorithm.Name)
	assert.False(t, cert.SelfSigned, "not shown to be self-signed")
	require.NotNil(t, bundle.Chain)
	assert.Equal(t, LinkUnverified, bundle.Chain.Links[0].Status)
	assert.Empty(t, bundle.Chain.Problems, "what cannot be checked is not a fault")
}

func TestValidityIsTwoInstants(t *testing.T) {
	expired := certificateOf(t, parseFixture(t, "expired.pem"), 0)
	assert.Equal(t, int64(1420070400000), expired.NotBefore, "2015-01-01T00:00:00Z")
	assert.Equal(t, int64(1451606400000), expired.NotAfter, "2016-01-01T00:00:00Z")
	future := certificateOf(t, parseFixture(t, "not-yet-valid.pem"), 0)
	assert.Equal(t, int64(4102444800000), future.NotBefore, "2100-01-01T00:00:00Z")
}

func TestARequestIsDescribedWithTheExtensionsItAsksFor(t *testing.T) {
	bundle := parseFixture(t, "request-rsa.pem")
	require.Len(t, bundle.Blocks, 1)
	block := bundle.Blocks[0]
	require.Equal(t, KindRequest, block.Kind)
	request := block.Request
	require.NotNil(t, request)
	assert.Equal(t, 1, request.Version)
	assert.Equal(t, "CN=csr.example.com,O=Example Corp,C=US", request.Subject.Text)
	assert.Equal(t, "SHA-256 with RSA", request.SignatureAlgorithm.Name)
	assert.True(t, request.SignatureValid, "the request proves its sender holds the key")
	assert.Equal(t, 2048, request.PublicKey.Bits)
	assert.Nil(t, bundle.Chain, "a request is no certificate")

	names := extensionOf(t, Certificate{Extensions: request.Extensions}, ExtSubjectAltName).Names
	assert.Equal(t, []GeneralName{{Type: NameDNS, Value: "csr.example.com"}, {Type: NameDNS, Value: "www.csr.example.com"}, {Type: NameIP, Value: "10.9.8.7"}}, names)
	assert.Equal(t, []string{"Digital Signature", "Key Encipherment"}, extensionOf(t, Certificate{Extensions: request.Extensions}, ExtKeyUsage).Usages)
	assert.Equal(t, "CERTIFICATE REQUEST", firstPEMBlock(t, []byte(block.PEM)).Type)
	sum := sha256.Sum256(firstPEMBlock(t, fixture(t, "request-rsa.pem")).Bytes)
	assert.Equal(t, hexUpper(sum[:]), request.SHA256)

	assert.Empty(t, parseFixture(t, "request-ec.pem").Blocks[0].Request.Extensions)
	assert.Equal(t, "P-256", parseFixture(t, "request-ec.pem").Blocks[0].Request.PublicKey.Curve)
}

func TestARequestWhoseSignatureIsBrokenSaysSo(t *testing.T) {
	block := firstPEMBlock(t, fixture(t, "request-rsa.pem"))
	block.Bytes[len(block.Bytes)-1] ^= 0xff
	bundle := Parse(pemText("CERTIFICATE REQUEST", block.Bytes))
	require.Equal(t, KindRequest, bundle.Blocks[0].Kind)
	assert.False(t, bundle.Blocks[0].Request.SignatureValid)
}

func TestPublicKeysAreDescribedAndTheirDigestTiesThemTogether(t *testing.T) {
	ec := parseFixture(t, "public-key-ec.pem").Blocks[0]
	require.Equal(t, KindPublicKey, ec.Kind)
	assert.Equal(t, "ECDSA", ec.PublicKey.Algorithm)
	assert.Equal(t, "P-256", ec.PublicKey.Curve)
	assert.Equal(t, 256, ec.PublicKey.Bits)
	assert.Regexp(t, "^04[0-9A-F]{128}$", ec.PublicKey.Key, "an uncompressed point")
	assert.Equal(t, "PUBLIC KEY", firstPEMBlock(t, []byte(ec.PEM)).Type)

	pkix := parseFixture(t, "public-key-rsa.pem").Blocks[0]
	pkcs1 := parseFixture(t, "public-key-rsa-pkcs1.pem").Blocks[0]
	assert.Equal(t, "PUBLIC KEY", pkix.Label)
	assert.Equal(t, "RSA PUBLIC KEY", pkcs1.Label)
	assert.Equal(t, *pkix.PublicKey, *pkcs1.PublicKey, "the same key is the same key in either format, down to its digest")
	assert.Equal(t, 2048, pkix.PublicKey.Bits)
	assert.Equal(t, 65537, pkix.PublicKey.Exponent)

	ed := parseFixture(t, "public-key-ed25519.pem").Blocks[0]
	assert.Equal(t, "Ed25519", ed.PublicKey.Algorithm)
	assert.Len(t, ed.PublicKey.Key, 64)
}

func TestManyNamesAreAllThere(t *testing.T) {
	cert := certificateOf(t, parseFixture(t, "many-sans.pem"), 0)
	san := extensionOf(t, cert, ExtSubjectAltName)
	assert.Len(t, san.Names, 303)
	assert.Zero(t, san.Omitted)
	assert.Equal(t, GeneralName{Type: NameDNS, Value: "host-001.example.com"}, san.Names[0])
	assert.Equal(t, GeneralName{Type: NameDNS, Value: "host-300.example.com"}, san.Names[299])
	assert.Equal(t, GeneralName{Type: NameIP, Value: "2001:db8::1"}, san.Names[302])
}

func TestAnExtensionHasOnlyTheLimitOfNamesAndSaysHowManyItLeftOut(t *testing.T) {
	root := newAuthority(t, "Limits Root", nil)
	names := make([]string, maxNamesInExtension+88)
	for i := range names {
		names[i] = "h" + strings.Repeat("x", i%5) + hex.EncodeToString([]byte{byte(i >> 8), byte(i)}) + ".example.com"
	}
	_, der := root.issue(t, pkix.Name{CommonName: "limits"}, "limits", func(c *x509.Certificate) { c.DNSNames = names })
	san := extensionOf(t, certificateOf(t, Parse(pemText("CERTIFICATE", der)), 0), ExtSubjectAltName)
	assert.Len(t, san.Names, maxNamesInExtension)
	assert.Equal(t, 88, san.Omitted)
}

// The extensions the package reads are checked against the standard library's own reading of the same certificates, for every certificate of every fixture: whatever Go parsed, the model says the same.
func TestEveryExtensionAgreesWithTheStandardLibrary(t *testing.T) {
	for _, name := range []string{
		"self-signed-rsa.pem", "chain-with-root.pem", "real-github.pem", "real-kubernetes.pem", "real-letsencrypt.pem", "many-sans.pem", "chain-issuer-not-ca.pem",
		"self-signed-ed25519.pem", "self-signed-rsa4096.pem", "expired.pem", "chain-unrelated.pem",
	} {
		text := fixture(t, name)
		bundle := Parse(text)
		var parsed []*x509.Certificate
		rest := text
		for {
			block, next := pemDecode(rest)
			if block == nil {
				break
			}
			cert, err := x509.ParseCertificate(block)
			require.NoError(t, err, name)
			parsed = append(parsed, cert)
			rest = next
		}
		require.Len(t, bundle.Blocks, len(parsed), name)
		for i, reference := range parsed {
			cert := certificateOf(t, bundle, i)
			where := name + " #" + string(rune('0'+i))
			compareWithStandardLibrary(t, where, cert, reference)
		}
	}
}

func compareWithStandardLibrary(t *testing.T, where string, cert Certificate, reference *x509.Certificate) {
	t.Helper()
	require.Len(t, cert.Extensions, len(reference.Extensions), where)
	for i, ext := range reference.Extensions {
		assert.Equal(t, ext.Id.String(), cert.Extensions[i].OID, where)
		assert.Equal(t, ext.Critical, cert.Extensions[i].Critical, where)
		assert.Empty(t, cert.Extensions[i].Error, "%s: %s", where, ext.Id)
	}

	var dns, emails, uris []string
	var ips []net.IP
	for _, ext := range cert.Extensions {
		if ext.Kind != ExtSubjectAltName {
			continue
		}
		for _, name := range ext.Names {
			switch name.Type {
			case NameDNS:
				dns = append(dns, name.Value)
			case NameEmail:
				emails = append(emails, name.Value)
			case NameURI:
				uris = append(uris, name.Value)
			case NameIP:
				ips = append(ips, net.ParseIP(name.Value))
			}
		}
	}
	assert.Equal(t, reference.DNSNames, dns, where)
	assert.Equal(t, reference.EmailAddresses, emails, where)
	var referenceURIs []string
	for _, u := range reference.URIs {
		referenceURIs = append(referenceURIs, u.String())
	}
	assert.Equal(t, referenceURIs, uris, where)
	require.Len(t, ips, len(reference.IPAddresses), where)
	for i := range ips {
		assert.True(t, ips[i].Equal(reference.IPAddresses[i]), where)
	}

	assert.Equal(t, reference.IsCA && reference.BasicConstraintsValid, cert.CA, where)
	assert.Equal(t, reference.Version, cert.Version, where)
	assert.Equal(t, hexUpper(reference.SerialNumber.Bytes()), cert.Serial, where)
	assert.Equal(t, reference.Subject.CommonName, valueOf(cert.Subject, "CN"), where)

	for _, ext := range cert.Extensions {
		switch ext.Kind {
		case ExtKeyUsage:
			assert.Equal(t, keyUsageNamesOf(reference.KeyUsage), ext.Usages, where)
		case ExtExtendedKeyUsage:
			assert.Len(t, ext.Purposes, len(reference.ExtKeyUsage)+len(reference.UnknownExtKeyUsage), where)
		case ExtBasicConstraints:
			require.NotNil(t, ext.CA, where)
			assert.Equal(t, reference.IsCA, *ext.CA, where)
			if reference.MaxPathLen > 0 || reference.MaxPathLenZero {
				require.NotNil(t, ext.PathLen, where)
				assert.Equal(t, max(reference.MaxPathLen, 0), *ext.PathLen, where)
			} else {
				assert.Nil(t, ext.PathLen, where)
			}
		case ExtSubjectKeyID:
			assert.Equal(t, hexUpper(reference.SubjectKeyId), ext.KeyID, where)
		case ExtAuthorityKeyID:
			assert.Equal(t, hexUpper(reference.AuthorityKeyId), ext.KeyID, where)
		case ExtCRLDistributionPoints:
			var uris []string
			for _, point := range ext.Points {
				for _, name := range point.Names {
					uris = append(uris, name.Value)
				}
			}
			assert.Equal(t, reference.CRLDistributionPoints, uris, where)
		case ExtAuthorityInfoAccess:
			var ocsp, issuers []string
			for _, access := range ext.Access {
				switch access.Method.OID {
				case "1.3.6.1.5.5.7.48.1":
					ocsp = append(ocsp, access.Location.Value)
				case "1.3.6.1.5.5.7.48.2":
					issuers = append(issuers, access.Location.Value)
				}
			}
			assert.Equal(t, reference.OCSPServer, ocsp, where)
			assert.Equal(t, reference.IssuingCertificateURL, issuers, where)
		case ExtCertificatePolicies:
			var oids []string
			for _, policy := range ext.Policies {
				oids = append(oids, policy.OID)
			}
			var want []string
			for _, policy := range reference.Policies {
				want = append(want, policy.String())
			}
			assert.Equal(t, want, oids, where)
		}
	}
}

func valueOf(name Name, short string) string {
	for _, attribute := range name.Attributes {
		if attribute.Type == short {
			return attribute.Value
		}
	}
	return ""
}

func keyUsageNamesOf(usage x509.KeyUsage) []string {
	pairs := []struct {
		bit  x509.KeyUsage
		name string
	}{
		{x509.KeyUsageDigitalSignature, "Digital Signature"},
		{x509.KeyUsageContentCommitment, "Non-Repudiation"},
		{x509.KeyUsageKeyEncipherment, "Key Encipherment"},
		{x509.KeyUsageDataEncipherment, "Data Encipherment"},
		{x509.KeyUsageKeyAgreement, "Key Agreement"},
		{x509.KeyUsageCertSign, "Certificate Signing"},
		{x509.KeyUsageCRLSign, "CRL Signing"},
		{x509.KeyUsageEncipherOnly, "Encipher Only"},
		{x509.KeyUsageDecipherOnly, "Decipher Only"},
	}
	names := []string{}
	for _, pair := range pairs {
		if usage&pair.bit != 0 {
			names = append(names, pair.name)
		}
	}
	return names
}

func TestRealWorldChainsAreChainsAndTheirTimestampsAreRead(t *testing.T) {
	for _, name := range []string{"real-github.pem", "real-kubernetes.pem", "real-letsencrypt.pem"} {
		bundle := parseFixture(t, name)
		require.NotNil(t, bundle.Chain, name)
		assert.Equal(t, OrderLeafFirst, bundle.Chain.Order, name)
		assert.Empty(t, bundle.Chain.Problems, name)
		assert.Len(t, bundle.Chain.Path, len(bundle.Blocks), name)

		// Each link agrees with the standard library: the next certificate is the one that signed this one.
		var parsed []*x509.Certificate
		for _, block := range bundle.Blocks {
			require.Equal(t, KindCertificate, block.Kind, name)
			cert, err := x509.ParseCertificate(firstPEMBlock(t, []byte(block.PEM)).Bytes)
			require.NoError(t, err)
			parsed = append(parsed, cert)
		}
		for i := 0; i+1 < len(parsed); i++ {
			require.NoError(t, parsed[i].CheckSignatureFrom(parsed[i+1]), "%s: %d is signed by %d", name, i, i+1)
			assert.Equal(t, LinkSigned, bundle.Chain.Links[i].Status, name)
			require.NotNil(t, bundle.Chain.Links[i].Issuer)
			assert.Equal(t, i+1, *bundle.Chain.Links[i].Issuer, name)
		}
		leaf := certificateOf(t, bundle, 0)
		assert.NotEmpty(t, leaf.Extensions, name)
		assert.False(t, leaf.CA, name)
	}

	// A public leaf carries its certificate transparency timestamps, as a list of logs and moments.
	scts := extensionOf(t, certificateOf(t, parseFixture(t, "real-github.pem"), 0), ExtSCTs)
	require.GreaterOrEqual(t, len(scts.SCTs), 2)
	for _, sct := range scts.SCTs {
		assert.Equal(t, 1, sct.Version)
		assert.Len(t, sct.LogID, 64)
		assert.Positive(t, sct.Timestamp)
		assert.Equal(t, "SHA-256", sct.Hash)
		assert.Contains(t, []string{"ECDSA", "RSA"}, sct.Signature)
	}
}

func TestThePolicyOfAnIssuingCertificateKeepsItsQualifiers(t *testing.T) {
	leaf := certificateOf(t, parseFixture(t, "leaf-ec.pem"), 0)
	policies := extensionOf(t, leaf, ExtCertificatePolicies).Policies
	require.Len(t, policies, 2)
	assert.Equal(t, Policy{OID: "2.23.140.1.2.1", Name: "Domain Validated (CA/Browser Forum)"}, policies[0])
	assert.Equal(t, "1.3.6.1.4.1.99999.1", policies[1].OID)
	assert.Equal(t, []Qualifier{{Kind: "cps", Value: "http://cps.example.test/"}, {Kind: "notice", Value: "Example practice statement"}}, policies[1].Qualifiers)

	assert.Equal(t, []string{"status_request (OCSP Must-Staple)"}, extensionOf(t, leaf, ExtTLSFeature).Features)
	access := extensionOf(t, leaf, ExtAuthorityInfoAccess).Access
	assert.Equal(t, []AccessDescription{
		{Method: NamedOID{OID: "1.3.6.1.5.5.7.48.1", Name: "OCSP"}, Location: GeneralName{Type: NameURI, Value: "http://ocsp.example.test"}},
		{Method: NamedOID{OID: "1.3.6.1.5.5.7.48.2", Name: "CA Issuers"}, Location: GeneralName{Type: NameURI, Value: "http://pki.example.test/int.crt"}},
	}, access)

	issuing := certificateOf(t, parseFixture(t, "intermediate-ec.pem"), 0)
	constraints := extensionOf(t, issuing, ExtNameConstraints)
	assert.True(t, constraints.Critical)
	assert.Equal(t, []GeneralName{{Type: NameDNS, Value: "example.com"}, {Type: NameDNS, Value: "example.test"}, {Type: NameIP, Value: "10.0.0.0/8"}}, constraints.Permitted)
	assert.Equal(t, []GeneralName{{Type: NameDNS, Value: "bad.example.com"}}, constraints.Excluded)
	basic := extensionOf(t, issuing, ExtBasicConstraints)
	require.NotNil(t, basic.PathLen)
	assert.Equal(t, 0, *basic.PathLen, "a path length of zero is a path length, not none")
	assert.True(t, issuing.CA)
	assert.Equal(t, []string{"Certificate Signing", "CRL Signing"}, extensionOf(t, issuing, ExtKeyUsage).Usages)
}

func TestPEMBlocksAreFoundWhateverSurroundsThem(t *testing.T) {
	leaf := fixture(t, "leaf-ec.pem")
	root := fixture(t, "root-ec.pem")
	text := concat([]byte("Some text a person pasted above it.\n\n"), leaf, []byte("\n  # a comment between them\n\n"), root, []byte("trailing words\n"))
	bundle := Parse(text)
	require.Len(t, bundle.Blocks, 2)
	assert.Equal(t, 0, bundle.Skipped)
	assert.Equal(t, "CN=api.example.com,O=Example Corp,C=US", certificateOf(t, bundle, 0).Subject.Text)
	assert.Equal(t, "CN=Example Root CA,O=Example Trust,C=US", certificateOf(t, bundle, 1).Subject.Text)
	assert.Equal(t, 0, bundle.Blocks[0].Index)
	assert.Equal(t, 1, bundle.Blocks[1].Index)
}

func TestACertificateOfOpenSSLsTrustedFormatIsReadWithoutWhatItIsTrustedFor(t *testing.T) {
	der := firstPEMBlock(t, fixture(t, "root-ec.pem")).Bytes
	trust := derSequence(derSequence(derOID("1.3.6.1.5.5.7.3.1")))
	bundle := Parse(pemText("TRUSTED CERTIFICATE", concat(der, trust)))
	require.Len(t, bundle.Blocks, 1)
	assert.Equal(t, "TRUSTED CERTIFICATE", bundle.Blocks[0].Label)
	assert.Equal(t, "CN=Example Root CA,O=Example Trust,C=US", certificateOf(t, bundle, 0).Subject.Text)
	assert.Equal(t, "CERTIFICATE", firstPEMBlock(t, []byte(bundle.Blocks[0].PEM)).Type, "what is exported is a certificate")
}

func TestInspectDescribesEachSourceAndKeepsItsKey(t *testing.T) {
	results := Inspect([]Source{{Key: "ca.crt", Data: fixture(t, "root-ec.pem")}, {Key: "tls.crt", Data: fixture(t, "chain-leaf-first.pem")}, {Key: "empty", Data: nil}})
	require.Len(t, results, 3)
	assert.Equal(t, "ca.crt", results[0].Key)
	assert.Equal(t, len(fixture(t, "root-ec.pem")), results[0].Size)
	assert.Len(t, results[1].Bundle.Blocks, 2)
	assert.Empty(t, results[2].Bundle.Blocks)
	assert.Nil(t, results[2].Bundle.Chain)
	assert.Equal(t, "[]", jsonOf(t, results[2].Bundle.Blocks), "no block is a list and not null")
}

func TestTheModelIsOneJSONDocumentWhoseNamesTheUIReads(t *testing.T) {
	out := jsonOf(t, parseFixture(t, "leaf-ec.pem"))
	for _, member := range []string{`"blocks"`, `"chain"`, `"kind":"certificate"`, `"signatureAlgorithm"`, `"notBefore"`, `"notAfter"`, `"fingerprints"`, `"sha256"`, `"extensions"`, `"names"`, `"selfSigned"`, `"order":"single"`} {
		assert.Contains(t, out, member)
	}
	assert.NotContains(t, out, "null", "an absent member is absent, never null")
}

// pemDecode is the DER of the first block of a text and what follows it.
func pemDecode(text []byte) ([]byte, []byte) {
	block, rest := pem.Decode(text)
	if block == nil {
		return nil, rest
	}
	return block.Bytes, rest
}

func TestBlockOrderIsKept(t *testing.T) {
	bundle := parseFixture(t, "chain-scrambled.pem")
	subjects := []string{}
	for i := range bundle.Blocks {
		subjects = append(subjects, valueOf(certificateOf(t, bundle, i).Subject, "CN"))
	}
	assert.Equal(t, []string{"Example Issuing CA 1", "api.example.com", "Example Root CA"}, subjects)
}
