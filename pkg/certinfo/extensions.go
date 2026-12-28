package certinfo

import (
	"encoding/binary"
	"fmt"
	"net"
)

// The most an extension lists: a certificate with thousands of names is real, and a page draws the first of them and says how many it left out.
const (
	maxNamesInExtension      = 512
	maxRawExtensionBytes     = 1024
	maxLocationsInExtension  = 128
	maxPoliciesInExtension   = 64
	maxQualifiersInPolicy    = 8
	maxSCTsInExtension       = 64
	maxMappingsInExtension   = 64
	maxSubtreesInConstraints = 256
	maxPointsInExtension     = 64
)

var keyUsageNames = []string{
	"Digital Signature",
	"Non-Repudiation",
	"Key Encipherment",
	"Data Encipherment",
	"Key Agreement",
	"Certificate Signing",
	"CRL Signing",
	"Encipher Only",
	"Decipher Only",
}

var reasonNames = []string{
	"unused",
	"keyCompromise",
	"cACompromise",
	"affiliationChanged",
	"superseded",
	"cessationOfOperation",
	"certificateHold",
	"privilegeWithdrawn",
	"aACompromise",
}

var netscapeTypeNames = []string{
	"SSL Client",
	"SSL Server",
	"S/MIME",
	"Object Signing",
	"Reserved",
	"SSL CA",
	"S/MIME CA",
	"Object Signing CA",
}

// parseExtension describes an extension of a certificate or of a request: what its OID says it is, and its value read as that. An extension of an OID this package does not know, and one whose value does not parse as its OID says, keep their value as hex.
func parseExtension(oid string, critical bool, value []byte) Extension {
	ext := Extension{OID: oid, Name: extensionNames[oid], Critical: critical, Kind: ExtUnknown}
	ok := true
	switch oid {
	case oidSubjectAltName:
		ext.Kind = ExtSubjectAltName
		ext.Names, ext.Omitted, ok = namesOf(value)
	case oidIssuerAltName:
		ext.Kind = ExtIssuerAltName
		ext.Names, ext.Omitted, ok = namesOf(value)
	case oidKeyUsage:
		ext.Kind = ExtKeyUsage
		ext.Usages, ok = namedBits(value, keyUsageNames)
	case oidNetscapeCertType:
		ext.Kind = ExtNetscapeCertType
		ext.Usages, ok = namedBits(value, netscapeTypeNames)
	case oidExtendedKeyUsage:
		ext.Kind = ExtExtendedKeyUsage
		ext.Purposes, ok = purposesOf(value)
	case oidBasicConstraints:
		ext.Kind = ExtBasicConstraints
		ext.CA, ext.PathLen, ok = basicConstraintsOf(value)
	case oidSubjectKeyID:
		ext.Kind = ExtSubjectKeyID
		ext.KeyID, ok = octetsOf(value)
	case oidAuthorityKeyID:
		ext.Kind = ExtAuthorityKeyID
		ok = authorityKeyIDOf(value, &ext)
	case oidCRLDistributionPoints, oidFreshestCRL:
		ext.Kind = ExtCRLDistributionPoints
		ext.Points, ok = distributionPointsOf(value)
	case oidAuthorityInfoAccess:
		ext.Kind = ExtAuthorityInfoAccess
		ext.Access, ok = accessOf(value)
	case oidSubjectInfoAccess:
		ext.Kind = ExtSubjectInfoAccess
		ext.Access, ok = accessOf(value)
	case oidCertificatePolicies:
		ext.Kind = ExtCertificatePolicies
		ext.Policies, ok = policiesOf(value)
	case oidSCTList:
		ext.Kind = ExtSCTs
		ext.SCTs, ok = sctsOf(value)
	case oidNameConstraints:
		ext.Kind = ExtNameConstraints
		ext.Permitted, ext.Excluded, ok = nameConstraintsOf(value)
	case oidPolicyConstraints:
		ext.Kind = ExtPolicyConstraints
		ext.RequireExplicitPolicy, ext.InhibitPolicyMapping, ok = policyConstraintsOf(value)
	case oidInhibitAnyPolicy:
		ext.Kind = ExtInhibitAnyPolicy
		ext.SkipCerts, ok = skipCertsOf(value)
	case oidPolicyMappings:
		ext.Kind = ExtPolicyMappings
		ext.Mappings, ok = policyMappingsOf(value)
	case oidTLSFeature:
		ext.Kind = ExtTLSFeature
		ext.Features, ok = featuresOf(value)
	case oidPrecertPoison:
		ext.Kind = ExtPrecertificatePoison
		ok = isNull(value)
	case oidOCSPNoCheck:
		ext.Kind = ExtOCSPNoCheck
		ok = isNull(value)
	case oidNetscapeComment:
		ext.Kind = ExtNetscapeComment
		ext.Text, ok = textOf(value)
	}
	if !ok {
		ext.Error = "The value is not what its type says it is"
		ext = withoutValue(ext)
	}
	if ext.Kind == ExtUnknown || !ok {
		ext.Raw = hexOf(value[:min(len(value), maxRawExtensionBytes)])
		ext.RawSize = len(value)
	}
	return ext
}

// withoutValue is an extension that is only what its OID and its flag say, for one whose value did not parse.
func withoutValue(ext Extension) Extension {
	return Extension{OID: ext.OID, Name: ext.Name, Critical: ext.Critical, Kind: ext.Kind, Error: ext.Error}
}

// single reads a value that is exactly one element.
func single(value []byte) (tlv, bool) {
	element, rest, ok := readTLV(value)
	if !ok || len(rest) != 0 {
		return tlv{}, false
	}
	return element, true
}

// singleSequence reads a value that is exactly one SEQUENCE, as its elements.
func singleSequence(value []byte) ([]tlv, bool) {
	element, ok := single(value)
	if !ok {
		return nil, false
	}
	return sequence(element)
}

func isNull(value []byte) bool {
	element, ok := single(value)
	return ok && element.universal(tagNull) && len(element.body) == 0
}

func octetsOf(value []byte) (string, bool) {
	element, ok := single(value)
	if !ok || !element.universal(tagOctetString) {
		return "", false
	}
	return hexOf(element.body), true
}

func textOf(value []byte) (string, bool) {
	element, ok := single(value)
	if !ok {
		return "", false
	}
	return stringOf(element)
}

// namedBits reads a BIT STRING as the names of the bits that are set.
func namedBits(value []byte, names []string) ([]string, bool) {
	element, ok := single(value)
	if !ok || !element.universal(tagBitString) {
		return nil, false
	}
	bytes, bits, ok := bitsOf(element.body)
	if !ok {
		return nil, false
	}
	set := []string{}
	for i, name := range names {
		if bitSet(bytes, bits, i) {
			set = append(set, name)
		}
	}
	return set, true
}

func purposesOf(value []byte) ([]NamedOID, bool) {
	items, ok := singleSequence(value)
	if !ok {
		return nil, false
	}
	purposes := make([]NamedOID, 0, len(items))
	for _, item := range items {
		if !item.universal(tagOID) {
			return nil, false
		}
		oid, ok := oidOf(item.body)
		if !ok {
			return nil, false
		}
		purposes = append(purposes, NamedOID{OID: oid, Name: extendedKeyUsages[oid]})
	}
	return purposes, true
}

func basicConstraintsOf(value []byte) (ca *bool, pathLen *int, ok bool) {
	items, ok := singleSequence(value)
	if !ok || len(items) > 2 {
		return nil, nil, false
	}
	isCA := false
	for i, item := range items {
		switch {
		case i == 0 && item.universal(tagBoolean) && len(item.body) == 1:
			isCA = item.body[0] != 0
		case item.universal(tagInteger):
			n, ok := intOf(item.body)
			if !ok {
				return nil, nil, false
			}
			pathLen = &n
		default:
			return nil, nil, false
		}
	}
	return &isCA, pathLen, true
}

func authorityKeyIDOf(value []byte, ext *Extension) bool {
	items, ok := singleSequence(value)
	if !ok {
		return false
	}
	for _, item := range items {
		if item.class != classContext {
			return false
		}
		switch item.tag {
		case 0:
			ext.KeyID = hexOf(item.body)
		case 1:
			names, _, ok := generalNamesOf(item.body)
			if !ok {
				return false
			}
			ext.AuthorityIssuer = names
		case 2:
			ext.AuthoritySerial = bigHex(item.body)
		default:
			return false
		}
	}
	return true
}

// namesOf reads a value that is a GeneralNames: a SEQUENCE OF GeneralName.
func namesOf(value []byte) ([]GeneralName, int, bool) {
	element, ok := single(value)
	if !ok || !element.universal(tagSequence) || !element.constructed {
		return nil, 0, false
	}
	return generalNamesOf(element.body)
}

// generalNamesOf reads the elements of a GeneralNames, up to the limit.
func generalNamesOf(body []byte) ([]GeneralName, int, bool) {
	items, ok := children(body)
	if !ok {
		return nil, 0, false
	}
	omitted := 0
	if len(items) > maxNamesInExtension {
		omitted = len(items) - maxNamesInExtension
		items = items[:maxNamesInExtension]
	}
	names := make([]GeneralName, 0, len(items))
	for _, item := range items {
		name, ok := generalName(item)
		if !ok {
			return nil, 0, false
		}
		names = append(names, name)
	}
	return names, omitted, true
}

// generalName reads one GeneralName: a name of one of the nine kinds, by its context tag.
func generalName(t tlv) (GeneralName, bool) {
	if t.class != classContext {
		return GeneralName{}, false
	}
	switch t.tag {
	case 0:
		return otherName(t)
	case 1:
		return textName(t, NameEmail)
	case 2:
		return textName(t, NameDNS)
	case 3:
		return GeneralName{Type: NameX400, Value: hexOf(t.body)}, true
	case 4:
		if !t.constructed {
			return GeneralName{}, false
		}
		name, ok := parseName(t.body)
		if !ok {
			return GeneralName{}, false
		}
		return GeneralName{Type: NameDirectory, Value: name.Text}, true
	case 5:
		return GeneralName{Type: NameEDIParty, Value: hexOf(t.body)}, true
	case 6:
		return textName(t, NameURI)
	case 7:
		address, ok := ipText(t.body)
		if !ok {
			return GeneralName{Type: NameIP, Value: hexOf(t.body)}, true
		}
		return GeneralName{Type: NameIP, Value: address}, true
	case 8:
		oid, ok := oidOf(t.body)
		if !ok {
			return GeneralName{}, false
		}
		return GeneralName{Type: NameRegistered, Value: oid}, true
	}
	return GeneralName{}, false
}

func textName(t tlv, kind string) (GeneralName, bool) {
	if t.constructed {
		return GeneralName{}, false
	}
	return GeneralName{Type: kind, Value: rawText(t.body)}, true
}

// otherName reads an OtherName: a type's OID and a value that is, for the ones in use, a string.
func otherName(t tlv) (GeneralName, bool) {
	if !t.constructed {
		return GeneralName{}, false
	}
	parts, ok := children(t.body)
	if !ok || len(parts) != 2 || !parts[0].universal(tagOID) || !parts[1].is(classContext, 0) {
		return GeneralName{}, false
	}
	oid, ok := oidOf(parts[0].body)
	if !ok {
		return GeneralName{}, false
	}
	inner, _, ok := readTLV(parts[1].body)
	if !ok {
		return GeneralName{}, false
	}
	value, isText := stringOf(inner)
	if !isText {
		value = "#" + hexOf(inner.full)
	}
	return GeneralName{Type: NameOther, Value: value, OID: oid, Label: otherNameTypes[oid]}, true
}

// ipText writes an address, and a range (an address and a mask: what a name constraint holds) as a prefix.
func ipText(b []byte) (string, bool) {
	switch len(b) {
	case net.IPv4len, net.IPv6len:
		return net.IP(b).String(), true
	case 2 * net.IPv4len, 2 * net.IPv6len:
		half := len(b) / 2
		ones, bits := net.IPMask(b[half:]).Size()
		if bits == 0 {
			return "", false
		}
		return fmt.Sprintf("%s/%d", net.IP(b[:half]), ones), true
	}
	return "", false
}

func distributionPointsOf(value []byte) ([]DistributionPoint, bool) {
	items, ok := singleSequence(value)
	if !ok {
		return nil, false
	}
	points := make([]DistributionPoint, 0, min(len(items), maxPointsInExtension))
	for i, item := range items {
		if i >= maxPointsInExtension {
			break
		}
		fields, ok := sequence(item)
		if !ok {
			return nil, false
		}
		var point DistributionPoint
		for _, field := range fields {
			if field.class != classContext {
				return nil, false
			}
			switch field.tag {
			case 0:
				// DistributionPointName is a CHOICE: the full name is its first alternative (a GeneralNames), and the other is a name relative to the CRL issuer, which says nothing a page can use.
				inner, ok := children(field.body)
				if !ok || len(inner) != 1 {
					return nil, false
				}
				if inner[0].is(classContext, 0) {
					names, _, ok := generalNamesOf(inner[0].body)
					if !ok {
						return nil, false
					}
					point.Names = names
				}
			case 1:
				bytes, bits, ok := bitsOf(field.body)
				if !ok {
					return nil, false
				}
				for bit, name := range reasonNames {
					if bitSet(bytes, bits, bit) {
						point.Reasons = append(point.Reasons, name)
					}
				}
			case 2:
				names, _, ok := generalNamesOf(field.body)
				if !ok {
					return nil, false
				}
				point.Issuer = names
			default:
				return nil, false
			}
		}
		points = append(points, point)
	}
	return points, true
}

func accessOf(value []byte) ([]AccessDescription, bool) {
	items, ok := singleSequence(value)
	if !ok {
		return nil, false
	}
	access := make([]AccessDescription, 0, min(len(items), maxLocationsInExtension))
	for i, item := range items {
		if i >= maxLocationsInExtension {
			break
		}
		fields, ok := sequence(item)
		if !ok || len(fields) != 2 || !fields[0].universal(tagOID) {
			return nil, false
		}
		oid, ok := oidOf(fields[0].body)
		if !ok {
			return nil, false
		}
		location, ok := generalName(fields[1])
		if !ok {
			return nil, false
		}
		access = append(access, AccessDescription{Method: NamedOID{OID: oid, Name: accessMethods[oid]}, Location: location})
	}
	return access, true
}

func policiesOf(value []byte) ([]Policy, bool) {
	items, ok := singleSequence(value)
	if !ok {
		return nil, false
	}
	policies := make([]Policy, 0, min(len(items), maxPoliciesInExtension))
	for i, item := range items {
		if i >= maxPoliciesInExtension {
			break
		}
		fields, ok := sequence(item)
		if !ok || len(fields) == 0 || len(fields) > 2 || !fields[0].universal(tagOID) {
			return nil, false
		}
		oid, ok := oidOf(fields[0].body)
		if !ok {
			return nil, false
		}
		policy := Policy{OID: oid, Name: policyNames[oid]}
		if len(fields) == 2 {
			qualifiers, ok := children(fields[1].body)
			if !ok || !fields[1].universal(tagSequence) {
				return nil, false
			}
			for j, qualifier := range qualifiers {
				if j >= maxQualifiersInPolicy {
					break
				}
				read, ok := qualifierOf(qualifier)
				if !ok {
					return nil, false
				}
				policy.Qualifiers = append(policy.Qualifiers, read)
			}
		}
		policies = append(policies, policy)
	}
	return policies, true
}

// qualifierOf reads a PolicyQualifierInfo: a certification practice statement's address, a notice's text, or another qualifier by its OID.
func qualifierOf(t tlv) (Qualifier, bool) {
	fields, ok := sequence(t)
	if !ok || len(fields) != 2 || !fields[0].universal(tagOID) {
		return Qualifier{}, false
	}
	oid, ok := oidOf(fields[0].body)
	if !ok {
		return Qualifier{}, false
	}
	switch oid {
	case oidQualifierCPS:
		text, ok := stringOf(fields[1])
		if !ok {
			return Qualifier{}, false
		}
		return Qualifier{Kind: "cps", Value: text}, true
	case oidQualifierNotice:
		return Qualifier{Kind: "notice", Value: noticeText(fields[1])}, true
	}
	return Qualifier{Kind: oid, Value: "#" + hexOf(fields[1].full)}, true
}

// noticeText is the explicit text of a UserNotice (a SEQUENCE of an optional reference and an optional text), or empty when it has none.
func noticeText(t tlv) string {
	fields, ok := sequence(t)
	if !ok {
		return ""
	}
	for _, field := range fields {
		if text, ok := stringOf(field); ok {
			return text
		}
	}
	return ""
}

// sctsOf reads the list of signed certificate timestamps of RFC 6962: an OCTET STRING that holds a TLS-encoded list of them.
func sctsOf(value []byte) ([]SCT, bool) {
	element, ok := single(value)
	if !ok || !element.universal(tagOctetString) || len(element.body) < 2 {
		return nil, false
	}
	list := element.body
	if int(binary.BigEndian.Uint16(list)) != len(list)-2 {
		return nil, false
	}
	list = list[2:]
	scts := []SCT{}
	for len(list) > 0 {
		if len(list) < 2 {
			return nil, false
		}
		size := int(binary.BigEndian.Uint16(list))
		if len(list)-2 < size {
			return nil, false
		}
		entry := list[2 : 2+size]
		list = list[2+size:]
		if len(scts) >= maxSCTsInExtension {
			continue
		}
		read, ok := sctOf(entry)
		if !ok {
			return nil, false
		}
		scts = append(scts, read)
	}
	return scts, true
}

var sctHashes = map[byte]string{1: "MD5", 2: "SHA-1", 3: "SHA-224", 4: "SHA-256", 5: "SHA-384", 6: "SHA-512"}
var sctSignatures = map[byte]string{1: "RSA", 2: "DSA", 3: "ECDSA"}

// sctOf reads one SerializedSCT: a version, the log's id, a timestamp in milliseconds, extensions, and a signature that is named by its algorithms.
func sctOf(b []byte) (SCT, bool) {
	const header = 1 + 32 + 8 + 2
	if len(b) < header {
		return SCT{}, false
	}
	scts := SCT{Version: int(b[0]) + 1, LogID: hexOf(b[1:33]), Timestamp: int64(binary.BigEndian.Uint64(b[33:41]))}
	extensions := int(binary.BigEndian.Uint16(b[41:43]))
	rest := b[header:]
	if len(rest) < extensions+4 {
		return SCT{}, false
	}
	rest = rest[extensions:]
	scts.Hash, scts.Signature = sctHashes[rest[0]], sctSignatures[rest[1]]
	return scts, true
}

func nameConstraintsOf(value []byte) (permitted, excluded []GeneralName, ok bool) {
	items, ok := singleSequence(value)
	if !ok {
		return nil, nil, false
	}
	for _, item := range items {
		if item.class != classContext || !item.constructed {
			return nil, nil, false
		}
		subtrees, ok := children(item.body)
		if !ok {
			return nil, nil, false
		}
		var names []GeneralName
		for i, subtree := range subtrees {
			if i >= maxSubtreesInConstraints {
				break
			}
			fields, ok := sequence(subtree)
			if !ok || len(fields) == 0 {
				return nil, nil, false
			}
			base, ok := generalName(fields[0])
			if !ok {
				return nil, nil, false
			}
			names = append(names, base)
		}
		switch item.tag {
		case 0:
			permitted = names
		case 1:
			excluded = names
		default:
			return nil, nil, false
		}
	}
	return permitted, excluded, true
}

func policyConstraintsOf(value []byte) (require, inhibit *int, ok bool) {
	items, ok := singleSequence(value)
	if !ok {
		return nil, nil, false
	}
	for _, item := range items {
		n, ok := intOf(item.body)
		if !ok || item.class != classContext || item.constructed {
			return nil, nil, false
		}
		switch item.tag {
		case 0:
			require = &n
		case 1:
			inhibit = &n
		default:
			return nil, nil, false
		}
	}
	return require, inhibit, true
}

func skipCertsOf(value []byte) (*int, bool) {
	element, ok := single(value)
	if !ok || !element.universal(tagInteger) {
		return nil, false
	}
	n, ok := intOf(element.body)
	if !ok {
		return nil, false
	}
	return &n, true
}

func policyMappingsOf(value []byte) ([]PolicyMapping, bool) {
	items, ok := singleSequence(value)
	if !ok {
		return nil, false
	}
	mappings := make([]PolicyMapping, 0, min(len(items), maxMappingsInExtension))
	for i, item := range items {
		if i >= maxMappingsInExtension {
			break
		}
		fields, ok := sequence(item)
		if !ok || len(fields) != 2 || !fields[0].universal(tagOID) || !fields[1].universal(tagOID) {
			return nil, false
		}
		issuer, ok1 := oidOf(fields[0].body)
		subject, ok2 := oidOf(fields[1].body)
		if !ok1 || !ok2 {
			return nil, false
		}
		mappings = append(mappings, PolicyMapping{Issuer: NamedOID{OID: issuer, Name: policyNames[issuer]}, Subject: NamedOID{OID: subject, Name: policyNames[subject]}})
	}
	return mappings, true
}

func featuresOf(value []byte) ([]string, bool) {
	items, ok := singleSequence(value)
	if !ok {
		return nil, false
	}
	features := make([]string, 0, len(items))
	for _, item := range items {
		n, ok := intOf(item.body)
		if !ok || !item.universal(tagInteger) {
			return nil, false
		}
		name, known := tlsFeatures[n]
		if !known {
			name = fmt.Sprintf("feature %d", n)
		}
		features = append(features, name)
	}
	return features, true
}
