package facts

import (
	"bytes"
	"crypto"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/base64"
	"encoding/binary"
	"encoding/pem"
	"fmt"
	"io"
	"math/big"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"unicode"
	"unicode/utf8"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// The facts of the certificate that a TLS Secret holds: what the Overview of the Secret says of it without asking the backend to read the Secret again. They are a summary, from the data that the source's list and watch
// delivered under the person's own credentials (the plugin never reads a Secret again to make them): who the leaf certificate was issued to and by, when it is valid, how many certificates make up its chain, and whether `tls.key`
// belongs to it. Everything else a certificate says is the viewer's (`kubernetes.data-inspect.v1`), which reads the Secret itself, under the person's own permission to get it, when a person opens it.
//
// A fact is made only where it can be said. A value over a bound, a certificate that does not parse, a key that cannot be told is no error of the row: the fact is absent. A private key is never a fact: the match is a boolean, and
// nothing else of the key (its kind, its size, why it could not be read) leaves this file.
const (
	CertSubject     = "certSubject"
	CertIssuer      = "certIssuer"
	CertNotBefore   = "certNotBefore"
	CertNotAfter    = "certNotAfter"
	CertChainLength = "certChainLength"
	CertKeyMatch    = "certKeyMatch"
)

const (
	tlsSecretType     = "kubernetes.io/tls"
	tlsCertificateKey = "tls.crt"
	tlsPrivateKeyKey  = "tls.key"
)

// The bounds of what is read, all met before anything is parsed that costs more than its size. A value over one has no facts.
const (
	// maxCertificateText and maxKeyText are the most base64 text of `tls.crt` and of `tls.key` that is read: 48 KiB and 12 KiB of PEM, a chain of some twenty certificates and an RSA 4096 key several times over.
	maxCertificateText = 64 << 10
	maxKeyText         = 16 << 10
	// maxPEMBlocks is how many PEM blocks of either value are looked at, whatever they are, and maxCertificates how many of them may be certificates.
	maxPEMBlocks    = 16
	maxCertificates = 8
	// maxCertificateDER and maxPrivateKeyDER are the most bytes of one certificate and of one private key that are parsed.
	maxCertificateDER = 16 << 10
	maxPrivateKeyDER  = 12 << 10
	// maxPrivateRSABits is the largest RSA modulus whose private key is parsed: parsing validates the key, and that costs more than the size of the value says. The curves of an EC key are the four that Go parses, each of them cheap.
	maxPrivateRSABits = 4096
	// summaryCacheEntries is how many summaries each of the two generations of the cache holds.
	summaryCacheEntries = 2048
)

// certificateFields declare the facts of a TLS Secret's certificate. History records none: a Secret is a sensitive kind (History), and a fact says what the certificate says of itself, for whoever reads the Secret's record now. The two
// instants are milliseconds since the epoch, and what they mean now is for the reader's clock.
var certificateFields = []resource.FactField{
	{Name: CertSubject, Kind: resource.FactKindString, Track: resource.FactTrackNone, Description: "Who the leaf certificate of a TLS Secret was issued to: its common name, else its organization, else its organizational unit, else its name as written."},
	{Name: CertIssuer, Kind: resource.FactKindString, Track: resource.FactTrackNone, Description: "Who issued the leaf certificate of a TLS Secret, named as its subject is."},
	{Name: CertNotBefore, Kind: resource.FactKindNumber, Track: resource.FactTrackNone, Description: "When the leaf certificate of a TLS Secret becomes valid, in milliseconds since the epoch."},
	{Name: CertNotAfter, Kind: resource.FactKindNumber, Track: resource.FactTrackNone, Description: "When the leaf certificate of a TLS Secret stops being valid, in milliseconds since the epoch."},
	{Name: CertChainLength, Kind: resource.FactKindNumber, Track: resource.FactTrackNone, Description: "How many certificates make up the chain from the leaf certificate of a TLS Secret, by the names each gives its issuer: no signature is checked. Absent when the chain is not clear."},
	{Name: CertKeyMatch, Kind: resource.FactKindBool, Track: resource.FactTrackNone, Description: "Whether tls.key belongs to the leaf certificate of a TLS Secret. Absent when it cannot be said: there is no key, a passphrase protects it, or it cannot be read."},
}

// certificateSummary is what a Secret's certificate data says, as the facts say it. It holds no byte of a key. ok is false for data that has nothing to say, which is cached as well.
type certificateSummary struct {
	ok                  bool
	subject, issuer     string
	notBefore, notAfter int64
	// chain is how many certificates make up the chain from the leaf, and zero when that is not clear.
	chain int
	// keyKnown says that tls.key could be compared with the leaf, and keyMatches what the comparison said.
	keyKnown, keyMatches bool
}

// summariesComputed counts the summaries that were computed and not found in the cache: what a test reads to know that a change of a Secret's metadata did not parse its data again.
var summariesComputed atomic.Int64

// summaries remembers the summary of each value of a TLS Secret's data that was read lately, by the digest of the data. A Secret changes far more often than its data does (its metadata, its status, a controller's annotation), and a
// summary is a function of the data alone, so a change that leaves the data as it was finds its summary here and parses nothing. Two generations bound it: when the current one is full it becomes the previous, and what is not asked
// for in a whole generation goes.
var summaries summaryCache

type summaryCache struct {
	mu                sync.Mutex
	current, previous map[[sha256.Size]byte]certificateSummary
}

func (c *summaryCache) of(certificates, key string) certificateSummary {
	digest := digestOf(certificates, key)
	c.mu.Lock()
	summary, found := c.current[digest]
	if !found {
		summary, found = c.previous[digest]
	}
	c.mu.Unlock()
	if found {
		return summary
	}
	summary = summarize(certificates, key)
	c.mu.Lock()
	if c.current == nil || len(c.current) >= summaryCacheEntries {
		c.previous, c.current = c.current, make(map[[sha256.Size]byte]certificateSummary, summaryCacheEntries)
	}
	c.current[digest] = summary
	c.mu.Unlock()
	return summary
}

// digestOf is the SHA-256 of the two values, each with its length, so that no two pairs of values give one digest by moving a byte from one to the other.
func digestOf(certificates, key string) [sha256.Size]byte {
	hash := sha256.New()
	var size [8]byte
	for _, text := range [...]string{certificates, key} {
		binary.BigEndian.PutUint64(size[:], uint64(len(text)))
		_, _ = hash.Write(size[:])
		_, _ = io.WriteString(hash, text)
	}
	return [sha256.Size]byte(hash.Sum(nil))
}

// certificateFacts adds the facts of the certificate that the TLS Secret an object is holds, when `tls.crt` holds one that can be summarized: nothing is added for a value that holds none, that is over a bound or that does not parse.
//
// The values are read from the object that the source already holds in memory, which the Secret's projection has not yet cut (resourcers.ProjectObject cuts it where a record's body is made), and the plugin issues no read of
// the Secret to make them: they are what the person's own list and watch delivered. A summary is made once for each value of the data, whatever the number of changes of the Secret's metadata.
func certificateFacts(object map[string]any, facts map[string]resource.FactValue) {
	data, _ := object["data"].(map[string]any)
	certificates, _ := data[tlsCertificateKey].(string)
	if certificates == "" || len(certificates) > maxCertificateText {
		return
	}
	key, _ := data[tlsPrivateKeyKey].(string)
	if len(key) > maxKeyText {
		key = "" // over a bound: the key is not checked, and what the certificate says is still said
	}
	summary := summaries.of(certificates, key)
	if !summary.ok {
		return
	}
	facts[CertSubject] = resource.StringFact(summary.subject)
	facts[CertIssuer] = resource.StringFact(summary.issuer)
	facts[CertNotBefore] = resource.NumberFact(float64(summary.notBefore))
	facts[CertNotAfter] = resource.NumberFact(float64(summary.notAfter))
	if summary.chain > 0 {
		facts[CertChainLength] = resource.NumberFact(float64(summary.chain))
	}
	if summary.keyKnown {
		facts[CertKeyMatch] = resource.BoolFact(summary.keyMatches)
	}
}

// summarize reads the data of a TLS Secret: the certificates of `tls.crt`, and `tls.key` for whether it belongs to the leaf. It parses certificates and makes no signature check and no hash of one.
func summarize(certificates, key string) certificateSummary {
	summariesComputed.Add(1)
	read, ok := certificatesOf(certificates)
	if !ok {
		return certificateSummary{}
	}
	leaf, chain := leafAndChain(read)
	summary := certificateSummary{
		ok: true, subject: titleOf(leaf.Subject, leaf.RawSubject), issuer: titleOf(leaf.Issuer, leaf.RawIssuer),
		notBefore: leaf.NotBefore.UnixMilli(), notAfter: leaf.NotAfter.UnixMilli(), chain: chain,
	}
	if key != "" {
		summary.keyKnown, summary.keyMatches = privateKeyMatches(key, leaf)
	}
	return summary
}

// certificatesOf is the certificates of the PEM that a value holds, in the order they are in. It reports none for a value that is over a bound (more PEM blocks than it looks at, more certificates than it reads, a certificate that is too
// large) or that holds a certificate that does not parse: a chain that cannot be read whole is not summarized. A block that is not a certificate (a private key that was put in the wrong key) is not read, and its bytes are cleared.
func certificatesOf(text string) ([]*x509.Certificate, bool) {
	data, err := base64.StdEncoding.DecodeString(text)
	if err != nil {
		return nil, false
	}
	defer clear(data)
	var certificates []*x509.Certificate
	for blocks := 0; len(data) > 0; blocks++ {
		if blocks == maxPEMBlocks {
			return nil, false
		}
		var block *pem.Block
		block, data = pem.Decode(data)
		if block == nil {
			break
		}
		if block.Type != "CERTIFICATE" {
			clear(block.Bytes)
			continue
		}
		if len(certificates) == maxCertificates || len(block.Bytes) > maxCertificateDER {
			return nil, false
		}
		certificate, err := x509.ParseCertificate(block.Bytes)
		if err != nil {
			return nil, false
		}
		certificates = append(certificates, certificate)
	}
	return certificates, len(certificates) > 0
}

// issues says that parent is the issuer that child names: by the names, as every chain is read, and by the key identifiers when both have one. No signature is checked: this is the structure of the bundle and no claim that it is trusted.
func issues(parent, child *x509.Certificate) bool {
	if parent == child || !bytes.Equal(child.RawIssuer, parent.RawSubject) {
		return false
	}
	return len(child.AuthorityKeyId) == 0 || len(parent.SubjectKeyId) == 0 || bytes.Equal(child.AuthorityKeyId, parent.SubjectKeyId)
}

// leafAndChain picks the leaf of the certificates and says how many of them make its chain. Copies of one certificate count once. The leaf is the first certificate that issues none of the others, so that a bundle in either order, with
// the root or without it, has the same leaf; certificates that are unrelated to it are not part of its chain. The chain is the path from the leaf by the issuer that each names, up to a certificate that names itself or one whose issuer
// is not in the bundle. Its length is zero (not said) when the path is not clear: a certificate with two issuers in the bundle, or a path that comes back on itself.
func leafAndChain(read []*x509.Certificate) (leaf *x509.Certificate, length int) {
	unique := make([]*x509.Certificate, 0, len(read))
	for _, certificate := range read {
		if !slices.ContainsFunc(unique, func(seen *x509.Certificate) bool { return bytes.Equal(seen.Raw, certificate.Raw) }) {
			unique = append(unique, certificate)
		}
	}
	index := slices.IndexFunc(unique, func(candidate *x509.Certificate) bool {
		return !slices.ContainsFunc(unique, func(other *x509.Certificate) bool { return issues(candidate, other) })
	})
	if index < 0 {
		return unique[0], 0 // every certificate issues another: no leaf is clear, and no chain
	}
	leaf = unique[index]
	path := []*x509.Certificate{leaf}
	for current := leaf; !bytes.Equal(current.RawIssuer, current.RawSubject); {
		var issuers []*x509.Certificate
		for _, candidate := range unique {
			if issues(candidate, current) {
				issuers = append(issuers, candidate)
			}
		}
		switch {
		case len(issuers) == 0:
			return leaf, len(path)
		case len(issuers) > 1 || slices.Contains(path, issuers[0]):
			return leaf, 0
		}
		current = issuers[0]
		path = append(path, current)
	}
	return leaf, len(path)
}

// privateKeyMatches says whether the private key in a value is the private half of the leaf's public key. known is false when that cannot be said, and says nothing of why: there is no key block, a passphrase protects it, it is over a
// bound, it does not parse, or it is of a kind the leaf cannot have. Only the first private key block of the value is looked at, and the value is `tls.key` alone: a key found in `tls.crt` is no answer.
func privateKeyMatches(text string, leaf *x509.Certificate) (known, matches bool) {
	data, err := base64.StdEncoding.DecodeString(text)
	if err != nil {
		return false, false
	}
	defer clear(data)
	for blocks := 0; len(data) > 0 && blocks < maxPEMBlocks; blocks++ {
		var block *pem.Block
		block, data = pem.Decode(data)
		if block == nil {
			return false, false
		}
		if known, matches, isKey := compareKey(block, leaf); isKey {
			return known, matches
		}
	}
	return false, false
}

// compareKey compares one block with the leaf. isKey is false for a block that is no private key (EC PARAMETERS before the key, or anything else), which says nothing and is skipped. The block's bytes are cleared.
func compareKey(block *pem.Block, leaf *x509.Certificate) (known, matches, isKey bool) {
	defer clear(block.Bytes)
	switch block.Type {
	case "PRIVATE KEY", "RSA PRIVATE KEY", "EC PRIVATE KEY":
	default:
		return false, false, false
	}
	if block.Headers["DEK-Info"] != "" || strings.Contains(block.Headers["Proc-Type"], "ENCRYPTED") || !affordable(block) {
		return false, false, true
	}
	public, ok := publicHalfOf(block)
	if !ok {
		return false, false, true
	}
	same, comparable := leaf.PublicKey.(interface{ Equal(crypto.PublicKey) bool })
	return true, comparable && same.Equal(public), true
}

// affordable says whether a private key is within the bounds of what is parsed, from its encoding and before it is parsed: a size of the encoding, and for an RSA key the size of its modulus, which the encoding states.
func affordable(block *pem.Block) bool {
	if len(block.Bytes) > maxPrivateKeyDER {
		return false
	}
	switch block.Type {
	case "RSA PRIVATE KEY":
		return rsaBitsWithin(block.Bytes)
	case "PRIVATE KEY":
		var info struct {
			Version int
			Algo    pkix.AlgorithmIdentifier
			Key     []byte
		}
		if _, err := asn1.Unmarshal(block.Bytes, &info); err != nil {
			return false
		}
		defer clear(info.Key)
		if info.Algo.Algorithm.Equal(oidRSA) {
			return rsaBitsWithin(info.Key)
		}
	}
	return true
}

var oidRSA = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 1, 1}

// rsaBitsWithin reads the modulus that a PKCS#1 private key states first, and says whether it is within the bound.
func rsaBitsWithin(der []byte) bool {
	var key struct {
		Version int
		N       *big.Int
	}
	if _, err := asn1.Unmarshal(der, &key); err != nil || key.N == nil {
		return false
	}
	return key.N.BitLen() <= maxPrivateRSABits
}

// publicHalfOf is the public key of a private key block that is within the bounds, and nothing else of it.
func publicHalfOf(block *pem.Block) (crypto.PublicKey, bool) {
	var key any
	var err error
	switch block.Type {
	case "PRIVATE KEY":
		key, err = x509.ParsePKCS8PrivateKey(block.Bytes)
	case "RSA PRIVATE KEY":
		key, err = x509.ParsePKCS1PrivateKey(block.Bytes)
	default:
		key, err = x509.ParseECPrivateKey(block.Bytes)
	}
	signer, ok := key.(interface{ Public() crypto.PublicKey })
	if err != nil || !ok {
		return nil, false
	}
	return signer.Public(), true
}

// titleOf is what a name is called when it is named in a line: its common name, else its organization, else its organizational unit, else the whole name as it is written, with nothing in it that a page cannot draw as it is. The text is cut
// to what a fact may hold.
func titleOf(name pkix.Name, raw []byte) string {
	for _, values := range [...][]string{{name.CommonName}, name.Organization, name.OrganizationalUnit} {
		if len(values) != 0 && values[0] != "" {
			return fit(plain(values[0]))
		}
	}
	if len(raw) == 0 || name.String() == "" {
		return "No name"
	}
	return fit(plain(name.String()))
}

// plain writes text so that a page can draw it as it is: a byte that is not text, a control character and a character that reorders the text around it are written as an escape, so that a name cannot hide what it says.
func plain(text string) string {
	var out strings.Builder
	for i := 0; i < len(text); {
		r, size := utf8.DecodeRuneInString(text[i:])
		switch {
		case r == utf8.RuneError && size == 1:
			fmt.Fprintf(&out, `\x%02X`, text[i])
		case unicode.IsControl(r) || reorders(r):
			fmt.Fprintf(&out, `\u{%X}`, r)
		default:
			out.WriteRune(r)
		}
		i += size
	}
	return out.String()
}

// reorders says whether a character changes the direction of the text around it.
func reorders(r rune) bool {
	return r == 0x061C || r == 0x200E || r == 0x200F || (r >= 0x202A && r <= 0x202E) || (r >= 0x2066 && r <= 0x2069)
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
