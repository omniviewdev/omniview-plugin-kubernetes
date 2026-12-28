package certinfo

import (
	"bytes"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"slices"
	"strings"

	"github.com/omniview/kubernetes/pkg/safetext"
)

const (
	// MaxBlocks is how many blocks of a value are described: the rest are counted. A bundle of the world's roots has about 150.
	MaxBlocks = 256
	// MaxValueBytes is the largest value that is read. A Secret and a ConfigMap hold at most 1 MiB.
	MaxValueBytes = 4 << 20

	pemBegin = "-----BEGIN "
	// base64Floor is the shortest text that is taken for base64 of something: a short word that happens to be base64 is a word.
	base64Floor = 64
)

// NoteTooLarge: the value is larger than is read; nothing of it was.
const NoteTooLarge = "too-large"

type pemItem struct {
	label   string
	headers map[string]string
	der     []byte
}

// limits are how much of a value is read. They are a value so that a test crosses each boundary with the smallest input that does.
type limits struct {
	blocks int
	value  int
}

var defaultLimits = limits{blocks: MaxBlocks, value: MaxValueBytes}

// parsed is a bundle with the standard-library form of its certificates, which the chain needs for their signatures.
type parsed struct {
	bundle  Bundle
	members []member
	limits  limits
}

// Parse describes what a value holds: PEM with any number of blocks of any of the kinds (mixed, with text between them), one DER value, or the base64 text of either (a value that was encoded twice).
func Parse(data []byte) Bundle {
	value := readValue(data, 0, defaultLimits)
	matchKeys([]*Bundle{&value.bundle}, []string{""})
	return value.bundle
}

// Inspect describes several values that are read together (the keys of a Secret): each as Parse does, and then which private key belongs to which certificate across all of them.
func Inspect(sources []Source) []Inspected {
	results := make([]Inspected, len(sources))
	bundles := make([]*Bundle, len(sources))
	keys := make([]string, len(sources))
	for i, source := range sources {
		results[i] = Inspected{Key: source.Key, Size: len(source.Data), Bundle: readValue(source.Data, 0, defaultLimits).bundle}
		bundles[i] = &results[i].Bundle
		keys[i] = source.Key
	}
	matchKeys(bundles, keys)
	return results
}

// readValue describes a value. `layer` is how many layers of base64 were read through to get to it: one is the most.
func readValue(data []byte, layer int, limit limits) parsed {
	out := parsed{bundle: Bundle{Blocks: []Block{}}, limits: limit}
	if len(data) > limit.value {
		out.bundle.Notes = append(out.bundle.Notes, NoteTooLarge)
		return out
	}
	items, total, skipped := scanPEM(data, limit.blocks)
	out.bundle.Skipped = skipped
	switch {
	case total > 0:
		for _, item := range items {
			block, cert := describePEM(item)
			out.add(block, cert)
		}
		out.bundle.Truncated = total - len(items)
	case skipped == 0:
		out.readUnarmoured(data, layer)
	}
	out.bundle.Chain = chainOf(out.members)
	return out
}

// scanPEM finds the blocks of a value. It returns the first `most` of them, how many there are, and how many armour lines opened a block that did not close or did not decode: those are damage, and they are said.
func scanPEM(data []byte, most int) (items []pemItem, total, skipped int) {
	markers := bytes.Count(data, []byte(pemBegin))
	if markers == 0 {
		return nil, 0, 0
	}
	rest := data
	for {
		block, next := pem.Decode(rest)
		if block == nil {
			break
		}
		total++
		if len(items) < most {
			items = append(items, pemItem{label: safetext.Printable(block.Type), headers: block.Headers, der: block.Bytes})
		}
		rest = next
	}
	return items, total, max(markers-total, 0)
}

// readUnarmoured reads a value that has no PEM armour: DER, or text that is base64 of something that does.
func (p *parsed) readUnarmoured(data []byte, layer int) {
	if len(data) == 0 {
		return
	}
	if data[0] == 0x30 {
		p.readDER(data)
		return
	}
	if layer > 0 {
		return
	}
	decoded, ok := base64Text(data)
	if !ok {
		return
	}
	inner := readValue(decoded, layer+1, p.limits)
	if len(inner.bundle.Blocks) == 0 {
		return
	}
	note := NoteBase64PEM
	if inner.bundle.Blocks[0].Encoding == EncodingDER {
		note = NoteBase64DER
	}
	inner.bundle.Notes = append(inner.bundle.Notes, note)
	*p = inner
}

// base64Text decodes a value that is base64 text and nothing else (the whitespace of its lines aside).
func base64Text(data []byte) ([]byte, bool) {
	compact := make([]byte, 0, len(data))
	for _, c := range data {
		switch {
		case c == ' ' || c == '\t' || c == '\r' || c == '\n':
		case c >= 'A' && c <= 'Z', c >= 'a' && c <= 'z', c >= '0' && c <= '9', c == '+', c == '/', c == '=':
			compact = append(compact, c)
		default:
			return nil, false
		}
	}
	if len(compact) < base64Floor {
		return nil, false
	}
	decoded, err := base64.StdEncoding.DecodeString(string(compact))
	if err != nil {
		return nil, false
	}
	return decoded, true
}

// readDER reads a value that is DER: certificates one after another, a request, a public key or a private key. A value that is one well-formed element and none of these is a block of no kind this package reads; anything else is no block.
func (p *parsed) readDER(data []byte) {
	if certs, err := x509.ParseCertificates(data); err == nil && len(certs) > 0 {
		for i, cert := range certs {
			if i >= p.limits.blocks {
				p.bundle.Truncated = len(certs) - p.limits.blocks
				break
			}
			p.add(certificateBlock("", EncodingDER, cert), cert)
		}
		return
	}
	block := Block{Kind: KindOther, Encoding: EncodingDER, Size: len(data)}
	if csr, err := x509.ParseCertificateRequest(data); err == nil {
		fillRequest(&block, csr)
	} else if key, ok := publicKeyOf(data); ok {
		fillPublicKey(&block, "PUBLIC KEY", key, data)
	} else if label, ok := privateLabelOf(data); ok {
		key, problem := privateKeyBlock(label, nil, data)
		block.Kind, block.PrivateKey, block.Error = KindPrivateKey, key, problem
	} else if element, rest, ok := readTLV(data); !ok || len(rest) != 0 || element.tag != tagSequence {
		return
	}
	p.add(block, nil)
}

// privateLabelOf is the PEM label a DER private key would have, found by what it parses as.
func privateLabelOf(der []byte) (string, bool) {
	if _, err := x509.ParsePKCS8PrivateKey(der); err == nil {
		return "PRIVATE KEY", true
	}
	if _, err := x509.ParsePKCS1PrivateKey(der); err == nil {
		return "RSA PRIVATE KEY", true
	}
	if _, err := x509.ParseECPrivateKey(der); err == nil {
		return "EC PRIVATE KEY", true
	}
	return "", false
}

// add appends a block, and the certificate's member when it is one.
func (p *parsed) add(block Block, cert *x509.Certificate) {
	block.Index = len(p.bundle.Blocks)
	p.bundle.Blocks = append(p.bundle.Blocks, block)
	if cert != nil && block.Certificate != nil {
		p.members = append(p.members, member{block: block.Index, cert: cert, said: block.Certificate})
	}
}

var (
	certificateLabels = []string{"CERTIFICATE", "X509 CERTIFICATE", "TRUSTED CERTIFICATE"}
	requestLabels     = []string{"CERTIFICATE REQUEST", "NEW CERTIFICATE REQUEST"}
	publicKeyLabels   = []string{"PUBLIC KEY", "RSA PUBLIC KEY"}
)

// describePEM describes one block by its label. A block is a private key by its label alone (anything that ends in PRIVATE KEY, or in PRIVATE KEY BLOCK), so that a key of a format this package does not know is still never read as something else.
func describePEM(item pemItem) (Block, *x509.Certificate) {
	block := Block{Kind: KindOther, Label: item.label, Encoding: EncodingPEM, Size: len(item.der)}
	switch {
	case slices.Contains(certificateLabels, item.label):
		der := item.der
		if item.label == "TRUSTED CERTIFICATE" {
			// An OpenSSL trusted certificate is the certificate and, after it, what the person trusts it for.
			if element, _, ok := readTLV(der); ok {
				der = element.full
			}
		}
		cert, err := x509.ParseCertificate(der)
		if err != nil {
			block.Kind, block.Error = KindInvalid, certificateError(err)
			return block, nil
		}
		return certificateBlock(item.label, EncodingPEM, cert), cert
	case slices.Contains(requestLabels, item.label):
		if csr, err := x509.ParseCertificateRequest(item.der); err == nil {
			fillRequest(&block, csr)
		} else {
			block.Kind, block.Error = KindInvalid, errRequest
		}
	case slices.Contains(publicKeyLabels, item.label):
		if key, ok := publicKeyBlock(item.label, item.der); ok {
			fillPublicKey(&block, item.label, key, item.der)
		} else {
			block.Kind, block.Error = KindInvalid, errPublicKey
		}
	case strings.HasSuffix(item.label, "PRIVATE KEY") || strings.HasSuffix(item.label, "PRIVATE KEY BLOCK"):
		key, problem := privateKeyBlock(item.label, item.headers, item.der)
		block.Kind, block.PrivateKey, block.Error = KindPrivateKey, key, problem
	}
	return block, nil
}

// certificateBlock is the block of a certificate that parsed.
func certificateBlock(label, encoding string, cert *x509.Certificate) Block {
	described := describeCertificate(cert)
	return Block{Kind: KindCertificate, Label: label, Encoding: encoding, Size: len(cert.Raw), Certificate: &described, PEM: pemOf("CERTIFICATE", cert.Raw)}
}

// fillRequest makes a block of a request that parsed.
func fillRequest(block *Block, csr *x509.CertificateRequest) {
	described := describeRequest(csr)
	block.Kind, block.Request, block.PEM = KindRequest, &described, pemOf("CERTIFICATE REQUEST", csr.Raw)
}

// fillPublicKey makes a block of a public key that parsed.
func fillPublicKey(block *Block, label string, key PublicKey, der []byte) {
	block.Kind, block.PublicKey, block.PEM = KindPublicKey, &key, pemOf(label, der)
}

// matchKeys tells each private key which certificates, requests and public keys it is the private half of, across all the bundles that were read together, by the digest of the public key.
func matchKeys(bundles []*Bundle, keys []string) {
	holders := map[string][]Ref{}
	for i, bundle := range bundles {
		for _, block := range bundle.Blocks {
			var digest string
			switch {
			case block.Certificate != nil:
				digest = block.Certificate.PublicKey.SHA256
			case block.Request != nil:
				digest = block.Request.PublicKey.SHA256
			case block.PublicKey != nil:
				digest = block.PublicKey.SHA256
			default:
				continue
			}
			holders[digest] = append(holders[digest], Ref{Key: keys[i], Block: block.Index})
		}
	}
	for _, bundle := range bundles {
		for i := range bundle.Blocks {
			key := bundle.Blocks[i].PrivateKey
			if key == nil || key.SHA256 == "" {
				continue
			}
			key.Matches = slices.Clone(holders[key.SHA256])
		}
	}
}
