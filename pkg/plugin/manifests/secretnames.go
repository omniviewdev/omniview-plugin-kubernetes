package manifests

import (
	"regexp"
	"slices"
	"strings"
)

// PlainName is a name in small letters, without what stands between its words.
func PlainName(name string) string { return notPlain.ReplaceAllString(strings.ToLower(name), "") }

var (
	notPlain    = regexp.MustCompile(`[^a-z0-9]`)
	wordsInName = regexp.MustCompile(`[A-Z]?[a-z]+|[A-Z]+|[0-9]+`)
	// shortWords ends one of capitals where the next word begins: `PINCode`.
	shortWords = regexp.MustCompile(`([A-Z]+)([A-Z][a-z])`)

	secretPart = regexp.MustCompile(`password|passwd|passphrase|passcode|secret|token|credential|creds|apikey|privatekey|license|licence|htpasswd|connectionstring|connectionurl|brokerurl`)
	secretEnd  = regexp.MustCompile(`(keys?|dsn|pass|pwd|pw|pin|otp|psk|salt|seed|cookie|jwt|keytab|keystore)$`)
	secretWord = regexp.MustCompile(`^(keys?|dsn|pass|pwd|pw|pin|otp|psk|salt|seed|cookie|jwt)$`)
)

// SecretName says that a name alone tells that nobody may hand on what it holds, or what lies below it. It knows no exceptions: a
// `secretName` holds no secret, but a `secretId` can.
func SecretName(name string) bool {
	squashed := PlainName(name)
	return secretPart.MatchString(squashed) || secretEnd.MatchString(squashed) || slices.ContainsFunc(WordsOf(name), secretWord.MatchString)
}

// WordsOf are the words of a name, in small letters.
func WordsOf(name string) []string {
	words := wordsInName.FindAllString(shortWords.ReplaceAllString(name, "$1 $2"), -1)
	for i := range words {
		words[i] = strings.ToLower(words[i])
	}
	return words
}
