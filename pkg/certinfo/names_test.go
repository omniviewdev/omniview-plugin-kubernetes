package certinfo

import (
	"crypto/x509/pkix"
	"encoding/asn1"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestRFC4514EscapesAsTheRFCSays(t *testing.T) {
	for in, out := range map[string]string{
		"plain":   "plain",
		"a,b":     `a\,b`,
		"a+b":     `a\+b`,
		`a"b`:     `a\"b`,
		`a\b`:     `a\\b`,
		"a<b>c":   `a\<b\>c`,
		"a;b":     `a\;b`,
		" lead":   `\ lead`,
		"trail ":  `trail\ `,
		"#hash":   `\#hash`,
		"mid#dle": "mid#dle",
		"a b":     "a b",
		"a=b":     "a=b",
		"":        "",
	} {
		assert.Equal(t, out, escapeRFC4514(in), in)
	}
}

func TestNamesKeepTheOrderOfTheCertificateAndWriteRFC4514WithTheMostSpecificFirst(t *testing.T) {
	root := newAuthority(t, "Names Root", nil)
	cert, _ := root.issue(t, pkix.Name{
		Country: []string{"US"}, Province: []string{"California"}, Locality: []string{"San Francisco"},
		Organization: []string{"Example, Inc."}, OrganizationalUnit: []string{"Platform", "Security"},
		CommonName: "shop.example.com", SerialNumber: "12345",
	}, "names", nil)
	bundle := Parse(pemText("CERTIFICATE", cert.Raw))
	subject := certificateOf(t, bundle, 0).Subject

	types := make([]string, len(subject.Attributes))
	for i, attribute := range subject.Attributes {
		types[i] = attribute.Type
	}
	// Go writes the attributes of a pkix.Name in its own order; what matters is that the page has them in the order the certificate holds them and that the text is that order reversed.
	require.Contains(t, types, "CN")
	assert.Equal(t, "Common Name", attributeLabel(subject, "CN"))
	assert.Equal(t, "Country", attributeLabel(subject, "C"))
	assert.Equal(t, "Serial Number", attributeLabel(subject, "serialNumber"))
	assert.Contains(t, subject.Text, `O=Example\, Inc.`, "the comma of a value is escaped")
	assert.Contains(t, subject.Text, "CN=shop.example.com")

	// The text is the attributes reversed, joined by commas (an RDN with several values, joined by +, is one unit).
	forward := certificateOf(t, bundle, 0).Subject.Attributes
	assert.Equal(t, forward[len(forward)-1].Type, firstTypeOf(subject.Text))
}

func attributeLabel(name Name, short string) string {
	for _, attribute := range name.Attributes {
		if attribute.Type == short {
			return attribute.Label
		}
	}
	return ""
}

func firstTypeOf(text string) string {
	for i, c := range text {
		if c == '=' {
			return text[:i]
		}
	}
	return ""
}

func TestUnusualNamesAreDrawnAsTheyAre(t *testing.T) {
	root := newAuthority(t, "Odd Names Root", nil)
	cert, _ := root.issue(t, pkix.Name{
		CommonName: "www.paypal.com\x00.evil.example",
		ExtraNames: []pkix.AttributeTypeAndValue{
			{Type: asn1.ObjectIdentifier{1, 2, 3, 4, 5}, Value: "an attribute with no name"},
			{Type: asn1.ObjectIdentifier{2, 5, 4, 10}, Value: "evil\u202Egnp.exe"},
			{Type: asn1.ObjectIdentifier{2, 5, 4, 11}, Value: asn1.RawValue{Class: asn1.ClassUniversal, Tag: asn1.TagT61String, Bytes: []byte{'Z', 0xfc, 'r', 'i', 'c', 'h'}}},
			{Type: asn1.ObjectIdentifier{2, 5, 4, 7}, Value: asn1.RawValue{Class: asn1.ClassUniversal, Tag: asn1.TagBMPString, Bytes: []byte{0, 'B', 0x4e, 0x2c}}},
			{Type: asn1.ObjectIdentifier{1, 2, 3, 4, 6}, Value: asn1.RawValue{Class: asn1.ClassUniversal, Tag: asn1.TagInteger, Bytes: []byte{0x05}}},
		},
	}, "odd names", nil)
	subject := certificateOf(t, Parse(pemText("CERTIFICATE", cert.Raw)), 0).Subject
	values := map[string]string{}
	for _, attribute := range subject.Attributes {
		values[attribute.OID] = attribute.Value
	}
	assert.Equal(t, `www.paypal.com\x00.evil.example`, values["2.5.4.3"], "a NUL in a name is shown, not trusted to end it")
	assert.Equal(t, "an attribute with no name", values["1.2.3.4.5"])
	assert.Equal(t, `evil\u202Egnp.exe`, values["2.5.4.10"], "a character that reorders text is an escape")
	assert.Equal(t, "Zürich", values["2.5.4.11"])
	assert.Equal(t, "B\u4e2c", values["2.5.4.7"], "BMP is UTF-16")
	assert.Equal(t, "#020105", values["1.2.3.4.6"], "a value that is no string is its DER as hex, as RFC 4514 writes it")
	for _, attribute := range subject.Attributes {
		if attribute.OID == "1.2.3.4.5" {
			assert.Equal(t, "1.2.3.4.5", attribute.Type, "an attribute with no short name is its OID")
			assert.Equal(t, "1.2.3.4.5", attribute.Label)
		}
	}
}

func TestMultiValuedRDNsKeepTheirGroupInTheText(t *testing.T) {
	name := derSequence(
		derSet(derSequence(derOID("2.5.4.6"), der(0x13, []byte("US")))),
		derSet(
			derSequence(derOID("2.5.4.3"), derUTF8("alice")),
			derSequence(derOID("0.9.2342.19200300.100.1.1"), derUTF8("a1")),
		),
	)
	parsed, ok := parseName(name)
	require.True(t, ok)
	assert.Equal(t, "CN=alice+UID=a1,C=US", parsed.Text)
	require.Len(t, parsed.Attributes, 3)
	assert.Equal(t, "C", parsed.Attributes[0].Type)
	assert.Equal(t, "UID", parsed.Attributes[2].Type)
}

func TestNamesThatAreNotNamesAreNotRead(t *testing.T) {
	for name, raw := range map[string][]byte{
		"not a sequence":                   derSet(),
		"an RDN that is no set":            derSequence(derSequence()),
		"an empty set":                     derSequence(derSet()),
		"an attribute of three":            derSequence(derSet(derSequence(derOID("2.5.4.3"), derUTF8("a"), derUTF8("b")))),
		"an attribute with a non-OID type": derSequence(derSet(derSequence(derUTF8("x"), derUTF8("a")))),
		"trailing bytes":                   append(derSequence(), 0x00),
		"truncated":                        derSequence()[:1],
	} {
		_, ok := parseName(raw)
		assert.False(t, ok, name)
	}
}
