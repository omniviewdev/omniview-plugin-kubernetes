package certinfo

import "strings"

type attributeName struct{ short, label string }

var attributeNames = map[string]attributeName{
	"2.5.4.3":                    {"CN", "Common Name"},
	"2.5.4.4":                    {"SN", "Surname"},
	"2.5.4.5":                    {"serialNumber", "Serial Number"},
	"2.5.4.6":                    {"C", "Country"},
	"2.5.4.7":                    {"L", "Locality"},
	"2.5.4.8":                    {"ST", "State or Province"},
	"2.5.4.9":                    {"street", "Street Address"},
	"2.5.4.10":                   {"O", "Organization"},
	"2.5.4.11":                   {"OU", "Organizational Unit"},
	"2.5.4.12":                   {"title", "Title"},
	"2.5.4.13":                   {"description", "Description"},
	"2.5.4.15":                   {"businessCategory", "Business Category"},
	"2.5.4.17":                   {"postalCode", "Postal Code"},
	"2.5.4.42":                   {"GN", "Given Name"},
	"2.5.4.43":                   {"initials", "Initials"},
	"2.5.4.44":                   {"generationQualifier", "Generation Qualifier"},
	"2.5.4.46":                   {"dnQualifier", "DN Qualifier"},
	"2.5.4.65":                   {"pseudonym", "Pseudonym"},
	"2.5.4.97":                   {"organizationIdentifier", "Organization Identifier"},
	"1.2.840.113549.1.9.1":       {"emailAddress", "Email Address"},
	"0.9.2342.19200300.100.1.1":  {"UID", "User ID"},
	"0.9.2342.19200300.100.1.25": {"DC", "Domain Component"},
	"1.3.6.1.4.1.311.60.2.1.1":   {"jurisdictionL", "Jurisdiction Locality"},
	"1.3.6.1.4.1.311.60.2.1.2":   {"jurisdictionST", "Jurisdiction State or Province"},
	"1.3.6.1.4.1.311.60.2.1.3":   {"jurisdictionC", "Jurisdiction Country"},
}

// parseName reads a DER Name (a SEQUENCE of RDNs, each a SET of attributes) as a Name. A value of a string type is its text and any other is `#` and its DER as hex, as RFC 4514 writes it.
func parseName(raw []byte) (Name, bool) {
	top, rest, ok := readTLV(raw)
	if !ok || len(rest) != 0 {
		return Name{}, false
	}
	rdns, ok := sequence(top)
	if !ok {
		return Name{}, false
	}
	name := Name{Attributes: []Attribute{}}
	var texts []string
	for _, rdn := range rdns {
		if !rdn.universal(tagSet) || !rdn.constructed {
			return Name{}, false
		}
		members, ok := children(rdn.body)
		if !ok || len(members) == 0 {
			return Name{}, false
		}
		parts := make([]string, 0, len(members))
		for _, member := range members {
			attribute, ok := parseAttribute(member)
			if !ok {
				return Name{}, false
			}
			name.Attributes = append(name.Attributes, attribute)
			parts = append(parts, attribute.Type+"="+escapeRFC4514(attribute.Value))
		}
		texts = append(texts, strings.Join(parts, "+"))
	}
	// RFC 4514 writes the most specific RDN first, which is the last the certificate has.
	for i, j := 0, len(texts)-1; i < j; i, j = i+1, j-1 {
		texts[i], texts[j] = texts[j], texts[i]
	}
	name.Text = strings.Join(texts, ",")
	return name, true
}

func parseAttribute(t tlv) (Attribute, bool) {
	fields, ok := sequence(t)
	if !ok || len(fields) != 2 || !fields[0].universal(tagOID) {
		return Attribute{}, false
	}
	oid, ok := oidOf(fields[0].body)
	if !ok {
		return Attribute{}, false
	}
	value, ok := stringOf(fields[1])
	if !ok {
		value = "#" + hexOf(fields[1].full)
	}
	known, found := attributeNames[oid]
	if !found {
		return Attribute{Type: oid, OID: oid, Label: oid, Value: value}, true
	}
	return Attribute{Type: known.short, OID: oid, Label: known.label, Value: value}, true
}

// escapeRFC4514 escapes a value as RFC 4514 section 2.4 says: the characters that are special, a leading space or `#`, a trailing space, and a character that is no text. (A value is already free of control characters: it went through `printable`, which wrote them as
// escapes of its own.)
func escapeRFC4514(value string) string {
	if value == "" {
		return value
	}
	var b strings.Builder
	runes := []rune(value)
	for i, r := range runes {
		switch {
		case strings.ContainsRune(`,+"\<>;`, r):
			b.WriteByte('\\')
			b.WriteRune(r)
		case r == ' ' && (i == 0 || i == len(runes)-1):
			b.WriteString(`\ `)
		case r == '#' && i == 0:
			b.WriteString(`\#`)
		default:
			b.WriteRune(r)
		}
	}
	return b.String()
}
