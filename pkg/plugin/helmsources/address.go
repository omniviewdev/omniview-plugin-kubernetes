package helmsources

import (
	"crypto/sha256"
	"encoding/hex"
	"net"
	neturl "net/url"
	"path"
	"regexp"
	"slices"
	"strings"

	"golang.org/x/net/idna"
)

const (
	repositoryKind = "repository"
	registryKind   = "registry"
	maxAddress     = 2048
)

// target is an address that a person typed, in the one form that is stored.
type target struct {
	// kind is empty when the address does not say it.
	kind string
	// address has a scheme, a lower case host and no slash at its end.
	address string
	host    string // With the port.
	path    string // Without slashes around it.
	// version is the tag or the digest that stood behind the address of a chart. The source has every version.
	version string
}

func (t target) hostname() string {
	parsed, err := neturl.Parse(t.address)
	if err != nil {
		return ""
	}
	return parsed.Hostname()
}

// as is the same place with the scheme of a kind.
func (t target) as(kind string) target {
	out := t
	out.kind = kind
	scheme := "https"
	switch {
	case kind == registryKind:
		scheme = "oci"
		if place, version := withoutTag(t.path); version != "" {
			out.path, out.version = place, version
		}
	case strings.HasPrefix(t.address, "http://"):
		scheme = "http"
	}
	out.address = strings.TrimSuffix(scheme+"://"+t.host+"/"+out.path, "/")
	return out
}

// withoutTag cuts the version or the digest off the path of a chart: a source has every version.
func withoutTag(place string) (path, version string) {
	name := strings.LastIndexByte(place, '/') + 1
	if at := strings.IndexAny(place[name:], ":@"); at >= 0 {
		return place[:name+at], place[name+at+1:]
	}
	return place, ""
}

// place is the host and the path, by which registries are told apart.
func (t target) place() string { return strings.TrimSuffix(t.host+"/"+t.path, "/") }

// idOfRegistry shows no token. The hash tells two places apart whose addresses are shown alike.
func idOfRegistry(place string) string {
	shown := maskPath(place, true)
	if shown == place {
		return "oci:" + place
	}
	sum := sha256.Sum256([]byte(place))
	return "oci:" + shown + "~" + hex.EncodeToString(sum[:6])
}

const mask = "***"

var (
	goodVersion = regexp.MustCompile(`^v?\d{1,8}((alpha|beta|rc)\d+)?$`)
	tokenStart  = regexp.MustCompile(`^(gh[a-z]_|github_pat_|glpat-|xox[a-z]-|npm_|hv[sb]\.|AKIA|eyJ)`)
	shortNames  = regexp.MustCompile(`k8s|k3s|e2e|i18n|l10n`)
	words       = regexp.MustCompile(`[A-Za-z0-9]+`)
	syllables   = regexp.MustCompile(`[0-9]+|[A-Z]+[a-z]*|[a-z]+`)
	vowel       = regexp.MustCompile(`(?i)[aeiouy]`)
	consonants  = regexp.MustCompile(`(?i)[b-df-hj-np-tv-xz]{5}`)
	digits      = regexp.MustCompile(`^[0-9]+$`)
	tokenPlaces = []string{"token", "tokens", "key", "secret", "auth"}
)

// isName says that a part of a path reads like words, versions and numbers. Everything else can be a token, which some
// servers take there in place of a login. Nobody can tell the two apart in every case.
func isName(part string) bool {
	for _, word := range words.FindAllString(part, -1) {
		if len(word) <= 4 || goodVersion.MatchString(word) {
			continue
		}
		text, numbers := 0, 0
		for _, one := range syllables.FindAllString(shortNames.ReplaceAllString(word, ""), -1) {
			if digits.MatchString(one) {
				if numbers++; numbers > 2 || len(one) > 4 {
					return false
				}
				continue
			}
			if text++; text > 5 || len(one) < 2 || len(one) > 20 || !vowel.MatchString(one) || consonants.MatchString(one) {
				return false
			}
		}
	}
	return true
}

// maskPath replaces the parts of a path that are tokens by their beginning, or by the part before them, such as
// /token/…. strict also replaces those that only can be one.
func maskPath(place string, strict bool) string {
	parts := strings.Split(place, "/")
	out := slices.Clone(parts)
	for i, part := range parts {
		if i == 0 || part == "" {
			continue // The host.
		}
		if tokenStart.MatchString(part) || slices.Contains(tokenPlaces, strings.ToLower(parts[i-1])) || strict && !isName(part) {
			out[i] = mask
		}
	}
	return strings.Join(out, "/")
}

// readAddress takes what a person typed, or says in one short sentence what is wrong with it.
func readAddress(text string) (target, string) {
	text = strings.TrimSpace(text)
	if text == "" {
		return target{}, "Enter an address."
	}
	if len(text) > maxAddress {
		return target{}, "The address is too long."
	}
	if strings.Contains(text, mask) {
		return target{}, "Enter the whole address."
	}
	named := strings.Contains(text, "://")
	if !named {
		text = "https://" + text
	}
	parsed, err := neturl.Parse(text)
	if err != nil || parsed.Hostname() == "" || parsed.Opaque != "" {
		return target{}, "This is no address."
	}
	scheme := strings.ToLower(parsed.Scheme)
	switch {
	case scheme != "oci" && scheme != "https" && scheme != "http":
		return target{}, "Use https, http or oci."
	case parsed.User != nil:
		return target{}, "Leave the login out of the address."
	case parsed.RawQuery != "" || parsed.Fragment != "" || strings.HasSuffix(text, "?"):
		return target{}, "Leave the query out of the address."
	case strings.Contains(parsed.EscapedPath(), "%"):
		return target{}, "This is no address."
	}
	name := strings.ToLower(parsed.Hostname())
	if net.ParseIP(name) == nil {
		// A name in other letters is kept and shown the way that it is asked for, so none looks like another.
		if name, err = idna.Lookup.ToASCII(name); err != nil {
			return target{}, "This is no address."
		}
	}
	host := name
	if strings.Contains(name, ":") {
		host = "[" + name + "]"
	}
	own := "443"
	if scheme == "http" {
		own = "80"
	}
	if port := parsed.Port(); port != "" && port != own {
		host += ":" + port
	}
	place := strings.Trim(path.Clean("/"+parsed.Path), "/")
	version := ""
	if scheme == "oci" {
		place, version = withoutTag(place)
	} else {
		place = strings.TrimSuffix(strings.TrimSuffix(place, "index.yaml"), "/")
	}
	out := target{host: host, path: place, version: version}
	switch {
	case scheme == "oci":
		out.kind = registryKind
	case !named:
	case scheme == "http":
		out.kind = repositoryKind
	}
	out.address = strings.TrimSuffix(scheme+"://"+host+"/"+place, "/")
	if out.kind == registryKind && place != strings.ToLower(place) {
		return target{}, "The path of a registry has small letters."
	}
	return out, ""
}

// openAddress is a stored address without its login and its query. Its path can still have a token.
func openAddress(address string) string {
	parsed, err := neturl.Parse(address)
	if err != nil {
		return "" // Nobody knows which part of it is a password.
	}
	parsed.User, parsed.RawQuery, parsed.ForceQuery, parsed.Fragment = nil, "", false, ""
	return parsed.String()
}

// PublicAddress is an address as anybody may see it, also an agent: without its login, its query and everything in its
// path that can be a token.
func PublicAddress(address string) string { return masked(address, true) }

// AddressMark is a hash that tells one address from another without showing it: two that are masked alike differ. The
// login and the query are no part of it. A link has it beside the name of a source, because another one can take the name.
func AddressMark(address string) string {
	sum := sha256.Sum256([]byte(openAddress(address)))
	return hex.EncodeToString(sum[:8])
}

// personAddress has the parts that only can be a token, for the person whose source it is.
func personAddress(address string) string { return masked(address, false) }

func masked(address string, strict bool) string {
	scheme, rest, found := strings.Cut(openAddress(address), "://")
	if !found {
		return maskPath("/"+scheme, strict)[1:]
	}
	return scheme + "://" + maskPath(rest, strict)
}

// Within says that an address is home or below it. A login that was stored for home goes nowhere else.
func Within(home, address *neturl.URL) bool {
	if !sameOrigin(home, address) {
		return false
	}
	above := strings.TrimSuffix(path.Clean("/"+home.Path), "/")
	return strings.HasPrefix(path.Clean("/"+address.Path)+"/", above+"/")
}

// withoutLogin keeps the query, because a server can need it.
func withoutLogin(address string) string {
	parsed, err := neturl.Parse(address)
	if err != nil || parsed.User == nil {
		return address
	}
	parsed.User = nil
	return parsed.String()
}

func sameServer(a, b string) bool {
	first, err := neturl.Parse(a)
	if err != nil {
		return false
	}
	second, err := neturl.Parse(b)
	return err == nil && sameOrigin(first, second)
}

func sameOrigin(first, second *neturl.URL) bool {
	return first.Scheme == second.Scheme && portOf(first) == portOf(second) && strings.EqualFold(first.Hostname(), second.Hostname())
}

func portOf(address *neturl.URL) string {
	if port := address.Port(); port != "" {
		return port
	}
	if address.Scheme == "http" {
		return "80"
	}
	return "443"
}

func onThisMachine(name string) bool {
	address := net.ParseIP(name)
	return name == "localhost" || address != nil && address.IsLoopback()
}

// Helm forbids only the slash. A name is a part of the names of two files, and a person tells sources apart by it.
var goodName = regexp.MustCompile(`^[A-Za-z0-9]([A-Za-z0-9._-]{0,61}[A-Za-z0-9])?$`)

func nameFault(name string) string {
	switch {
	case name == "":
		return "Enter a name."
	case !goodName.MatchString(name) || strings.Contains(name, ".."):
		return "Use at most 63 letters, digits, '-', '_' and '.'."
	}
	return ""
}

var unnamed = regexp.MustCompile(`[^a-z0-9-]+`)

// proposedName is a name for an address: the end of its path, or else the part of the host that says whose it is.
func proposedName(t target) string {
	words := []string{}
	if t.path != "" {
		parts := strings.Split(maskPath(t.place(), true), "/")[1:]
		for at := len(parts) - 1; at >= 0; at-- {
			if parts[at] != mask {
				words = append(words, parts[at])
			}
		}
	}
	labels := strings.Split(t.hostname(), ".")
	if len(labels) > 1 && net.ParseIP(t.hostname()) == nil {
		labels = labels[:len(labels)-1]
	}
	for at := len(labels) - 1; at >= 0; at-- {
		words = append(words, labels[at])
	}
	for _, word := range words {
		word = strings.Trim(unnamed.ReplaceAllString(strings.ToLower(word), "-"), "-")
		switch word {
		case "", "charts", "chart", "helm", "helm-charts", "stable", "repo", "repository", "index", "github", "www":
			continue
		}
		if nameFault(word) == "" {
			return word
		}
	}
	return "charts"
}

// Suggestion is a public repository that many people use.
type Suggestion struct{ Name, Address, About string }

// Suggestions are fixed. Nothing is asked for them.
var suggestions = []Suggestion{
	{"argo", "https://argoproj.github.io/argo-helm", "Argo CD, Workflows and Rollouts"},
	{"bitnami", "https://charts.bitnami.com/bitnami", "Databases and common services"},
	{"cilium", "https://helm.cilium.io", "Networking and policies"},
	{"external-secrets", "https://charts.external-secrets.io", "Secrets from outside stores"},
	{"grafana", "https://grafana.github.io/helm-charts", "Grafana, Loki, Tempo and Mimir"},
	{"hashicorp", "https://helm.releases.hashicorp.com", "Vault and Consul"},
	{"ingress-nginx", "https://kubernetes.github.io/ingress-nginx", "Ingress controller"},
	{"jetstack", "https://charts.jetstack.io", "cert-manager"},
	{"metrics-server", "https://kubernetes-sigs.github.io/metrics-server", "Resource metrics"},
	{"prometheus-community", "https://prometheus-community.github.io/helm-charts", "Prometheus and exporters"},
}

var sameLook = strings.NewReplacer("0", "o", "1", "l", "i", "l", "5", "s", "rn", "m", "vv", "w", "-", "", "_", "", ".", "")

// look is the same for names that a person can take for each other.
func look(name string) string { return sameLook.Replace(strings.ToLower(name)) }

// known are the suggestions by how their name looks.
var known = func() map[string]Suggestion {
	out := make(map[string]Suggestion, len(suggestions))
	for _, suggestion := range suggestions {
		out[look(suggestion.Name)] = suggestion
	}
	return out
}()

// imitated is the public repository whose name an address of another owner has, or a name that looks like it.
func imitated(name, address string) string {
	suggestion, ok := known[look(name)]
	if !ok {
		return ""
	}
	if name == suggestion.Name && sameServer(address, suggestion.Address) {
		return ""
	}
	if parsed, err := neturl.Parse(address); err == nil && name == suggestion.Name {
		// The same owner can have a registry, or another address on its own domain.
		theirs, _ := neturl.Parse(suggestion.Address)
		if owner := ownerOf(theirs.Hostname()); owner != "" && ownerOf(parsed.Hostname()) == owner {
			return ""
		}
	}
	return suggestion.Name
}

// ownerOf is the domain that one owner has. Everybody can have a name under github.io, so there it is that name.
func ownerOf(host string) string {
	labels := strings.Split(strings.ToLower(host), ".")
	size := 2
	if strings.HasSuffix(host, ".github.io") {
		size = 3
	}
	if len(labels) < size || net.ParseIP(host) != nil {
		return ""
	}
	return strings.Join(labels[len(labels)-size:], ".")
}
