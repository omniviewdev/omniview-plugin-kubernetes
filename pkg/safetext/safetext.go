// Package safetext makes text that came from somewhere else (a certificate's subject, a registry's name, a token's claim) text that a page can draw as it is and a person can read as it is.
//
// A value that a person did not write is written by whoever made it, and it can be made to say one thing and look like another: a NUL in a name ends it for a C program and is invisible on a page (`www.example.com\0.evil.com`), a right-to-left override
// reorders what follows it (`safe\u202Eelif.exe`), a zero-width space makes two names that look the same differ, and a byte that is no UTF-8 cannot be drawn at all. Such a character is written here as an escape that shows what it is, so that the text says
// what is in the value.
package safetext

import (
	"fmt"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Printable is the text with every byte that is no UTF-8, every control character and every character that is invisible or reorders text written as an escape: `\xNN` for a byte or a character below U+0080, `\uNNNN` and `\UNNNNNNNN` above it. Text that needs
// no escape is returned as it is, with no copy.
func Printable(s string) string {
	plain := utf8.ValidString(s)
	if plain {
		for _, r := range s {
			if !isPlain(r) {
				plain = false
				break
			}
		}
	}
	if plain {
		return s
	}

	var b strings.Builder
	for i := 0; i < len(s); {
		r, size := utf8.DecodeRuneInString(s[i:])
		switch {
		case r == utf8.RuneError && size <= 1:
			fmt.Fprintf(&b, `\x%02X`, s[i])
			i++
			continue
		case r < 0x80 && !isPlain(r):
			fmt.Fprintf(&b, `\x%02X`, r)
		case !isPlain(r) && r <= 0xFFFF:
			fmt.Fprintf(&b, `\u%04X`, r)
		case !isPlain(r):
			fmt.Fprintf(&b, `\U%08X`, r)
		default:
			b.WriteRune(r)
		}
		i += size
	}
	return b.String()
}

// isPlain is whether a character may be drawn as it is.
func isPlain(r rune) bool {
	if r == utf8.RuneError || r < 0x20 || r == 0x7f {
		return false
	}
	if unicode.Is(unicode.Cc, r) || unicode.Is(unicode.Cf, r) || unicode.Is(unicode.Zl, r) || unicode.Is(unicode.Zp, r) {
		return false
	}
	return !unicode.Is(unicode.Co, r) && !unicode.Is(unicode.Cs, r)
}

// Limit is at most n bytes of the text, cut at a character and not in the middle of one.
func Limit(s string, n int) string {
	if len(s) <= n {
		return s
	}
	cut := n
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}
