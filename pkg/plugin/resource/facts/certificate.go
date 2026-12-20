package facts

import (
	"encoding/base64"
	"slices"
	"unicode/utf8"

	"github.com/omniview/kubernetes/pkg/certinfo"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// The facts of the certificate that a TLS Secret holds: what the Overview of the Secret says of it without asking the backend to read the Secret again. They are the summary of what the
// viewer (`kubernetes.data-inspect.v1`) describes in full, from the same parser (`certinfo`), and nothing more: who the leaf certificate was issued to and by, when it is valid, how many
// certificates the key holds and whether the private key belongs to the leaf. A private key is never a fact, nor any part of one: the match is a word.
const (
	CertSubject     = "certSubject"
	CertIssuer      = "certIssuer"
	CertNotBefore   = "certNotBefore"
	CertNotAfter    = "certNotAfter"
	CertChainLength = "certChainLength"
	CertKeyMatch    = "certKeyMatch"
)

// The words of the fact CertKeyMatch. The fact is absent when the Secret holds no private key to compare.
const (
	// KeyMatches says that the private key is the private half of the leaf certificate's public key.
	KeyMatches = "matches"
	// KeyMismatch says that it is the private half of another public key.
	KeyMismatch = "mismatch"
	// KeyUnchecked says that a passphrase protects the key, so whose key it is cannot be told.
	KeyUnchecked = "unchecked"
)

const (
	tlsSecretType     = "kubernetes.io/tls"
	tlsCertificateKey = "tls.crt"
	tlsPrivateKeyKey  = "tls.key"
)

// certificateFields declare the facts of a TLS Secret's certificate. History records none: a Secret is a sensitive kind (History), and a fact says what the certificate says of itself, for
// whoever reads the Secret's record now. The two instants are milliseconds since the epoch, as the viewer's are, and what they mean now is for the reader's clock.
var certificateFields = []resource.FactField{
	{Name: CertSubject, Kind: resource.FactKindString, Track: resource.FactTrackNone, Description: "Who the leaf certificate of a TLS Secret was issued to: its common name, else its organization, else its name as RFC 4514 writes it."},
	{Name: CertIssuer, Kind: resource.FactKindString, Track: resource.FactTrackNone, Description: "Who issued the leaf certificate of a TLS Secret, named as its subject is."},
	{Name: CertNotBefore, Kind: resource.FactKindNumber, Track: resource.FactTrackNone, Description: "When the leaf certificate of a TLS Secret becomes valid, in milliseconds since the epoch."},
	{Name: CertNotAfter, Kind: resource.FactKindNumber, Track: resource.FactTrackNone, Description: "When the leaf certificate of a TLS Secret stops being valid, in milliseconds since the epoch."},
	{Name: CertChainLength, Kind: resource.FactKindNumber, Track: resource.FactTrackNone, Description: "How many certificates the certificate key of a TLS Secret holds."},
	{Name: CertKeyMatch, Kind: resource.FactKindString, Track: resource.FactTrackNone, Description: "Whether the private key of a TLS Secret belongs to its leaf certificate: matches, mismatch, or unchecked when a passphrase protects the key. Absent when it holds no private key."},
}

// certificateFacts adds the facts of the certificate that the TLS Secret an object is holds, when `tls.crt` holds one that can be read: nothing is added for a value that holds none, and
// no fact is made of a Secret that holds no certificate.
//
// The values are read from the object the source already holds in memory, which the Secret's projection has not yet cut (resourcers.ProjectObject cuts it where a record's body is made), and
// they are described by the one parser that the viewer uses. One parse is made for each change of a TLS Secret that the source sees, and no other kind of Secret is parsed.
func certificateFacts(object map[string]any, facts map[string]resource.FactValue) {
	data, _ := object["data"].(map[string]any)
	certificates, ok := secretValue(data, tlsCertificateKey)
	if !ok {
		return
	}
	sources := make([]certinfo.Source, 1, 2)
	sources[0] = certinfo.Source{Key: tlsCertificateKey, Data: certificates}
	if key, held := secretValue(data, tlsPrivateKeyKey); held {
		sources = append(sources, certinfo.Source{Key: tlsPrivateKeyKey, Data: key})
	}
	inspected := certinfo.Inspect(sources)
	held := certificatesOf(inspected[0].Bundle)
	if len(held) == 0 {
		return
	}
	leaf := held[0]
	certificate := leaf.Certificate
	facts[CertSubject] = resource.StringFact(nameTitle(certificate.Subject))
	facts[CertIssuer] = resource.StringFact(nameTitle(certificate.Issuer))
	facts[CertNotBefore] = resource.NumberFact(float64(certificate.NotBefore))
	facts[CertNotAfter] = resource.NumberFact(float64(certificate.NotAfter))
	facts[CertChainLength] = resource.NumberFact(float64(len(held)))
	if match := keyMatch(inspected, leaf.Index); match != "" {
		facts[CertKeyMatch] = resource.StringFact(match)
	}
}

// secretValue is the bytes a Secret holds under a key of its data, which the API server writes as base64 text. It reports none for a key that is absent, empty or not base64.
func secretValue(data map[string]any, key string) ([]byte, bool) {
	text, ok := data[key].(string)
	if !ok || text == "" {
		return nil, false
	}
	decoded, err := base64.StdEncoding.DecodeString(text)
	if err != nil || len(decoded) == 0 {
		return nil, false
	}
	return decoded, true
}

// certificatesOf are the certificate blocks of a value in the order the viewer reads them: the chain from its one leaf up when the certificates make one chain, then the others in the order
// they are in. The first is the leaf the facts describe.
func certificatesOf(bundle certinfo.Bundle) []certinfo.Block {
	var path []int
	if bundle.Chain != nil {
		path = bundle.Chain.Path
	}
	ordered := make([]certinfo.Block, 0, len(bundle.Blocks))
	for _, index := range path {
		if index >= 0 && index < len(bundle.Blocks) && bundle.Blocks[index].Certificate != nil {
			ordered = append(ordered, bundle.Blocks[index])
		}
	}
	for _, block := range bundle.Blocks {
		if block.Certificate != nil && !slices.Contains(path, block.Index) {
			ordered = append(ordered, block)
		}
	}
	return ordered
}

// keyMatch says whether the first private key that the values hold is the private half of the leaf certificate: empty when they hold none.
func keyMatch(inspected []certinfo.Inspected, leaf int) string {
	for _, source := range inspected {
		for _, block := range source.Bundle.Blocks {
			key := block.PrivateKey
			switch {
			case key == nil:
				continue
			case slices.Contains(key.Matches, certinfo.Ref{Key: tlsCertificateKey, Block: leaf}):
				return KeyMatches
			case key.SHA256 == "":
				return KeyUnchecked
			}
			return KeyMismatch
		}
	}
	return ""
}

// nameTitle is what a name is called when it is named in a line: its common name, else its organization, else its organizational unit, else the whole name as it is written. The viewer's
// `nameTitle` says the same, and the text is cut to what a fact may hold.
func nameTitle(name certinfo.Name) string {
	for _, want := range [...]string{"CN", "O", "OU"} {
		for _, attribute := range name.Attributes {
			if attribute.Type == want && attribute.Value != "" {
				return fit(attribute.Value)
			}
		}
	}
	if name.Text == "" {
		return "No name"
	}
	return fit(name.Text)
}

// fit cuts text to the most a fact may hold, at the start of a character.
func fit(text string) string {
	if len(text) <= resource.MaxFactTextBytes {
		return text
	}
	cut := resource.MaxFactTextBytes
	for cut > 0 && !utf8.RuneStart(text[cut]) {
		cut--
	}
	return text[:cut]
}
