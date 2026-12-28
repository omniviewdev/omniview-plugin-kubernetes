package certinfo

import "github.com/omniview/kubernetes/pkg/safetext"

const upperHex = "0123456789ABCDEF"

// hexOf is the bytes as upper case hex with no separators.
func hexOf(b []byte) string {
	out := make([]byte, len(b)*2)
	for i, c := range b {
		out[i*2] = upperHex[c>>4]
		out[i*2+1] = upperHex[c&0x0f]
	}
	return string(out)
}

// rawText is bytes that are meant as text and are not known to be UTF-8, as a page can draw them: a name a certificate carries is the name a person reads, with nothing hidden in it.
func rawText(b []byte) string {
	return safetext.Printable(string(b))
}
