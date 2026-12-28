package certinfo

import (
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestNothingIsFoundInWhatHoldsNothing(t *testing.T) {
	noise := make([]byte, 200)
	_, err := rand.Read(noise)
	require.NoError(t, err)
	noise[0] = 0x7f // not a DER sequence

	for name, input := range map[string][]byte{
		"nil":                   nil,
		"empty":                 {},
		"whitespace":            []byte(" \n\t\r\n"),
		"text":                  []byte("hello, this is not a certificate and it is longer than a short word is"),
		"binary noise":          noise,
		"a short base64 word":   []byte("aGVsbG8="),
		"a long base64 of text": []byte(base64.StdEncoding.EncodeToString([]byte(strings.Repeat("this is text and not a certificate. ", 4)))),
		"a bare DER header":     {0x30},
		"a DER that is cut":     {0x30, 0x82, 0x01, 0x00, 0x01},
		"a DER of bad length":   {0x30, 0x05, 0x01},
	} {
		bundle := Parse(input)
		assert.Empty(t, bundle.Blocks, name)
		assert.NotNil(t, bundle.Blocks, "%s: no block is an empty list", name)
		assert.Nil(t, bundle.Chain, name)
		assert.Zero(t, bundle.Skipped, name)
		assert.Empty(t, bundle.Notes, name)
	}
}

func TestADamagedBlockIsToldAndTheRestIsStillRead(t *testing.T) {
	leaf := string(fixture(t, "leaf-ec.pem"))
	root := string(fixture(t, "root-ec.pem"))

	truncated := leaf[:strings.Index(leaf, "-----END")]
	corrupt := strings.Replace(leaf, "MII", "M!I", 1)
	for name, tc := range map[string]struct {
		text    string
		blocks  int
		skipped int
	}{
		"a block that never ends":                      {truncated, 0, 1},
		"a block that never ends, after a good one":    {root + truncated, 1, 1},
		"a block whose base64 is damaged":              {corrupt, 0, 1},
		"a damaged block before a good one":            {corrupt + root, 1, 1},
		"two damaged blocks":                           {truncated + corrupt, 0, 2},
		"a block that is indented, as YAML leaves one": {"    " + strings.ReplaceAll(strings.TrimSpace(leaf), "\n", "\n    "), 0, 1},
	} {
		bundle := Parse([]byte(tc.text))
		assert.Len(t, bundle.Blocks, tc.blocks, name)
		assert.Equal(t, tc.skipped, bundle.Skipped, name)
	}
}

func TestABlockWhoseBodyIsNotWhatItsLabelSaysIsInvalidInFixedWords(t *testing.T) {
	junk := []byte("this is not asn.1 at all, it is words")
	for label, want := range map[string]string{
		"CERTIFICATE":             errCertificate,
		"X509 CERTIFICATE":        errCertificate,
		"TRUSTED CERTIFICATE":     errCertificate,
		"CERTIFICATE REQUEST":     errRequest,
		"NEW CERTIFICATE REQUEST": errRequest,
		"PUBLIC KEY":              errPublicKey,
		"RSA PUBLIC KEY":          errPublicKey,
	} {
		bundle := Parse(pemText(label, junk))
		require.Len(t, bundle.Blocks, 1, label)
		block := bundle.Blocks[0]
		assert.Equal(t, KindInvalid, block.Kind, label)
		assert.Equal(t, want, block.Error, label)
		assert.Equal(t, label, block.Label, label)
		assert.Equal(t, EncodingPEM, block.Encoding, label)
		assert.Equal(t, len(junk), block.Size, label)
		assert.Nil(t, block.Certificate, label)
		assert.Empty(t, block.PEM, label)
		assert.Nil(t, bundle.Chain, label)
	}
}

func TestWhyACertificateDidNotParseIsToldInFixedWords(t *testing.T) {
	for _, tc := range []struct {
		err  string
		want string
	}{
		{"x509: unsupported elliptic curve", "The certificate's public key uses an elliptic curve that is not supported"},
		{`x509: certificate contains duplicate extension with OID "1.2.3"`, "The certificate lists the same extension twice"},
		{"x509: negative serial number", "The certificate's serial number is negative"},
		{"x509: trailing data", "The certificate is followed by more data than it is"},
		{"x509: unknown public key algorithm", "The certificate uses an algorithm that is not supported"},
		{"asn1: structure error: tags don't match", errCertificate},
		{`x509: cannot parse URI "secret-looking-text": parse error`, errCertificate},
	} {
		assert.Equal(t, tc.want, certificateError(errors.New(tc.err)), tc.err)
	}
}

func TestACertificateWithDataAfterItIsToldSo(t *testing.T) {
	der := firstPEMBlock(t, fixture(t, "leaf-ec.pem")).Bytes
	bundle := Parse(pemText("CERTIFICATE", append(append([]byte{}, der...), 0xde, 0xad, 0xbe, 0xef)))
	require.Len(t, bundle.Blocks, 1)
	assert.Equal(t, KindInvalid, bundle.Blocks[0].Kind)
	assert.Equal(t, "The certificate is followed by more data than it is", bundle.Blocks[0].Error)
}

func TestACertificateThatListsAnExtensionTwiceIsToldSo(t *testing.T) {
	// The standard library refuses to make one, so the second copy of an extension is added to a good certificate's own bytes (its signature no longer matches, which is not looked at when it is read).
	good := firstPEMBlock(t, fixture(t, "leaf-ec.pem")).Bytes
	reference, err := x509.ParseCertificate(good)
	require.NoError(t, err)
	first := reference.Extensions[0]
	copied := derSequence(derOID(first.Id.String()), derOctets(first.Value))
	bundle := Parse(pemText("CERTIFICATE", withExtraExtension(t, good, copied)))
	require.Len(t, bundle.Blocks, 1)
	assert.Equal(t, KindInvalid, bundle.Blocks[0].Kind)
	assert.Equal(t, "The certificate lists the same extension twice", bundle.Blocks[0].Error)
}

// withExtraExtension is a certificate with one extension more at the end of its list: the outer lengths are made again, and nothing else of it is changed.
func withExtraExtension(t testing.TB, certDER, extension []byte) []byte {
	t.Helper()
	outer, _, ok := readTLV(certDER)
	require.True(t, ok)
	parts, ok := sequence(outer)
	require.True(t, ok)
	tbs, ok := sequence(parts[0])
	require.True(t, ok)
	last := tbs[len(tbs)-1]
	require.True(t, last.is(classContext, 3), "the extensions are the last field of the signed part")
	list, ok := single(last.body)
	require.True(t, ok)
	extended := ctxConstructed(3, derSequence(list.body, extension))
	fields := make([][]byte, 0, len(tbs))
	for _, field := range tbs[:len(tbs)-1] {
		fields = append(fields, field.full)
	}
	fields = append(fields, extended)
	return derSequence(derSequence(fields...), parts[1].full, parts[2].full)
}

func TestAnExtensionThatIsNotWhatItsTypeSaysIsKeptAsItWasAndToldSo(t *testing.T) {
	garbage := []byte{0xde, 0xad, 0xbe, 0xef}
	for oid, kind := range map[string]string{
		oidSubjectAltName: ExtSubjectAltName, oidIssuerAltName: ExtIssuerAltName, oidKeyUsage: ExtKeyUsage, oidNetscapeCertType: ExtNetscapeCertType, oidExtendedKeyUsage: ExtExtendedKeyUsage,
		oidBasicConstraints: ExtBasicConstraints, oidSubjectKeyID: ExtSubjectKeyID, oidAuthorityKeyID: ExtAuthorityKeyID, oidCRLDistributionPoints: ExtCRLDistributionPoints,
		oidFreshestCRL: ExtCRLDistributionPoints, oidAuthorityInfoAccess: ExtAuthorityInfoAccess, oidSubjectInfoAccess: ExtSubjectInfoAccess,
		oidCertificatePolicies: ExtCertificatePolicies, oidSCTList: ExtSCTs, oidNameConstraints: ExtNameConstraints, oidPolicyConstraints: ExtPolicyConstraints,
		oidInhibitAnyPolicy: ExtInhibitAnyPolicy, oidPolicyMappings: ExtPolicyMappings, oidTLSFeature: ExtTLSFeature, oidPrecertPoison: ExtPrecertificatePoison,
		oidOCSPNoCheck: ExtOCSPNoCheck, oidNetscapeComment: ExtNetscapeComment,
	} {
		ext := parseExtension(oid, true, garbage)
		assert.Equal(t, kind, ext.Kind, oid)
		assert.Equal(t, "The value is not what its type says it is", ext.Error, oid)
		assert.Equal(t, "DEADBEEF", ext.Raw, "%s: what it holds is kept, so that a person can see it", oid)
		assert.Equal(t, 4, ext.RawSize, oid)
		assert.True(t, ext.Critical, "%s: and its flag is kept", oid)
		assert.Equal(t, Extension{OID: oid, Name: extensionNames[oid], Critical: true, Kind: kind, Error: ext.Error, Raw: "DEADBEEF", RawSize: 4}, ext, "%s: nothing else of it is made up", oid)
	}

	// The standard library checks the extensions of a certificate and the subject alternative name of a request, so the rest reach a page by way of a request.
	request, err := x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{
		Subject: pkix.Name{CommonName: "broken.example.com"},
		ExtraExtensions: []pkix.Extension{
			{Id: []int{2, 5, 29, 15}, Critical: true, Value: garbage},
			{Id: []int{2, 5, 29, 19}, Value: garbage},
			{Id: []int{1, 3, 6, 1, 4, 1, 11129, 2, 4, 2}, Value: garbage},
		},
	}, seededKey("broken request"))
	require.NoError(t, err)
	bundle := Parse(pemText("CERTIFICATE REQUEST", request))
	require.Len(t, bundle.Blocks, 1)
	require.Equal(t, KindRequest, bundle.Blocks[0].Kind, bundle.Blocks[0].Error)
	extensions := bundle.Blocks[0].Request.Extensions
	require.Len(t, extensions, 3)
	for _, ext := range extensions {
		assert.NotEmpty(t, ext.Error, ext.OID)
		assert.Equal(t, "DEADBEEF", ext.Raw, ext.OID)
	}
}

func TestTheGoodCertificatesAroundABadBlockAreStillChained(t *testing.T) {
	leaf := fixture(t, "leaf-ec.pem")
	intermediate := fixture(t, "intermediate-ec.pem")
	bundle := Parse(concat(leaf, pemText("CERTIFICATE", []byte("junk")), intermediate))
	require.Len(t, bundle.Blocks, 3)
	assert.Equal(t, []string{KindCertificate, KindInvalid, KindCertificate}, []string{bundle.Blocks[0].Kind, bundle.Blocks[1].Kind, bundle.Blocks[2].Kind})
	require.NotNil(t, bundle.Chain)
	assert.Equal(t, []int{0, 2}, bundle.Chain.Path, "the chain refers to blocks, and the bad one is not in it")
	assert.Equal(t, 2, *bundle.Chain.Links[0].Issuer)
}

func TestTheBlocksOfAValueAreDescribedUpToTheLimitAndTheRestAreCounted(t *testing.T) {
	root := newAuthority(t, "Limit Root", nil)
	text := concat(root.certPEM(), root.certPEM(), root.certPEM(), root.certPEM(), root.certPEM())
	bundle := readValue(text, 0, limits{blocks: 3, value: 1 << 20}).bundle
	assert.Len(t, bundle.Blocks, 3)
	assert.Equal(t, 2, bundle.Truncated)
	assert.Equal(t, 3, len(bundle.Chain.Links), "the chain is of what was described")

	// The same for DER certificates one after another.
	der := concat(root.der, root.der, root.der, root.der)
	bundle = readValue(der, 0, limits{blocks: 1, value: 1 << 20}).bundle
	assert.Len(t, bundle.Blocks, 1)
	assert.Equal(t, 3, bundle.Truncated)

	whole := readValue(text, 0, limits{blocks: 5, value: 1 << 20}).bundle
	assert.Len(t, whole.Blocks, 5)
	assert.Zero(t, whole.Truncated)
}

func TestAValueLargerThanTheLimitIsNotReadAndSaysSo(t *testing.T) {
	root := newAuthority(t, "Large Root", nil)
	text := root.certPEM()
	bundle := readValue(text, 0, limits{blocks: 10, value: len(text) - 1}).bundle
	assert.Empty(t, bundle.Blocks)
	assert.Equal(t, []string{NoteTooLarge}, bundle.Notes)
	assert.Len(t, readValue(text, 0, limits{blocks: 10, value: len(text)}).bundle.Blocks, 1, "a value of exactly the limit is read")
}

func TestAValueThatWasEncodedTwiceIsReadThroughTheOuterLayerAndSaysSo(t *testing.T) {
	leaf := fixture(t, "leaf-ec.pem")
	reference := certificateOf(t, Parse(leaf), 0)

	wrapped := []byte(base64.StdEncoding.EncodeToString(leaf))
	bundle := Parse(wrapped)
	require.Len(t, bundle.Blocks, 1)
	assert.Equal(t, reference, certificateOf(t, bundle, 0))
	assert.Equal(t, []string{NoteBase64PEM}, bundle.Notes)

	// Wrapped on lines, as `base64` writes it.
	var lines []string
	text := string(wrapped)
	for len(text) > 76 {
		lines = append(lines, text[:76])
		text = text[76:]
	}
	lines = append(lines, text)
	assert.Equal(t, []string{NoteBase64PEM}, Parse([]byte(strings.Join(lines, "\n")+"\n")).Notes)

	// DER with no armour, as base64.
	der := firstPEMBlock(t, leaf).Bytes
	bundle = Parse([]byte(base64.StdEncoding.EncodeToString(der)))
	require.Len(t, bundle.Blocks, 1)
	assert.Equal(t, []string{NoteBase64DER}, bundle.Notes)
	assert.Equal(t, EncodingDER, bundle.Blocks[0].Encoding)

	// One layer is the most that is read: base64 of base64 of PEM is text.
	twice := []byte(base64.StdEncoding.EncodeToString(wrapped))
	assert.Empty(t, Parse(twice).Blocks)
	assert.Empty(t, Parse(twice).Notes)
}

func TestDERIsReadWhateverItHolds(t *testing.T) {
	root := newAuthority(t, "DER Root", nil)
	_, leaf := root.issue(t, pkix.Name{CommonName: "der.example.com"}, "der", nil)

	// Several certificates, one after another.
	bundle := Parse(concat(leaf, root.der))
	require.Len(t, bundle.Blocks, 2)
	assert.Equal(t, EncodingDER, bundle.Blocks[0].Encoding)
	assert.Equal(t, []int{0, 1}, bundle.Chain.Path)

	// A request.
	request := mustRequest(t)
	bundle = Parse(request)
	require.Len(t, bundle.Blocks, 1)
	assert.Equal(t, KindRequest, bundle.Blocks[0].Kind)
	assert.Equal(t, EncodingDER, bundle.Blocks[0].Encoding)
	assert.True(t, bundle.Blocks[0].Request.SignatureValid)

	// A public key.
	spki, err := x509.MarshalPKIXPublicKey(seededKey("der key").Public())
	require.NoError(t, err)
	bundle = Parse(spki)
	require.Len(t, bundle.Blocks, 1)
	assert.Equal(t, KindPublicKey, bundle.Blocks[0].Kind)
	assert.Equal(t, "Ed25519", bundle.Blocks[0].PublicKey.Algorithm)
	assert.Equal(t, "PUBLIC KEY", firstPEMBlock(t, []byte(bundle.Blocks[0].PEM)).Type)

	// Private keys: identified, and not carried.
	for _, tc := range privateKeyCases(t) {
		block := firstPEMBlock(t, tc.text)
		if (block.Type != "PRIVATE KEY" && block.Type != "RSA PRIVATE KEY" && block.Type != "EC PRIVATE KEY") || tc.want.Encrypted || tc.wantError != "" {
			continue
		}
		parsed := Parse(block.Bytes)
		require.Len(t, parsed.Blocks, 1, tc.name)
		assert.Equal(t, KindPrivateKey, parsed.Blocks[0].Kind, tc.name)
		assert.Equal(t, EncodingDER, parsed.Blocks[0].Encoding, tc.name)
		assert.Equal(t, tc.want.Algorithm, parsed.Blocks[0].PrivateKey.Algorithm, tc.name)
		requireNoneOf(t, tc.name, jsonOf(t, parsed), tc.secrets...)
	}

	// One well-formed element that none of these reads is a block of no kind. A malformed one is none.
	other := Parse(derSequence(derInt(1), derUTF8("hello")))
	require.Len(t, other.Blocks, 1)
	assert.Equal(t, KindOther, other.Blocks[0].Kind)
	assert.Equal(t, EncodingDER, other.Blocks[0].Encoding)
	assert.Empty(t, Parse(append(derSequence(derInt(1)), 0x00)).Blocks, "bytes after it")
}

func TestNothingPanicsOnAnythingThatLooksLikeACertificateAndIsNot(t *testing.T) {
	// Every prefix of every fixture, and every fixture with one byte changed at each of a spread of places: a value can be anything a person pasted, and none of it may take the page down.
	var seeds [][]byte
	for _, name := range []string{"leaf-ec.pem", "leaf-ec.der", "request-rsa.pem", "public-key-ec.pem", "self-signed-rsa.pem", "real-github.pem"} {
		seeds = append(seeds, fixture(t, name))
	}
	for _, seed := range seeds {
		step := max(len(seed)/97, 1)
		for cut := 0; cut <= len(seed); cut += step {
			_ = Parse(seed[:cut])
		}
		for at := 0; at < len(seed); at += step {
			mutated := append([]byte{}, seed...)
			mutated[at] ^= 0xa5
			_ = Parse(mutated)
		}
	}
	for _, tc := range privateKeyCases(t) {
		for cut := 0; cut <= len(tc.text); cut += 7 {
			_ = Parse(tc.text[:cut])
		}
	}
}

func FuzzParse(f *testing.F) {
	for _, name := range []string{"leaf-ec.pem", "leaf-ec.der", "request-rsa.pem", "public-key-ec.pem", "self-signed-rsa.pem", "chain-unrelated.pem", "many-sans.pem"} {
		f.Add(fixture(f, name))
	}
	f.Add([]byte("-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----\n"))
	f.Add(derSequence(derOID("2.5.29.17"), derOctets(derSequence(ctxPrimitive(2, []byte("x"))))))
	f.Fuzz(func(t *testing.T, data []byte) {
		requireDrawable(t, jsonOf(t, Parse(data)))
	})
}

// undrawable is the first character of a text that a page cannot draw as it is: the replacement character (which is what a byte that is no UTF-8 becomes), a control character, and a character that is invisible or reorders text.
// It is written apart from the package's own rule, so that the two can disagree.
func undrawable(text string) (rune, bool) {
	for _, r := range text {
		switch {
		case r == utf8.RuneError, r < 0x20, r >= 0x7f && r <= 0x9f,
			r >= 0x200b && r <= 0x200f, r >= 0x2028 && r <= 0x202e, r >= 0x2060 && r <= 0x206f, r == 0xfeff:
			return r, true
		}
	}
	return 0, false
}

// requireDrawable holds a model to what a page can draw as it is: every string of its JSON, as the page decodes it, is text with none of those characters in it.
func requireDrawable(t testing.TB, out string) {
	t.Helper()
	var decoded any
	require.NoError(t, json.Unmarshal([]byte(out), &decoded))
	if r, found := firstUndrawable(decoded); found {
		t.Fatalf("the model holds a character a page cannot draw as it is: U+%04X", r)
	}
}

func firstUndrawable(value any) (rune, bool) {
	switch v := value.(type) {
	case string:
		return undrawable(v)
	case []any:
		for _, item := range v {
			if r, found := firstUndrawable(item); found {
				return r, true
			}
		}
	case map[string]any:
		for key, item := range v {
			if r, found := undrawable(key); found {
				return r, true
			}
			// The PEM of a block is multi-line text meant to be copied and saved, not drawn in a line.
			if text, isText := item.(string); isText && key == "pem" {
				item = strings.ReplaceAll(text, "\n", "")
			}
			if r, found := firstUndrawable(item); found {
				return r, true
			}
		}
	}
	return 0, false
}

func TestTheModelOfAnythingIsTextAPageCanDraw(t *testing.T) {
	root := newAuthority(t, "Drawable Root", nil)
	_, odd := root.issue(t, pkix.Name{CommonName: "www.paypal.com\x00.evil.example", Organization: []string{"evil\u202Egnp.exe \u200B"}}, "drawable", func(c *x509.Certificate) {
		c.DNSNames = []string{"plain.example.com"}
	})
	inputs := [][]byte{pemText("CERTIFICATE", odd), []byte("\xff\xfe junk \x00 -----BEGIN \xc3"), pemText("PRIVATE KEY", []byte("x")), pemText("Weird \x01 Label \u202E", []byte("x"))}
	for _, name := range []string{"leaf-ec.pem", "self-signed-rsa.pem", "request-rsa.pem", "real-github.pem", "chain-unrelated.pem"} {
		inputs = append(inputs, fixture(t, name))
	}
	for _, input := range inputs {
		requireDrawable(t, jsonOf(t, Parse(input)))
	}
}

func TestTheDrawableScanFindsWhatItLooksFor(t *testing.T) {
	for name, text := range map[string]string{
		"a replacement character":  "a\ufffdb",
		"a NUL":                    "a\x00b",
		"a newline":                "a\nb",
		"a right-to-left override": "a\u202eb",
		"a zero-width space":       "a\u200bb",
		"a delete":                 "a\x7fb",
		"a C1 control":             "a\u0085b",
		"a byte order mark":        "a\ufeffb",
	} {
		_, found := firstUndrawable(map[string]any{"x": []any{text}})
		assert.True(t, found, name)
		_, found = firstUndrawable(map[string]any{text: "x"})
		assert.True(t, found, name+" as a name")
	}
	_, found := firstUndrawable(map[string]any{"x": `a\x00b \u202Eb`, "y": "Zürich 東京"})
	assert.False(t, found, "an escape that is text is not the character, and ordinary text is drawable")
}
