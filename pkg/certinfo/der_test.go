package certinfo

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestReadTLVReadsOnlyWhatIsThere(t *testing.T) {
	element, rest, ok := readTLV([]byte{0x04, 0x03, 'a', 'b', 'c', 0xff})
	require.True(t, ok)
	assert.Equal(t, []byte("abc"), element.body)
	assert.Equal(t, []byte{0xff}, rest, "what follows is left for the caller")

	long := append([]byte{0x04, 0x82, 0x01, 0x00}, make([]byte, 256)...)
	element, rest, ok = readTLV(long)
	require.True(t, ok)
	assert.Len(t, element.body, 256)
	assert.Empty(t, rest)

	for name, input := range map[string][]byte{
		"empty":                     {},
		"a tag alone":               {0x04},
		"a length past the end":     {0x04, 0x05, 'a'},
		"an indefinite length":      {0x30, 0x80, 0x00, 0x00},
		"a high tag number":         {0x1f, 0x81, 0x00, 0x00},
		"a length of five octets":   {0x04, 0x85, 0, 0, 0, 0, 1, 'a'},
		"a long length that is cut": {0x04, 0x82, 0x01},
	} {
		_, _, ok := readTLV(input)
		assert.False(t, ok, name)
	}
}

func TestChildrenMustBeExactlyARunOfElements(t *testing.T) {
	items, ok := children([]byte{0x02, 0x01, 0x05, 0x04, 0x00})
	require.True(t, ok)
	assert.Len(t, items, 2)

	_, ok = children([]byte{0x02, 0x01, 0x05, 0x04})
	assert.False(t, ok, "a dangling tag")
	items, ok = children(nil)
	assert.True(t, ok)
	assert.Empty(t, items)
}

func TestOIDsAreReadWhateverTheirArcs(t *testing.T) {
	for dotted, content := range map[string][]byte{
		"1.2.840.113549.1.1.11":      {0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b},
		"2.5.4.3":                    {0x55, 0x04, 0x03},
		"0.9.2342.19200300.100.1.25": {0x09, 0x92, 0x26, 0x89, 0x93, 0xf2, 0x2c, 0x64, 0x01, 0x19},
		"1.3.101.112":                {0x2b, 0x65, 0x70},
		"2.100.3":                    {0x81, 0x34, 0x03},
		"1.2.3.4.5":                  derOIDContent("1.2.3.4.5"),
	} {
		got, ok := oidOf(content)
		require.True(t, ok, dotted)
		assert.Equal(t, dotted, got)
	}
}

// derOIDContent is the content octets of an OID that `derOID` builds.
func derOIDContent(dotted string) []byte { return derOID(dotted)[2:] }

func TestOIDsWithArcsLargerThanSixtyFourBitsAreRead(t *testing.T) {
	// 2.25.<a UUID as an integer>: the arc is 128 bits.
	const uuidArc = "2.25.329800735698586629295641978511506172918"
	got, ok := oidOf(derOIDContent(uuidArc))
	require.True(t, ok)
	assert.Equal(t, uuidArc, got)

	const wideFirst = "2.999999999999999999999999.7"
	got, ok = oidOf(derOIDContent(wideFirst))
	require.True(t, ok)
	assert.Equal(t, wideFirst, got)
}

func TestMalformedOIDsAreNotRead(t *testing.T) {
	for name, content := range map[string][]byte{
		"empty":                    {},
		"an arc that does not end": {0x2a, 0x86},
	} {
		_, ok := oidOf(content)
		assert.False(t, ok, name)
	}
}

func TestIntegersAreReadOnlyWhenSmallAndNotNegative(t *testing.T) {
	value, ok := intOf([]byte{0x01, 0x00})
	require.True(t, ok)
	assert.Equal(t, 256, value)
	for name, content := range map[string][]byte{"empty": {}, "negative": {0xff}, "five octets": {1, 2, 3, 4, 5}} {
		_, ok := intOf(content)
		assert.False(t, ok, name)
	}
	assert.Equal(t, "0102", bigHex([]byte{0x00, 0x01, 0x02}), "a sign octet is not part of the value")
	assert.Equal(t, "00", bigHex([]byte{0x00}))
}

func TestStringsAreReadAsTheEncodingTheySay(t *testing.T) {
	text := func(tag byte, body []byte) string {
		element, _, ok := readTLV(der(tag, body))
		require.True(t, ok)
		got, ok := stringOf(element)
		require.True(t, ok)
		return got
	}
	assert.Equal(t, "Zürich", text(0x0c, []byte("Zürich")), "UTF-8")
	assert.Equal(t, "Zürich", text(0x14, []byte{'Z', 0xfc, 'r', 'i', 'c', 'h'}), "T61 is read as Latin-1")
	assert.Equal(t, "Zürich", text(0x1e, []byte{0, 'Z', 0, 0xfc, 0, 'r', 0, 'i', 0, 'c', 0, 'h'}), "BMP is UTF-16")
	assert.Equal(t, "Zü", text(0x1c, []byte{0, 0, 0, 'Z', 0, 0, 0, 0xfc}), "Universal is UTF-32")
	assert.Equal(t, `a\x00b`, text(0x0c, []byte{'a', 0, 'b'}), "a NUL is an escape: it cannot cut a name short")
	assert.Equal(t, `\xFF`, text(0x0c, []byte{0xff}), "bytes that are no UTF-8 are an escape")

	for name, element := range map[string][]byte{
		"an integer":           der(0x02, []byte{1}),
		"a BMP of odd length":  der(0x1e, []byte{0, 'a', 0}),
		"a constructed string": der(0x2c, []byte("x")),
	} {
		parsed, _, ok := readTLV(element)
		require.True(t, ok, name)
		_, ok = stringOf(parsed)
		assert.False(t, ok, name)
	}
}

func TestBitStringsKeepTheirUnusedBitsOut(t *testing.T) {
	bytes, bits, ok := bitsOf([]byte{0x05, 0b10100000})
	require.True(t, ok)
	assert.Equal(t, 3, bits)
	assert.True(t, bitSet(bytes, bits, 0))
	assert.False(t, bitSet(bytes, bits, 1))
	assert.True(t, bitSet(bytes, bits, 2))
	assert.False(t, bitSet(bytes, bits, 3), "a bit beyond the length is not set, whatever the octet holds")
	assert.False(t, bitSet(bytes, bits, 99))

	for name, content := range map[string][]byte{"empty": {}, "eight unused": {0x08, 0xff}, "unused with no octet": {0x03}} {
		_, _, ok := bitsOf(content)
		assert.False(t, ok, name)
	}
}
