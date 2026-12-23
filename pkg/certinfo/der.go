package certinfo

import (
	"encoding/binary"
	"math/big"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/omniview/kubernetes/pkg/safetext"
)

// A small, bounds-checked reader of DER, for the extensions and names that the standard library either does not describe (it keeps the DNS names of a subject alternative name and drops the rest of it) or describes only for a certificate and
// not for a request. Every read says whether it succeeded, and none reads past its input: a damaged value is an `ok` of false and never a panic.

// The classes of a tag.
const (
	classUniversal   = 0
	classContext     = 2
	tagBoolean       = 1
	tagInteger       = 2
	tagBitString     = 3
	tagOctetString   = 4
	tagNull          = 5
	tagOID           = 6
	tagUTF8String    = 12
	tagNumericString = 18
	tagPrintable     = 19
	tagT61String     = 20
	tagIA5String     = 22
	tagVisible       = 26
	tagUniversal     = 28
	tagBMPString     = 30
	tagSequence      = 16
	tagSet           = 17
	maxDERNesting    = 16
)

type tlv struct {
	class       int
	tag         int
	constructed bool
	// full is the element with its header, body its content.
	full []byte
	body []byte
}

// readTLV reads the first element of b and answers it and what follows. A tag number of 31 or more, an indefinite length and a length that runs past b are not read.
func readTLV(b []byte) (element tlv, rest []byte, ok bool) {
	if len(b) < 2 {
		return tlv{}, nil, false
	}
	first := b[0]
	element = tlv{class: int(first >> 6), constructed: first&0x20 != 0, tag: int(first & 0x1f)}
	if element.tag == 0x1f {
		return tlv{}, nil, false
	}
	length := int(b[1])
	offset := 2
	if length&0x80 != 0 {
		count := length & 0x7f
		if count == 0 || count > 4 || len(b) < 2+count {
			return tlv{}, nil, false
		}
		length = 0
		for i := range count {
			length = length<<8 | int(b[2+i])
		}
		offset = 2 + count
	}
	if length < 0 || len(b)-offset < length {
		return tlv{}, nil, false
	}
	element.full = b[:offset+length]
	element.body = b[offset : offset+length]
	return element, b[offset+length:], true
}

// children reads every element of a constructed element's body, and says false when the body is not exactly a run of elements.
func children(body []byte) ([]tlv, bool) {
	var out []tlv
	for len(body) > 0 {
		element, rest, ok := readTLV(body)
		if !ok {
			return nil, false
		}
		out = append(out, element)
		body = rest
	}
	return out, true
}

func (t tlv) is(class, tag int) bool { return t.class == class && t.tag == tag }

func (t tlv) universal(tag int) bool { return t.class == classUniversal && t.tag == tag }

// sequence reads the body of a SEQUENCE as its elements.
func sequence(t tlv) ([]tlv, bool) {
	if !t.universal(tagSequence) || !t.constructed {
		return nil, false
	}
	return children(t.body)
}

// oidOf reads an OBJECT IDENTIFIER's content as its dotted text. An arc of any size is read: the arcs under 2.25 are UUIDs.
func oidOf(body []byte) (string, bool) {
	if len(body) == 0 || body[len(body)-1]&0x80 != 0 {
		return "", false
	}
	var out strings.Builder
	first := true
	var value uint64
	var wide *big.Int
	for _, c := range body {
		if wide == nil && value>>56 != 0 {
			// The next shift would lose the top of the arc.
			wide = new(big.Int).SetUint64(value)
		}
		if wide != nil {
			wide.Lsh(wide, 7)
			wide.Or(wide, big.NewInt(int64(c&0x7f)))
		} else {
			value = value<<7 | uint64(c&0x7f)
		}
		if c&0x80 != 0 {
			continue
		}
		arc := new(big.Int)
		if wide != nil {
			arc.Set(wide)
		} else {
			arc.SetUint64(value)
		}
		if first {
			// The first arc's octets hold the first two arcs: 40*x + y, where x is 0, 1 or 2, and y is of any size when x is 2.
			first = false
			switch {
			case arc.Cmp(big.NewInt(40)) < 0:
				out.WriteString("0.")
			case arc.Cmp(big.NewInt(80)) < 0:
				out.WriteString("1.")
				arc.Sub(arc, big.NewInt(40))
			default:
				out.WriteString("2.")
				arc.Sub(arc, big.NewInt(80))
			}
		} else {
			out.WriteByte('.')
		}
		out.WriteString(arc.String())
		value, wide = 0, nil
	}
	return out.String(), true
}

// intOf reads an INTEGER's content as an int, for the small ones (a path length, a version). A negative, an empty or a large one is not read.
func intOf(body []byte) (int, bool) {
	if len(body) == 0 || len(body) > 4 || body[0]&0x80 != 0 {
		return 0, false
	}
	value := 0
	for _, c := range body {
		value = value<<8 | int(c)
	}
	return value, true
}

// bigHex is an INTEGER's content as hex: the value's magnitude, with no sign octet.
func bigHex(body []byte) string {
	for len(body) > 1 && body[0] == 0 {
		body = body[1:]
	}
	return hexOf(body)
}

// stringOf reads a character string element as text. Strings that are not UTF-8 are read as the encoding they say (T61 as Latin-1, BMP as UTF-16, Universal as UTF-32), and the text is what a page can draw (`printable`).
func stringOf(t tlv) (string, bool) {
	if t.class != classUniversal || t.constructed {
		return "", false
	}
	switch t.tag {
	case tagUTF8String, tagPrintable, tagIA5String, tagNumericString, tagVisible:
		return safetext.Printable(string(t.body)), true
	case tagT61String:
		runes := make([]rune, len(t.body))
		for i, c := range t.body {
			runes[i] = rune(c)
		}
		return safetext.Printable(string(runes)), true
	case tagBMPString:
		if len(t.body)%2 != 0 {
			return "", false
		}
		units := make([]uint16, len(t.body)/2)
		for i := range units {
			units[i] = binary.BigEndian.Uint16(t.body[i*2:])
		}
		return safetext.Printable(string(utf16.Decode(units))), true
	case tagUniversal:
		if len(t.body)%4 != 0 {
			return "", false
		}
		runes := make([]rune, 0, len(t.body)/4)
		for i := 0; i < len(t.body); i += 4 {
			r := rune(binary.BigEndian.Uint32(t.body[i:]))
			if !utf8.ValidRune(r) {
				r = utf8.RuneError
			}
			runes = append(runes, r)
		}
		return safetext.Printable(string(runes)), true
	}
	return "", false
}

// bitsOf reads a BIT STRING's content as its bits: the first octet says how many bits of the last octet are unused.
func bitsOf(body []byte) (bytes []byte, bits int, ok bool) {
	if len(body) == 0 {
		return nil, 0, false
	}
	unused := int(body[0])
	if unused > 7 || (len(body) == 1 && unused != 0) {
		return nil, 0, false
	}
	return body[1:], (len(body)-1)*8 - unused, true
}

// bitSet is whether bit i (from the most significant of the first octet, as a named bit list numbers them) of a bit string is set.
func bitSet(bytes []byte, bits, i int) bool {
	if i >= bits || i/8 >= len(bytes) {
		return false
	}
	return bytes[i/8]&(0x80>>(i%8)) != 0
}
