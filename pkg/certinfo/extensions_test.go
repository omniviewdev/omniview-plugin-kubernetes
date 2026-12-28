package certinfo

import (
	"encoding/binary"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func okExtension(t *testing.T, oid string, value []byte) Extension {
	t.Helper()
	ext := parseExtension(oid, false, value)
	require.Empty(t, ext.Error, "%s should parse: %s", oid, ext.Raw)
	return ext
}

func directoryName(common string) []byte {
	return ctxConstructed(4, derSequence(derSet(derSequence(derOID("2.5.4.3"), derUTF8(common)))))
}

func TestEveryKindOfGeneralName(t *testing.T) {
	ipv6 := []byte{0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1}
	value := derSequence(
		ctxConstructed(0, derOID("1.3.6.1.5.5.7.8.7"), ctxConstructed(0, derUTF8("_sip._tcp.example.com"))),
		ctxConstructed(0, derOID("1.2.3.4"), ctxConstructed(0, derOctets([]byte{1, 2}))),
		ctxPrimitive(1, []byte("ops@example.com")),
		ctxPrimitive(2, []byte("example.com")),
		ctxConstructed(3, derUTF8("x400 address")),
		directoryName("Directory Name"),
		ctxConstructed(5, derUTF8("edi party")),
		ctxPrimitive(6, []byte("https://example.com/path")),
		ctxPrimitive(7, []byte{192, 0, 2, 1}),
		ctxPrimitive(7, ipv6),
		ctxPrimitive(7, []byte{1, 2, 3}), // an address of no length that exists
		ctxPrimitive(8, derOIDContent("1.2.3.4.5")),
	)
	ext := okExtension(t, oidSubjectAltName, value)
	assert.Equal(t, []GeneralName{
		{Type: NameOther, Value: "_sip._tcp.example.com", OID: "1.3.6.1.5.5.7.8.7", Label: "SRV Name"},
		{Type: NameOther, Value: "#0402" + "0102", OID: "1.2.3.4"},
		{Type: NameEmail, Value: "ops@example.com"},
		{Type: NameDNS, Value: "example.com"},
		{Type: NameX400, Value: "0C0C" + "783430302061646472657373"},
		{Type: NameDirectory, Value: "CN=Directory Name"},
		{Type: NameEDIParty, Value: "0C09" + "656469207061727479"},
		{Type: NameURI, Value: "https://example.com/path"},
		{Type: NameIP, Value: "192.0.2.1"},
		{Type: NameIP, Value: "2001:db8::1"},
		{Type: NameIP, Value: "010203"},
		{Type: NameRegistered, Value: "1.2.3.4.5"},
	}, ext.Names)
	assert.Equal(t, "Subject Alternative Name", ext.Name)

	// The same names, said of an issuer.
	assert.Equal(t, ExtIssuerAltName, okExtension(t, oidIssuerAltName, derSequence(ctxPrimitive(2, []byte("issuer.example.com")))).Kind)
}

func TestANameThatIsNotAGeneralNameIsAnError(t *testing.T) {
	for name, value := range map[string][]byte{
		"a name of no context class":  derSequence(derUTF8("x")),
		"a tag that is none":          derSequence(ctxPrimitive(9, []byte("x"))),
		"a constructed email":         derSequence(ctxConstructed(1, derUTF8("x"))),
		"a directory that is no name": derSequence(ctxConstructed(4, derUTF8("x"))),
		"an other name of one part":   derSequence(ctxConstructed(0, derOID("1.2.3"))),
		"a registered id that is bad": derSequence(ctxPrimitive(8, []byte{0x2a, 0x86})),
		"trailing bytes":              append(derSequence(ctxPrimitive(2, []byte("x"))), 0x00),
		"not a sequence":              ctxPrimitive(2, []byte("x")),
	} {
		assert.NotEmpty(t, parseExtension(oidSubjectAltName, false, value).Error, name)
	}
}

func TestIPAddressesAndRanges(t *testing.T) {
	for in, want := range map[string]string{
		"c0000201":         "192.0.2.1",
		"c0000201ff00ff00": "", // an address and a mask that is not a mask
		"c000020100000000": "192.0.2.1/0",
		"0a000000ff000000": "10.0.0.0/8",
		"c0a80000ffff0000": "192.168.0.0/16",
		"00000000":         "0.0.0.0",
		"20010db8000000000000000000000000ffffffffffff00000000000000000000": "2001:db8::/48",
	} {
		raw := make([]byte, len(in)/2)
		for i := range raw {
			raw[i] = (hexNibble(in[2*i]) << 4) | hexNibble(in[2*i+1])
		}
		got, ok := ipText(raw)
		if want == "" {
			assert.False(t, ok, in)
			continue
		}
		require.True(t, ok, in)
		assert.Equal(t, want, got, in)
	}
	_, ok := ipText([]byte{1, 2, 3})
	assert.False(t, ok)
}

func hexNibble(c byte) byte {
	if c >= 'a' {
		return c - 'a' + 10
	}
	return c - '0'
}

func TestKeyUsageNamesEveryBit(t *testing.T) {
	all := []string{"Digital Signature", "Non-Repudiation", "Key Encipherment", "Data Encipherment", "Key Agreement", "Certificate Signing", "CRL Signing", "Encipher Only", "Decipher Only"}
	// Nine bits: the second octet holds one, and seven bits of it are unused.
	assert.Equal(t, all, okExtension(t, oidKeyUsage, derBits(7, []byte{0xff, 0x80})).Usages)
	assert.Equal(t, []string{"Digital Signature", "Key Encipherment"}, okExtension(t, oidKeyUsage, derBits(5, []byte{0xa0})).Usages)
	assert.Equal(t, []string{"Decipher Only"}, okExtension(t, oidKeyUsage, derBits(7, []byte{0x00, 0x80})).Usages)
	assert.Equal(t, []string{}, okExtension(t, oidKeyUsage, derBits(0, []byte{0x00})).Usages, "no bit set is a list and not null")
	assert.NotEmpty(t, parseExtension(oidKeyUsage, true, derBits(9, []byte{0x00})).Error)
	assert.NotEmpty(t, parseExtension(oidKeyUsage, true, derOctets([]byte{1})).Error)

	assert.Equal(t, []string{"SSL Client", "SSL CA"}, okExtension(t, oidNetscapeCertType, derBits(2, []byte{0b10000100})).Usages)
}

func TestExtendedKeyUsageNamesWhatItKnowsAndNothingElse(t *testing.T) {
	ext := okExtension(t, oidExtendedKeyUsage, derSequence(derOID("1.3.6.1.5.5.7.3.9"), derOID("2.5.29.37.0"), derOID("1.3.6.1.4.1.311.20.2.2"), derOID("1.2.3.4"), derOID("2.25.329800735698586629295641978511506172918")))
	assert.Equal(t, []NamedOID{
		{OID: "1.3.6.1.5.5.7.3.9", Name: "OCSP Signing"},
		{OID: "2.5.29.37.0", Name: "Any Extended Key Usage"},
		{OID: "1.3.6.1.4.1.311.20.2.2", Name: "Microsoft Smart Card Logon"},
		{OID: "1.2.3.4"},
		{OID: "2.25.329800735698586629295641978511506172918"},
	}, ext.Purposes)
	assert.Equal(t, []NamedOID{}, okExtension(t, oidExtendedKeyUsage, derSequence()).Purposes)
	assert.NotEmpty(t, parseExtension(oidExtendedKeyUsage, false, derSequence(derInt(1))).Error)
}

func TestBasicConstraintsKeepsAnAbsentPathLengthApartFromZero(t *testing.T) {
	absent := okExtension(t, oidBasicConstraints, derSequence(derBool(true)))
	require.NotNil(t, absent.CA)
	assert.True(t, *absent.CA)
	assert.Nil(t, absent.PathLen)

	zero := okExtension(t, oidBasicConstraints, derSequence(derBool(true), derInt(0)))
	require.NotNil(t, zero.PathLen)
	assert.Equal(t, 0, *zero.PathLen)

	three := okExtension(t, oidBasicConstraints, derSequence(derBool(true), derInt(3)))
	assert.Equal(t, 3, *three.PathLen)

	// An empty sequence says it is not an authority (the default), and a length with no boolean is read too.
	empty := okExtension(t, oidBasicConstraints, derSequence())
	assert.False(t, *empty.CA)
	onlyLength := okExtension(t, oidBasicConstraints, derSequence(derInt(2)))
	assert.False(t, *onlyLength.CA)
	assert.Equal(t, 2, *onlyLength.PathLen)

	assert.NotEmpty(t, parseExtension(oidBasicConstraints, true, derSequence(derBool(true), derInt(1), derInt(2))).Error)
}

func TestKeyIdentifiers(t *testing.T) {
	assert.Equal(t, "0102FF", okExtension(t, oidSubjectKeyID, derOctets([]byte{1, 2, 0xff})).KeyID)

	aki := okExtension(t, oidAuthorityKeyID, derSequence(
		ctxPrimitive(0, []byte{0xaa, 0xbb}),
		ctxConstructed(1, directoryName("Issuing Authority")),
		ctxPrimitive(2, []byte{0x00, 0x7f, 0x01}),
	))
	assert.Equal(t, "AABB", aki.KeyID)
	assert.Equal(t, []GeneralName{{Type: NameDirectory, Value: "CN=Issuing Authority"}}, aki.AuthorityIssuer)
	assert.Equal(t, "7F01", aki.AuthoritySerial, "the serial without its sign octet")

	assert.Equal(t, "AABB", okExtension(t, oidAuthorityKeyID, derSequence(ctxPrimitive(0, []byte{0xaa, 0xbb}))).KeyID)
	assert.NotEmpty(t, parseExtension(oidAuthorityKeyID, false, derSequence(ctxPrimitive(5, []byte{1}))).Error)
}

func TestCRLDistributionPoints(t *testing.T) {
	value := derSequence(
		derSequence(ctxConstructed(0, ctxConstructed(0, ctxPrimitive(6, []byte("http://crl.example.com/a.crl")), ctxPrimitive(6, []byte("ldap://crl.example.com/a")))), ctxPrimitive(1, []byte{0x00, 0x62}), ctxConstructed(2, directoryName("CRL Issuer"))),
		derSequence(ctxConstructed(0, ctxConstructed(1, derSet(derSequence(derOID("2.5.4.3"), derUTF8("relative")))))),
		derSequence(ctxConstructed(2, directoryName("Only An Issuer"))),
	)
	points := okExtension(t, oidCRLDistributionPoints, value).Points
	require.Len(t, points, 3)
	assert.Equal(t, []GeneralName{{Type: NameURI, Value: "http://crl.example.com/a.crl"}, {Type: NameURI, Value: "ldap://crl.example.com/a"}}, points[0].Names)
	assert.Equal(t, []string{"keyCompromise", "cACompromise", "certificateHold"}, points[0].Reasons)
	assert.Equal(t, []GeneralName{{Type: NameDirectory, Value: "CN=CRL Issuer"}}, points[0].Issuer)
	assert.Empty(t, points[1].Names, "a name relative to the CRL issuer says nothing a page can use")
	assert.Equal(t, []GeneralName{{Type: NameDirectory, Value: "CN=Only An Issuer"}}, points[2].Issuer)

	// The freshest CRL has the same structure and is read the same way.
	assert.Equal(t, ExtCRLDistributionPoints, okExtension(t, oidFreshestCRL, value).Kind)
	assert.Equal(t, "Freshest CRL", okExtension(t, oidFreshestCRL, value).Name)
}

func TestAccessDescriptionsOfIssuingAndOfSubjectInformation(t *testing.T) {
	value := derSequence(
		derSequence(derOID("1.3.6.1.5.5.7.48.1"), ctxPrimitive(6, []byte("http://ocsp.example.com"))),
		derSequence(derOID("1.3.6.1.5.5.7.48.2"), ctxPrimitive(6, []byte("http://example.com/ca.crt"))),
		derSequence(derOID("1.3.6.1.5.5.7.48.5"), ctxPrimitive(6, []byte("rsync://example.com/repo/"))),
		derSequence(derOID("1.2.3.4"), ctxPrimitive(2, []byte("example.com"))),
	)
	for _, oid := range []string{oidAuthorityInfoAccess, oidSubjectInfoAccess} {
		access := okExtension(t, oid, value).Access
		require.Len(t, access, 4)
		assert.Equal(t, NamedOID{OID: "1.3.6.1.5.5.7.48.1", Name: "OCSP"}, access[0].Method)
		assert.Equal(t, "CA Issuers", access[1].Method.Name)
		assert.Equal(t, "CA Repository", access[2].Method.Name)
		assert.Equal(t, NamedOID{OID: "1.2.3.4"}, access[3].Method)
		assert.Equal(t, GeneralName{Type: NameDNS, Value: "example.com"}, access[3].Location)
	}
	assert.Equal(t, ExtSubjectInfoAccess, okExtension(t, oidSubjectInfoAccess, value).Kind)
}

func TestCertificatePoliciesWithEveryKindOfQualifier(t *testing.T) {
	value := derSequence(
		derSequence(derOID("2.5.29.32.0")),
		derSequence(derOID("2.23.140.1.1"), derSequence(
			derSequence(derOID(oidQualifierCPS), derIA5("https://cps.example.com/")),
			derSequence(derOID(oidQualifierNotice), derSequence(derSequence(derUTF8("An Org"), derSequence(derInt(1))), derUTF8("Explicit notice text"))),
			derSequence(derOID(oidQualifierNotice), derSequence(derSequence(derUTF8("An Org"), derSequence(derInt(1))))),
			derSequence(derOID("1.2.3.4"), derInt(7)),
		)),
		derSequence(derOID("2.25.329800735698586629295641978511506172918")),
	)
	policies := okExtension(t, oidCertificatePolicies, value).Policies
	require.Len(t, policies, 3)
	assert.Equal(t, Policy{OID: "2.5.29.32.0", Name: "Any Policy"}, policies[0])
	assert.Equal(t, "Extended Validation (CA/Browser Forum)", policies[1].Name)
	assert.Equal(t, []Qualifier{
		{Kind: "cps", Value: "https://cps.example.com/"},
		{Kind: "notice", Value: "Explicit notice text"},
		{Kind: "notice", Value: ""},
		{Kind: "1.2.3.4", Value: "#020107"},
	}, policies[1].Qualifiers)
	assert.Equal(t, "2.25.329800735698586629295641978511506172918", policies[2].OID)
	assert.Empty(t, policies[2].Name)

	assert.NotEmpty(t, parseExtension(oidCertificatePolicies, false, derSequence(derSequence(derInt(1)))).Error)
	assert.NotEmpty(t, parseExtension(oidCertificatePolicies, false, derSequence(derSequence(derOID("1.2"), derInt(1)))).Error, "qualifiers are a sequence")
}

func TestNameConstraintsPermittedAndExcluded(t *testing.T) {
	subtree := func(name []byte) []byte { return derSequence(name) }
	value := derSequence(
		ctxConstructed(0, subtree(ctxPrimitive(2, []byte(".example.com"))), subtree(ctxPrimitive(7, []byte{10, 0, 0, 0, 255, 0, 0, 0})), derSequence(ctxPrimitive(1, []byte("example.org")), ctxPrimitive(0, []byte{0}), ctxPrimitive(1, []byte{5}))),
		ctxConstructed(1, subtree(ctxPrimitive(6, []byte("bad.example.com")))),
	)
	ext := okExtension(t, oidNameConstraints, value)
	assert.Equal(t, []GeneralName{{Type: NameDNS, Value: ".example.com"}, {Type: NameIP, Value: "10.0.0.0/8"}, {Type: NameEmail, Value: "example.org"}}, ext.Permitted)
	assert.Equal(t, []GeneralName{{Type: NameURI, Value: "bad.example.com"}}, ext.Excluded)

	onlyExcluded := okExtension(t, oidNameConstraints, derSequence(ctxConstructed(1, subtree(ctxPrimitive(2, []byte("x.example"))))))
	assert.Empty(t, onlyExcluded.Permitted)
	assert.Len(t, onlyExcluded.Excluded, 1)
	assert.NotEmpty(t, parseExtension(oidNameConstraints, true, derSequence(ctxConstructed(2, subtree(ctxPrimitive(2, []byte("x")))))).Error)
	assert.NotEmpty(t, parseExtension(oidNameConstraints, true, derSequence(ctxConstructed(0, derSequence()))).Error, "a subtree has a base")
}

func TestPolicyConstraintsInhibitAnyPolicyAndPolicyMappings(t *testing.T) {
	constraints := okExtension(t, oidPolicyConstraints, derSequence(ctxPrimitive(0, []byte{2}), ctxPrimitive(1, []byte{0})))
	require.NotNil(t, constraints.RequireExplicitPolicy)
	require.NotNil(t, constraints.InhibitPolicyMapping)
	assert.Equal(t, 2, *constraints.RequireExplicitPolicy)
	assert.Equal(t, 0, *constraints.InhibitPolicyMapping)
	assert.Nil(t, okExtension(t, oidPolicyConstraints, derSequence(ctxPrimitive(1, []byte{4}))).RequireExplicitPolicy)

	skip := okExtension(t, oidInhibitAnyPolicy, derInt(3))
	require.NotNil(t, skip.SkipCerts)
	assert.Equal(t, 3, *skip.SkipCerts)

	mappings := okExtension(t, oidPolicyMappings, derSequence(derSequence(derOID("2.23.140.1.2.1"), derOID("1.2.3.4")))).Mappings
	assert.Equal(t, []PolicyMapping{{Issuer: NamedOID{OID: "2.23.140.1.2.1", Name: "Domain Validated (CA/Browser Forum)"}, Subject: NamedOID{OID: "1.2.3.4"}}}, mappings)
}

func TestTLSFeaturesPoisonAndTheExtensionsThatCarryNothing(t *testing.T) {
	assert.Equal(t, []string{"status_request (OCSP Must-Staple)", "status_request_v2", "feature 99"}, okExtension(t, oidTLSFeature, derSequence(derInt(5), derInt(17), derInt(99))).Features)
	assert.Equal(t, ExtPrecertificatePoison, okExtension(t, oidPrecertPoison, derNull()).Kind)
	assert.Equal(t, ExtOCSPNoCheck, okExtension(t, oidOCSPNoCheck, derNull()).Kind)
	assert.NotEmpty(t, parseExtension(oidPrecertPoison, true, derOctets([]byte{1})).Error)
	assert.Equal(t, "an old comment", okExtension(t, oidNetscapeComment, derIA5("an old comment")).Text)
}

// sct builds one SerializedSCT: a version, the log's id, a time, extensions, and a signature of a hash and a signature algorithm.
func sct(version byte, logID byte, timestamp uint64, extensions []byte, hash, signature byte) []byte {
	entry := []byte{version}
	entry = append(entry, make([]byte, 32)...)
	for i := 1; i < 33; i++ {
		entry[i] = logID
	}
	entry = binary.BigEndian.AppendUint64(entry, timestamp)
	entry = binary.BigEndian.AppendUint16(entry, uint16(len(extensions)))
	entry = append(entry, extensions...)
	entry = append(entry, hash, signature, 0, 4, 1, 2, 3, 4)
	return entry
}

func sctValue(entries ...[]byte) []byte {
	var list []byte
	for _, entry := range entries {
		list = binary.BigEndian.AppendUint16(list, uint16(len(entry)))
		list = append(list, entry...)
	}
	return derOctets(append(binary.BigEndian.AppendUint16(nil, uint16(len(list))), list...))
}

func TestSignedCertificateTimestamps(t *testing.T) {
	scts := okExtension(t, oidSCTList, sctValue(
		sct(0, 0xaa, 1_700_000_000_000, nil, 4, 3),
		sct(0, 0xbb, 1_700_000_001_000, []byte{9, 9, 9}, 4, 1),
		sct(0, 0xcc, 5, nil, 99, 99),
	)).SCTs
	require.Len(t, scts, 3)
	assert.Equal(t, SCT{Version: 1, LogID: strings.Repeat("AA", 32), Timestamp: 1_700_000_000_000, Hash: "SHA-256", Signature: "ECDSA"}, scts[0])
	assert.Equal(t, "RSA", scts[1].Signature)
	assert.Equal(t, int64(1_700_000_001_000), scts[1].Timestamp, "extensions are stepped over")
	assert.Empty(t, scts[2].Hash, "an algorithm nobody named is not named")
	assert.Equal(t, []SCT{}, okExtension(t, oidSCTList, sctValue()).SCTs)

	for name, value := range map[string][]byte{
		"a length that is not the list's": derOctets([]byte{0x00, 0x09, 0x00}),
		"a list of one octet":             derOctets([]byte{0x00}),
		"an entry that is cut":            derOctets([]byte{0x00, 0x04, 0x00, 0x09, 0x01, 0x02}),
		"an entry too short to be one":    sctValue([]byte{0, 1, 2}),
		"extensions that run past it":     sctValue(append(sct(0, 1, 1, nil, 4, 3)[:41], 0xff, 0xff, 1, 2)),
		"not an octet string":             derSequence(),
	} {
		assert.NotEmpty(t, parseExtension(oidSCTList, false, value).Error, name)
	}
}

func TestAnExtensionNobodyKnowsKeepsItsValueUpToTheLimitAndSaysHowLongItIs(t *testing.T) {
	long := make([]byte, maxRawExtensionBytes+500)
	for i := range long {
		long[i] = byte(i)
	}
	ext := parseExtension("1.2.3.4.5", true, long)
	assert.Equal(t, ExtUnknown, ext.Kind)
	assert.Len(t, ext.Raw, 2*maxRawExtensionBytes)
	assert.Equal(t, len(long), ext.RawSize)
	assert.True(t, ext.Critical)
	assert.Empty(t, ext.Error, "an extension nobody knows is not an error")
	assert.Empty(t, ext.Name)

	short := parseExtension("2.25.329800735698586629295641978511506172918", false, []byte{1, 2})
	assert.Equal(t, "0102", short.Raw)
}

func TestTheNamesOfAnExtensionAreCappedAndTheRestAreCounted(t *testing.T) {
	var names [][]byte
	for i := 0; i < maxNamesInExtension+3; i++ {
		names = append(names, ctxPrimitive(2, []byte("h.example.com")))
	}
	ext := okExtension(t, oidSubjectAltName, derSequence(names...))
	assert.Len(t, ext.Names, maxNamesInExtension)
	assert.Equal(t, 3, ext.Omitted)
}

func TestTheListsOfAnExtensionAreCapped(t *testing.T) {
	var policies, access, mappings, points [][]byte
	for i := 0; i < maxPoliciesInExtension+2; i++ {
		policies = append(policies, derSequence(derOID("1.2.3.4")))
	}
	for i := 0; i < maxLocationsInExtension+2; i++ {
		access = append(access, derSequence(derOID("1.3.6.1.5.5.7.48.1"), ctxPrimitive(6, []byte("http://o"))))
	}
	for i := 0; i < maxMappingsInExtension+2; i++ {
		mappings = append(mappings, derSequence(derOID("1.2.3"), derOID("1.2.4")))
	}
	for i := 0; i < maxPointsInExtension+2; i++ {
		points = append(points, derSequence(ctxConstructed(0, ctxConstructed(0, ctxPrimitive(6, []byte("http://c"))))))
	}
	assert.Len(t, okExtension(t, oidCertificatePolicies, derSequence(policies...)).Policies, maxPoliciesInExtension)
	assert.Len(t, okExtension(t, oidAuthorityInfoAccess, derSequence(access...)).Access, maxLocationsInExtension)
	assert.Len(t, okExtension(t, oidPolicyMappings, derSequence(mappings...)).Mappings, maxMappingsInExtension)
	assert.Len(t, okExtension(t, oidCRLDistributionPoints, derSequence(points...)).Points, maxPointsInExtension)

	var entries [][]byte
	for i := 0; i < maxSCTsInExtension+2; i++ {
		entries = append(entries, sct(0, byte(i), uint64(i), nil, 4, 3))
	}
	assert.Len(t, okExtension(t, oidSCTList, sctValue(entries...)).SCTs, maxSCTsInExtension)

	var subtrees [][]byte
	for i := 0; i < maxSubtreesInConstraints+2; i++ {
		subtrees = append(subtrees, derSequence(ctxPrimitive(2, []byte("x.example"))))
	}
	assert.Len(t, okExtension(t, oidNameConstraints, derSequence(ctxConstructed(0, subtrees...))).Permitted, maxSubtreesInConstraints)
}
