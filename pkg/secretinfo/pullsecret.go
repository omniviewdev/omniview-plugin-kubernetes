package secretinfo

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"net/url"
	"slices"
	"strings"

	"github.com/omniview/kubernetes/pkg/safetext"
)

// MaxRegistries is how many registries of a pull Secret are described: the rest are counted. A Secret holds at most 1 MiB, and an account that pulls from every region of a cloud registry has a few dozen.
const MaxRegistries = 200

// maxServerBytes cuts the name of a registry or of a user: a longer text is not one.
const maxServerBytes = 253

// What an entry holds to sign in with.
const (
	// CredentialPassword: a username and a password (or an `auth` value that holds both).
	CredentialPassword = "password"
	// CredentialToken: an identity token or a registry token, and no password.
	CredentialToken = "token"
	// CredentialNone: the entry has nothing to sign in with.
	CredentialNone = "none"
)

// What is wrong with an entry.
const (
	// EntryBadAuth: the `auth` value is not the base64 of `username:password`.
	EntryBadAuth = "bad-auth"
)

// What is wrong with the Secret as a whole.
const (
	// ProblemEmpty: the key holds nothing.
	ProblemEmpty = "empty"
	// ProblemInvalidJSON: the key does not hold a JSON object.
	ProblemInvalidJSON = "invalid-json"
	// ProblemNoRegistries: the key is JSON and names no registry.
	ProblemNoRegistries = "no-registries"
)

// Registry is a registry a pull Secret has an entry for. It holds nothing secret.
type Registry struct {
	// Server is the entry's key as it is written, the way a container runtime matches an image to it (`https://index.docker.io/v1/`, `ghcr.io`).
	Server string `json:"server"`
	// Host is the host and port of Server, lower case, with the scheme and the path taken off.
	Host string `json:"host"`
	// Username is the user the entry signs in as: the `username` member, or the user part of `auth`. A user name is not a credential; the password and what stands for one are never read out.
	Username   string `json:"username,omitempty"`
	Credential string `json:"credential"`
	// Problem says what is wrong with the entry, when something is.
	Problem string `json:"problem,omitempty"`
}

// PullSecret is what a pull Secret's key says.
type PullSecret struct {
	Registries []Registry `json:"registries"`
	// Omitted is how many registries were left out beyond the limit.
	Omitted int    `json:"omitted,omitempty"`
	Problem string `json:"problem,omitempty"`
}

// entry is the members of an entry that are read. The struct is local: it holds the password for as long as the parse takes, and nothing outlives it.
type entry struct {
	Username      string `json:"username"`
	Password      string `json:"password"`
	Auth          string `json:"auth"`
	IdentityToken string `json:"identitytoken"`
	RegistryToken string `json:"registrytoken"`
}

// ParsePullSecret describes the value of the `.dockerconfigjson` key of a pull Secret (an `auths` object), or of the `.dockercfg` key of an older one (the registries at the top level).
func ParsePullSecret(data []byte, legacy bool) PullSecret {
	result := PullSecret{Registries: []Registry{}}
	if len(bytes.TrimSpace(data)) == 0 {
		result.Problem = ProblemEmpty
		return result
	}
	var top map[string]json.RawMessage
	if err := json.Unmarshal(data, &top); err != nil || top == nil {
		result.Problem = ProblemInvalidJSON
		return result
	}
	entries := top
	if !legacy {
		entries = nil
		if raw, found := top["auths"]; found {
			if err := json.Unmarshal(raw, &entries); err != nil {
				result.Problem = ProblemInvalidJSON
				return result
			}
		}
	}
	if len(entries) == 0 {
		result.Problem = ProblemNoRegistries
		return result
	}

	servers := make([]string, 0, len(entries))
	for server := range entries {
		servers = append(servers, server)
	}
	slices.Sort(servers)
	for i, server := range servers {
		if i >= MaxRegistries {
			result.Omitted = len(servers) - MaxRegistries
			break
		}
		result.Registries = append(result.Registries, describeEntry(server, entries[server]))
	}
	return result
}

// describeEntry says what an entry is, and reads nothing out of it that could sign in as it.
func describeEntry(server string, raw json.RawMessage) Registry {
	described := Registry{Server: text(server), Host: hostOf(server), Credential: CredentialNone}
	var read entry
	if err := json.Unmarshal(raw, &read); err != nil {
		return described
	}
	user, hasPassword := read.Username, read.Password != ""
	if read.Auth != "" {
		decoded, err := base64.StdEncoding.DecodeString(strings.TrimSpace(read.Auth))
		name, secret, found := strings.Cut(string(decoded), ":")
		if err != nil || !found {
			described.Problem = EntryBadAuth
		} else {
			if user == "" {
				user = name
			}
			hasPassword = hasPassword || secret != ""
		}
	}
	described.Username = text(user)
	switch {
	case hasPassword:
		described.Credential = CredentialPassword
	case read.IdentityToken != "" || read.RegistryToken != "":
		described.Credential = CredentialToken
	}
	return described
}

// hostOf is the host of a registry's name: `https://Index.Docker.io/v1/` is `index.docker.io`, and `ghcr.io:443/org` is `ghcr.io:443`.
func hostOf(server string) string {
	if strings.Contains(server, "://") {
		if parsed, err := url.Parse(server); err == nil && parsed.Host != "" {
			return text(strings.ToLower(parsed.Host))
		}
	}
	host, _, _ := strings.Cut(server, "/")
	return text(strings.ToLower(host))
}

// text is at most maxServerBytes of a text that a page can draw as it is.
func text(s string) string { return safetext.Printable(safetext.Limit(s, maxServerBytes)) }
