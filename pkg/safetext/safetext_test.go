package safetext

import (
	"testing"
	"unicode/utf8"

	"github.com/stretchr/testify/assert"
)

func TestPrintableLeavesTextAloneAndEscapesWhatCouldHideIt(t *testing.T) {
	for name, tc := range map[string]struct{ in, out string }{
		"plain ascii":              {"shop.example.com", "shop.example.com"},
		"unicode letters":          {"Zürich 東京 😀", "Zürich 東京 😀"},
		"a tab":                    {"a\tb", `a\x09b`},
		"a newline":                {"a\nb", `a\x0Ab`},
		"a NUL: www.a.com\\0.evil": {"www.a.com\x00.evil.com", `www.a.com\x00.evil.com`},
		"a delete":                 {"a\x7fb", `a\x7Fb`},
		"a C1 control":             {"a\u0085b", `a\u0085b`},
		"a right-to-left override": {"safe\u202Eelif.exe", `safe\u202Eelif.exe`},
		"a zero-width space":       {"pay\u200Bpal", `pay\u200Bpal`},
		"a line separator":         {"a\u2028b", `a\u2028b`},
		"an isolate":               {"a\u2066b", `a\u2066b`},
		"a byte order mark":        {"a\ufeffb", `a\uFEFFb`},
		"invalid UTF-8":            {"a\xffb\xc3", `a\xFFb\xC3`},
		"a replacement character":  {"a\uFFFDb", `a\uFFFDb`},
		"a private use character":  {"a\uE000b", `a\uE000b`},
		"a private use plane 15":   {"a\U000F0000b", `a\U000F0000b`},
		"empty":                    {"", ""},
	} {
		assert.Equal(t, tc.out, Printable(tc.in), name)
	}
}

func TestWhatPrintableMakesIsAlwaysValidTextWithNothingHiddenInIt(t *testing.T) {
	for _, in := range []string{"a\x00\x01\x02", "\xff\xfe\xfd", "\u202a\u202b\u202c\u202d\u202e", "mixed \xc3 and \u200b and \u0007", "\xed\xa0\x80"} {
		out := Printable(in)
		assert.True(t, utf8.ValidString(out), in)
		for _, r := range out {
			assert.False(t, r < 0x20 || r == 0x7f || (r >= 0x80 && r <= 0x9f) || (r >= 0x200b && r <= 0x200f) || (r >= 0x202a && r <= 0x202e) || r == utf8.RuneError, "%q: %U", out, r)
		}
		assert.Equal(t, out, Printable(out), "an escape is plain text, and escaping it again changes nothing")
	}
}

func TestLimitCutsAtACharacter(t *testing.T) {
	assert.Equal(t, "ab", Limit("abc", 2))
	assert.Equal(t, "é", Limit("éé", 2), "two bytes make one character")
	assert.Equal(t, "é", Limit("éé", 3), "the cut does not split the second one")
	assert.Equal(t, "abc", Limit("abc", 10))
	assert.Equal(t, "", Limit("éé", 1), "a character that does not fit is not half written")
}
