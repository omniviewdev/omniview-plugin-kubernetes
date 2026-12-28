package certinfo

import (
	"crypto/x509"
	"errors"
	"slices"
)

// member is a certificate of a bundle: its block, its standard-library form (for the signatures) and what is said of it.
type member struct {
	block int
	cert  *x509.Certificate
	said  *Certificate
}

// canSign is whether a certificate may sign certificates, by what it says: a version 3 certificate needs basic constraints that say CA, and key usage, when stated, needs certificate signing. (A version 1 certificate says neither, and old roots are that.)
func canSign(cert *x509.Certificate) bool {
	if cert.Version >= 3 && (!cert.BasicConstraintsValid || !cert.IsCA) {
		return false
	}
	return cert.KeyUsage == 0 || cert.KeyUsage&x509.KeyUsageCertSign != 0
}

// verdict is what checking a signature says.
type verdict int

const (
	// verified: the signature verifies with the key.
	verified verdict = iota
	// refused: it does not.
	refused
	// unchecked: this package cannot tell, because the standard library does not check the algorithm (a key restricted to RSASSA-PSS, a signature with MD5): it says nothing of whether the signature is good.
	unchecked
)

// verify checks the signature of a certificate against the key of another: nothing but the signature, not the name, the constraints or the time.
func verify(child, parent *x509.Certificate) verdict {
	err := parent.CheckSignature(child.SignatureAlgorithm, child.RawTBSCertificate, child.Signature)
	if err == nil {
		return verified
	}
	var insecure x509.InsecureAlgorithmError
	if errors.Is(err, x509.ErrUnsupportedAlgorithm) || errors.As(err, &insecure) {
		return unchecked
	}
	return refused
}

// chainOf says how the certificates of a bundle relate: for each, whether a certificate of the bundle issued it; then, from the certificate that issues none, the chain it is the leaf of, and whether the bundle lists it in the order a TLS server sends it.
// It looks at the bundle and at nothing else: no trust store, no clock, no network. A chain that ends where the root should be is the normal case, not a fault: servers leave the root out.
func chainOf(members []member) *Chain {
	if len(members) == 0 {
		return nil
	}
	bySubject := map[string][]int{}
	firstOf := make([]int, len(members)) // the first member that is this certificate: a copy of a certificate is not another certificate
	seen := map[string]int{}
	for position, m := range members {
		subject := string(m.cert.RawSubject)
		bySubject[subject] = append(bySubject[subject], position)
		fingerprint := m.said.Fingerprints.SHA256
		if first, copied := seen[fingerprint]; copied {
			firstOf[position] = first
			continue
		}
		seen[fingerprint] = position
		firstOf[position] = position
	}

	chain := &Chain{Links: make([]Link, len(members)), Leaves: []int{}}
	issuedBy := make([]int, len(members)) // the position of the member that issued each, or -1
	for position := range members {
		issuedBy[position] = -1
		chain.Links[position] = linkOf(members, bySubject, position, &issuedBy[position])
	}

	issuers := map[int]bool{}
	for _, issuer := range issuedBy {
		if issuer >= 0 {
			issuers[firstOf[issuer]] = true
		}
	}
	var leaves, endEntities []int
	for position, m := range members {
		if firstOf[position] != position || issuers[position] {
			continue
		}
		leaves = append(leaves, position)
		if !m.said.CA {
			endEntities = append(endEntities, position)
		}
		chain.Leaves = append(chain.Leaves, m.block)
	}

	chain.Problems = problemsOf(members, firstOf, chain.Links)

	// One chain: from the only leaf, or from the only certificate that is no authority.
	leaf := -1
	switch {
	case len(leaves) == 1:
		leaf = leaves[0]
	case len(endEntities) == 1:
		leaf = endEntities[0]
	}
	if leaf < 0 {
		chain.Order = OrderSet
		return chain
	}

	path := pathFrom(leaf, issuedBy, firstOf)
	onPath := map[int]bool{}
	for _, position := range path {
		chain.Path = append(chain.Path, members[position].block)
		onPath[position] = true
	}
	switch {
	case len(members) == 1:
		chain.Order = OrderSingle
	case slices.IsSorted(path):
		chain.Order = OrderLeafFirst
	case slices.IsSorted(reversed(path)):
		chain.Order = OrderRootFirst
	default:
		chain.Order = OrderScrambled
	}
	if chain.Order == OrderRootFirst || chain.Order == OrderScrambled {
		chain.Problems = append(chain.Problems, Problem{Code: ProblemOutOfOrder, Blocks: slices.Clone(chain.Path)})
	}

	var unrelated []int
	for position, m := range members {
		if !onPath[firstOf[position]] {
			unrelated = append(unrelated, m.block)
		}
	}
	if len(unrelated) > 0 {
		chain.Problems = append(chain.Problems, Problem{Code: ProblemUnrelated, Blocks: unrelated})
	}
	return chain
}

func reversed(positions []int) []int {
	out := slices.Clone(positions)
	slices.Reverse(out)
	return out
}

// linkOf finds who issued the certificate at a position. A certificate that is its own issuer and verifies with its own key is self-signed. For any other the candidates are the certificates whose subject is its issuer, by the bytes (the way the standard
// library's own path building compares names), and the first whose key verifies the signature is its issuer. issuedBy is set to its position.
func linkOf(members []member, bySubject map[string][]int, position int, issuedBy *int) Link {
	m := members[position]
	link := Link{Block: m.block, Status: LinkIssuerAbsent}
	candidates := bySubject[string(m.cert.RawIssuer)]
	if len(candidates) == 0 {
		return link
	}
	selfVerdict := refused
	if slices.Contains(candidates, position) {
		if selfVerdict = verify(m.cert, m.cert); selfVerdict == verified {
			link.Status = LinkSelfSigned
			return link
		}
	}
	firstOther, firstUnchecked := -1, -1
	if selfVerdict == unchecked {
		firstUnchecked = position
	}
	for _, candidate := range candidates {
		if candidate == position {
			continue
		}
		if firstOther < 0 {
			firstOther = candidate
		}
		switch verify(m.cert, members[candidate].cert) {
		case verified:
			issuer := members[candidate].block
			link.Issuer = &issuer
			link.Status = LinkSigned
			if !canSign(members[candidate].cert) {
				link.Status = LinkIssuerNotCA
			}
			*issuedBy = candidate
			return link
		case unchecked:
			if firstUnchecked < 0 {
				firstUnchecked = candidate
			}
		case refused:
		}
	}
	// There are certificates with its issuer's name and none of them is shown to have signed it: either this package cannot check the signature, or it was not signed by them (or it is its own issuer and its signature is not its own).
	var issuer int
	switch {
	case firstUnchecked >= 0:
		issuer, link.Status = members[firstUnchecked].block, LinkUnverified
	case firstOther >= 0:
		issuer, link.Status = members[firstOther].block, LinkBadSignature
	default:
		issuer, link.Status = m.block, LinkBadSignature
	}
	link.Issuer = &issuer
	return link
}

// pathFrom follows the issuers from a position upward, and stops at the end or at a certificate it has been at.
func pathFrom(leaf int, issuedBy, firstOf []int) []int {
	path := []int{leaf}
	seen := map[int]bool{leaf: true}
	for next := issuedBy[leaf]; next >= 0; next = issuedBy[next] {
		next = firstOf[next]
		if seen[next] {
			break
		}
		path = append(path, next)
		seen[next] = true
	}
	return path
}

// problemsOf lists what is wrong with how the certificates fit together, apart from their order: copies of one certificate, a certificate that was not signed by the one that has its issuer's name, and one signed by a certificate that may not sign.
func problemsOf(members []member, firstOf []int, links []Link) []Problem {
	var problems []Problem
	var copies []int
	for position, m := range members {
		if firstOf[position] != position {
			copies = append(copies, m.block)
		}
	}
	if len(copies) > 0 {
		problems = append(problems, Problem{Code: ProblemDuplicate, Blocks: copies})
	}
	for position, link := range links {
		if firstOf[position] != position {
			continue
		}
		switch link.Status {
		case LinkBadSignature:
			problems = append(problems, Problem{Code: ProblemBadSignature, Blocks: []int{link.Block, *link.Issuer}})
		case LinkIssuerNotCA:
			problems = append(problems, Problem{Code: ProblemIssuerNotCA, Blocks: []int{link.Block, *link.Issuer}})
		case LinkSelfSigned, LinkSigned, LinkIssuerAbsent, LinkUnverified:
		}
	}
	return problems
}
