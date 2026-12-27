package manifests

import (
	"regexp"
	"strings"
)

// useOf answers "login" for a Secret whose keys look like what a person logs in with, "other" for one that only
// machines read, and "secret" for the rest. It looks at the type and at the names of the keys, and at no value.
func useOf(e *Entry) string {
	if e.Kind != "Secret" || e.APIVersion != "v1" {
		return ""
	}
	switch kind, _ := e.Fields["type"].(string); kind {
	case "", "Opaque":
	case "kubernetes.io/basic-auth":
		return "login"
	default:
		if strings.HasPrefix(kind, "kubernetes.io/") || strings.HasPrefix(kind, "bootstrap.kubernetes.io/") {
			return "other"
		}
	}
	for _, part := range []string{"data", "stringData"} {
		keys, _ := e.Fields[part].(map[string]any)
		for key := range keys {
			if loginKey.MatchString(key) {
				return "login"
			}
		}
	}
	return "secret"
}

var loginKey = regexp.MustCompile(`(?i)user|login|pass|pwd|token|key|url|uri|dsn`)
