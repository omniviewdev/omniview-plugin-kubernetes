package secretinfo

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"math"
	"strings"
)

// maxAudiences is how many audiences of a token are listed. A token is made for a few.
const maxAudiences = 8

// What is wrong with a token.
const (
	// TokenEmpty: the key holds nothing.
	TokenEmpty = "empty"
	// TokenNotAToken: the key does not hold a JWT: three parts, the first two base64url JSON objects.
	TokenNotAToken = "not-a-token"
)

// Token is what a service account token says of itself in its claims. It is the claims and nothing else: the token, its signature and any part of them are never in it, and the signature is not checked (this says what the token claims, not whether the cluster would
// accept it).
type Token struct {
	// Algorithm is the algorithm the header says the token is signed with.
	Algorithm string `json:"algorithm,omitempty"`
	Issuer    string `json:"issuer,omitempty"`
	// Subject is who the token is for, as the API server names it (`system:serviceaccount:<namespace>:<name>`).
	Subject  string   `json:"subject,omitempty"`
	Audience []string `json:"audience,omitempty"`
	// Namespace, ServiceAccount and ServiceAccountUID say which account the token is for.
	Namespace         string `json:"namespace,omitempty"`
	ServiceAccount    string `json:"serviceAccount,omitempty"`
	ServiceAccountUID string `json:"serviceAccountUid,omitempty"`
	// SecretName is the Secret a long-lived token says it is kept in.
	SecretName string `json:"secretName,omitempty"`
	// IssuedAt, NotBefore and ExpiresAt are instants in milliseconds since the epoch, each absent when the token does not say it. A token with no expiry is one that never ends: the long-lived tokens of Secrets are that.
	IssuedAt  int64  `json:"issuedAt,omitempty"`
	NotBefore int64  `json:"notBefore,omitempty"`
	ExpiresAt int64  `json:"expiresAt,omitempty"`
	Problem   string `json:"problem,omitempty"`
}

// maxInstant bounds the seconds of a claim that is read as an instant: a number past it is not a time (it would be a year beyond 33,000).
const maxInstant = 1e12

// ParseServiceAccountToken says what a service account token claims. It splits the token, reads its header and its claims, and drops it.
func ParseServiceAccountToken(data []byte) Token {
	token := bytes.TrimSpace(data)
	if len(token) == 0 {
		return Token{Problem: TokenEmpty}
	}
	parts := bytes.Split(token, []byte("."))
	if len(parts) != 3 {
		return Token{Problem: TokenNotAToken}
	}
	header, headerOK := segment(parts[0])
	claims, claimsOK := segment(parts[1])
	if !headerOK || !claimsOK {
		return Token{Problem: TokenNotAToken}
	}

	read := Token{Algorithm: stringClaim(header, "alg"), Issuer: stringClaim(claims, "iss"), Subject: stringClaim(claims, "sub")}
	switch audience := claims["aud"].(type) {
	case string:
		read.Audience = []string{text(audience)}
	case []any:
		for i, item := range audience {
			if name, isString := item.(string); isString && i < maxAudiences {
				read.Audience = append(read.Audience, text(name))
			}
		}
	}
	read.Namespace = stringClaim(claims, "kubernetes.io/serviceaccount/namespace")
	read.ServiceAccount = stringClaim(claims, "kubernetes.io/serviceaccount/service-account.name")
	read.ServiceAccountUID = stringClaim(claims, "kubernetes.io/serviceaccount/service-account.uid")
	read.SecretName = stringClaim(claims, "kubernetes.io/serviceaccount/secret.name")
	// A token the API server issues now says the same under one claim.
	if bound, isMap := claims["kubernetes.io"].(map[string]any); isMap {
		if read.Namespace == "" {
			read.Namespace = stringClaim(bound, "namespace")
		}
		if account, isAccount := bound["serviceaccount"].(map[string]any); isAccount {
			if read.ServiceAccount == "" {
				read.ServiceAccount = stringClaim(account, "name")
			}
			if read.ServiceAccountUID == "" {
				read.ServiceAccountUID = stringClaim(account, "uid")
			}
		}
	}
	read.IssuedAt, read.NotBefore, read.ExpiresAt = instantClaim(claims, "iat"), instantClaim(claims, "nbf"), instantClaim(claims, "exp")
	return read
}

// segment reads one part of a token: base64url (the padding is allowed though a token has none) of a JSON object.
func segment(part []byte) (map[string]any, bool) {
	decoded, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(string(part), "="))
	if err != nil {
		return nil, false
	}
	var object map[string]any
	if err = json.Unmarshal(decoded, &object); err != nil || object == nil {
		return nil, false
	}
	return object, true
}

func stringClaim(claims map[string]any, name string) string {
	value, _ := claims[name].(string)
	return text(value)
}

// instantClaim reads a claim that is a time in seconds as milliseconds, or none for a claim that is absent or is no time.
func instantClaim(claims map[string]any, name string) int64 {
	seconds, isNumber := claims[name].(float64)
	if !isNumber || math.IsNaN(seconds) || seconds <= 0 || seconds > maxInstant {
		return 0
	}
	return int64(seconds * 1000)
}
