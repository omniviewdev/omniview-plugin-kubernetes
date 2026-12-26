// Package copying decides which values of a release may go into a new one somewhere else. A value is left out unless it is proven
// harmless, and a person decides about it. Every place that it names is one that the chart itself states: a name that a person
// made up is never told.
package copying

import (
	"encoding/json"
	"fmt"
	"math"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"k8s.io/apimachinery/pkg/api/resource"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// Why a value is left out.
const (
	// Secret stands at a name that says so, or the release has it in one of its Secrets.
	Secret = "secret"
	// Address claims a name or an address that others reach: two releases cannot both have it, wherever they run.
	Address = "address"
	// Tie belongs to the cluster of the first release, or claims something of a whole cluster or a node.
	Tie = "place"
	// Unknown is everything else that nothing proves harmless.
	Unknown = "unknown"
)

const maxDeep = 64

// Value is a place in the values. Path has only names that the chart states, or that Kubernetes does.
type Value struct {
	Path []string
	// Why is empty for one that is copied.
	Why string
	// Entries is how many entries stay at the place: those of a list, or those of a group whose names cannot be told. None: it is one value.
	Entries int
}

func (v Value) Told() string { return strings.Join(v.Path, ".") }

type Sorted struct {
	Copied, Left []Value
	// Unnamed counts the entries at the top whose names cannot be told. They are left out.
	Unnamed int
	// Values are those of Copied.
	Values map[string]any
}

type sorter struct {
	Sorted
	secrets secretTexts
}

// Sort goes through the values that a person gave a release. defaults are those of the chart of the new release, with its
// subcharts, and secrets the texts of the Secrets of the first one. A value that the chart has anyway needs no copy, and is told
// nowhere. Copied is only what harmless answers for.
func Sort(given, defaults map[string]any, secrets []string) Sorted {
	s := &sorter{secrets: textsOf(secrets)}
	s.Values = s.group(nil, given, defaults)
	return s.Sorted
}

func (s *sorter) group(path []string, given, defaults map[string]any) map[string]any {
	out := make(map[string]any)
	free := 0
	for _, name := range manifests.SortedNames(given) {
		value := given[name]
		byChart, known := defaults[name]
		if !known && !ofResources(path, name, value) || !manifests.Tellable(name) || len(path) >= maxDeep {
			free++
			continue
		}
		if equal(value, byChart) {
			continue
		}
		here := append(slices.Clone(path), name)
		if inner, isGroup := value.(map[string]any); isGroup && len(inner) != 0 {
			below, _ := byChart.(map[string]any)
			if group := s.group(here, inner, below); len(group) != 0 {
				out[name] = group
			}
			continue
		}
		if why := s.harmless(here, value); why != "" {
			s.Left = append(s.Left, Value{Path: here, Why: why, Entries: length(value)})
			continue
		}
		s.Copied = append(s.Copied, Value{Path: here})
		out[name] = value
	}
	if len(path) == 0 {
		s.Unnamed = free
	} else if free != 0 {
		why := claims(path)
		if slices.ContainsFunc(path, SecretName) {
			why = Secret
		} else if why == "" {
			why = Unknown
		}
		s.Left = append(s.Left, Value{Path: path, Why: why, Entries: free})
	}
	return out
}

func length(value any) int {
	list, _ := value.([]any)
	return len(list)
}

// harmless answers nothing for a value that may go over, and else why it stays. What goes over is
//  1. true, false, and what is empty,
//  2. a number at the name of a count, or an amount with its unit at the name of an amount,
//  3. a text at a name of `settings`, in the form that this setting has,
//
// and none of them at a place where any name can be that of a secret, or that claims what is there only once, or with a text of a
// Secret in it.
func (s *sorter) harmless(path []string, value any) string {
	last := path[len(path)-1]
	if slices.ContainsFunc(path, SecretName) || !isSwitch(value) && slices.ContainsFunc(path, func(name string) bool { return strings.HasSuffix(plain(name), "auth") }) {
		return Secret
	}
	if isEmpty(value) {
		return "" // It claims nothing, and says nothing.
	}
	if why := claims(path); why != "" {
		return why
	}
	switch v := value.(type) {
	case bool:
		return ""
	case []any:
		return s.list(path, v)
	case string:
		amount := isAmount(path, v)
		if !amount && !isSetting(path, v) {
			return Unknown
		}
		// The number of an amount can be the secret, whatever stands around it.
		if s.secrets.touch(v) || amount && s.secrets.touch(strings.TrimLeft(leadingNumber.FindString(v), "0")) {
			return Secret
		}
		return ""
	}
	// Only a group has a meaning there.
	text, ok := digits(value)
	if !ok || !isCount(last) && !inResources(path[:len(path)-1]) {
		return Unknown
	}
	number, _ := strconv.ParseFloat(text, 64)
	if s.secrets.touch(text) || s.secrets.touch(fmt.Sprint(number)) { // As a template prints it: 1.234567e+06.
		return Secret
	}
	return ""
}

// isEmpty says that a value is nothing, a no, or a group or a list of nothing.
func isEmpty(value any) bool {
	switch v := value.(type) {
	case nil:
		return true
	case bool:
		return !v
	case string:
		return v == ""
	case []any:
		return len(v) == 0
	case map[string]any:
		return len(v) == 0
	}
	return false
}

// claims answers why nothing at a place goes over, whatever it is: because it would take something that is there only once.
func claims(path []string) string {
	for _, name := range path {
		switch name = plain(name); {
		case addresses.MatchString(name):
			return Address
		case tied.MatchString(name):
			return Tie
		}
	}
	return ""
}

var (
	// addresses are the hosts of an Ingress, of its certificates and of a route, the names that external-dns makes, and fixed addresses.
	addresses = regexp.MustCompile(`(hosts?|hostnames?|domains?|domainnames?|dnsnames?|commonname|fqdn|sans|subjectaltnames?|loadbalancerips?|externalips?|externalname|addresses|address)$`)
	// tied are of the cluster, of one of its nodes, or of the account that it runs in.
	tied = regexp.MustCompile(`(storageclass|storageclassname|nodeports?|hostports?|hostnetwork|hostpid|hostipc|hostpath|clusterips?|volumename|volumehandle|existingclaim|nodename|projectid|project|projectnumber|accountid|accountnumber|account|subscriptionid|tenantid)$`)
)

func isSwitch(value any) bool { _, ok := value.(bool); return ok || value == nil }

// list judges a list as a whole, because Helm replaces it as a whole. Its items are what a person made up, but for the modes of a volume.
func (s *sorter) list(path []string, given []any) string {
	for _, item := range given {
		text, ok := item.(string)
		if !ok || !isSetting(path, text) {
			return Unknown
		}
		if s.secrets.touch(text) {
			return Secret
		}
	}
	return ""
}

// setting is a value of which everybody knows what it can be. A text goes over only at one of these names, and only in its form.
type setting struct{ name, form *regexp.Regexp }

const (
	word  = `[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?`
	host  = word + `(?:\.` + word + `)+`
	part  = `[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*`
	place = `(?:` + word + `(?:\.` + word + `)*(?::[0-9]{1,5})?)`
	// A tag is a version, a short or a whole commit, or one of a few words.
	tag    = `(?:v?[0-9]{1,8}(?:\.[0-9]{1,8}){0,3}(?:[-_+.](?:alpha|beta|rc|r|debian|ubuntu|alpine|slim|bookworm|bullseye|distroless|build)?[0-9]{0,8}){0,8}|(?:sha-)?(?:[0-9a-f]{7,12}|[0-9a-f]{40})|latest|stable|edge|main|master|nightly)`
	digest = `sha256:[0-9a-f]{64}`
)

// settings by the end of their name, in small letters and without other signs.
var settings = func() (out []setting) {
	for _, it := range [][2]string{
		// An image. A repository of one word could be anything.
		{`repository`, part + `(?:/` + part + `)+|` + place + `(?:/` + part + `)+`},
		{`registry`, host + `(?::[0-9]{1,5})?|localhost(?::[0-9]{1,5})?`},
		{`image`, place + `(?:/` + part + `)+(?::` + tag + `)?(?:@` + digest + `)?|` + part + `:` + tag},
		{`tag`, tag + `(?:@` + digest + `)?`}, {`digest`, digest},
		{`pullpolicy`, `Always|IfNotPresent|Never`},
		// What Kubernetes takes one of a few words for.
		{`type`, `ClusterIP|NodePort|LoadBalancer|ExternalName|RollingUpdate|Recreate|OnDelete|RuntimeDefault|Unconfined`},
		{`strategy`, `RollingUpdate|Recreate|OnDelete`}, {`accessmodes?`, `ReadWriteOnce|ReadOnlyMany|ReadWriteMany|ReadWriteOncePod`},
		{`restartpolicy`, `Always|OnFailure|Never`}, {`concurrencypolicy`, `Allow|Forbid|Replace`}, {`podmanagementpolicy`, `OrderedReady|Parallel`},
		{`(?:external|internal)trafficpolicy`, `Cluster|Local`}, {`sessionaffinity`, `None|ClientIP`}, {`ipfamilypolicy`, `SingleStack|PreferDualStack|RequireDualStack`},
		{`dnspolicy`, `ClusterFirst|ClusterFirstWithHostNet|Default|None`}, {`pathtype`, `Prefix|Exact|ImplementationSpecific`}, {`protocol`, `TCP|UDP|SCTP|HTTP|HTTPS|GRPC|http|https|grpc|tcp|udp`},
		{`fsgroupchangepolicy`, `Always|OnRootMismatch`}, {`whenunsatisfiable`, `DoNotSchedule|ScheduleAnyway`},
		// The name of a class, as Kubernetes takes one.
		{`(?:classname|ingressclass)`, word + `(?:\.` + word + `){0,5}`},
		// Words that nearly every chart has.
		{`(?:loglevel|logginglevel|verbosity)`, `(?i:trace|debug|info|notice|warn|warning|error|fatal|critical|panic|off|none)`}, {`(?:logformat|loggingformat)`, `(?i:json|text|logfmt|console|plain)`},
		{`architecture`, `standalone|replication|replicaset|sentinel|cluster|distributed`}, {`(?:affinitypreset|antiaffinitypreset)`, `soft|hard`}, {`resourcespreset`, `none|nano|micro|small|medium|large|xlarge|2xlarge`},
		// How long and how often.
		{`(?:interval|timeout|duration|retention|period|ttl)`, `[0-9]{1,5}(?:ms|s|m|h|d|w|y)`}, {`schedule`, `@(?:hourly|daily|weekly|monthly|yearly)|[0-9*/,-]{1,20}(?: [0-9*/,-]{1,20}){4}`},
	} {
		out = append(out, setting{regexp.MustCompile(`(?:` + it[0] + `)$`), regexp.MustCompile(`^(?:` + it[1] + `)$`)})
	}
	return out
}()

const maxSetting = 255

var logging = regexp.MustCompile(`^(?:log|logs|logger|logging)$`)

func isSetting(path []string, text string) bool {
	if len(text) > maxSetting {
		return false
	}
	last := plain(path[len(path)-1])
	above := path[:len(path)-1]
	if len(above) != 0 && (last == "level" || last == "format") && logging.MatchString(plain(above[len(above)-1])) {
		last = "log" + last
	}
	return slices.ContainsFunc(settings, func(s setting) bool { return s.name.MatchString(last) && s.form.MatchString(text) })
}

// ---- Numbers ----

// biggest is far more than a chart counts. A longer number is more likely one of an account or of a card.
const biggest = 1e10

// What a chart counts or measures ends in one of these words. At any other name a number can be a code.
var countWords = strings.Fields("replica replicas count port ports seconds minutes hours days millis milliseconds ms timeout interval period delay duration retention ttl age " +
	"threshold percentage percent utilization ratio weight retries attempts limit size workers threads processes concurrency parallelism completions connections shards " +
	"partition partitions burst qps rate surge unavailable available skew priority verbosity conns entries items length depth bytes lines files")

var (
	// counted are names of several words, which some charts write as one.
	counted = regexp.MustCompile(`(replicacount|runasuser|runasgroup|fsgroup|defaultmode|loglevel|backofffactor|scalefactor)$`)
	digit   = regexp.MustCompile(`^[0-9]+$`)
	// coded is a word that makes a number one of a person or of a login, whatever comes after it.
	coded = []string{"code", "codes", "id", "ids", "card", "phone", "chat", "account", "login", "unlock", "access", "bearer", "mfa", "tan"}
)

func isCount(name string) bool {
	if counted.MatchString(plain(name)) {
		return true
	}
	words := slices.DeleteFunc(wordsOf(name), digit.MatchString)
	return len(words) != 0 && slices.Contains(countWords, words[len(words)-1]) && !slices.ContainsFunc(words, func(word string) bool { return slices.Contains(coded, word) })
}

// wordsOf are the words of a name, in small letters.
func wordsOf(name string) []string {
	words := nameWords.FindAllString(shortWords.ReplaceAllString(name, "$1 $2"), -1)
	for i := range words {
		words[i] = strings.ToLower(words[i])
	}
	return words
}

// digits writes a number in one way, however it came.
func digits(value any) (string, bool) {
	body, err := json.Marshal(value)
	if err != nil {
		return "", false
	}
	number, err := strconv.ParseFloat(string(body), 64)
	if err != nil || math.Abs(number) >= biggest {
		return "", false
	}
	return strconv.FormatFloat(number, 'f', -1, 64), true
}

var (
	amountNames = regexp.MustCompile(`^(cpu|memory|ephemeral-storage|hugepages-[0-9]{1,4}[KMG]i)$`)
	// bare is an amount of a resource: its name says that it is one, so the unit can be missing.
	bare          = regexp.MustCompile(`^[0-9]{1,12}(\.[0-9]{1,6})?(m|k|M|G|T|P|Ki|Mi|Gi|Ti|Pi|e[0-9]{1,2})?$`)
	leadingNumber = regexp.MustCompile(`^[0-9]+(\.[0-9]+)?`)
	// sizes are the names of amounts that have a unit, and united is such an amount.
	sizes  = regexp.MustCompile(`(size|storage|memory|mem|cpu|capacity|limit|heap|buffer|quota)$`)
	united = regexp.MustCompile(`^[0-9]{1,6}(\.[0-9]{1,3})?(m|M|G|T|P|Ki|Mi|Gi|Ti|Pi)$`)
)

const maxAmount = 15

// ofResources says that a name which the chart does not state is one of Kubernetes: `limits` and `requests` of the resources of a
// container, and an amount in them. Nearly every release sets these, and most charts leave them empty.
func ofResources(path []string, name string, value any) bool {
	if last := len(path) - 1; last >= 0 && path[last] == "resources" {
		_, isGroup := value.(map[string]any)
		return isGroup && (name == "limits" || name == "requests")
	}
	text, ok := value.(string)
	if !ok {
		text, ok = digits(value)
	}
	return ok && inResources(path) && amountNames.MatchString(name) && isQuantity(bare, text)
}

// inResources says that a group is `limits` or `requests`.
func inResources(path []string) bool {
	last := len(path) - 1
	return last >= 1 && path[last-1] == "resources" && (path[last] == "limits" || path[last] == "requests")
}

func isAmount(path []string, text string) bool {
	last := len(path) - 1
	return sizes.MatchString(plain(path[last])) && isQuantity(united, text) || inResources(path[:last]) && amountNames.MatchString(path[last]) && isQuantity(bare, text)
}

func isQuantity(form *regexp.Regexp, text string) bool {
	if len(text) > maxAmount || !form.MatchString(text) {
		return false
	}
	_, err := resource.ParseQuantity(text)
	return err == nil
}

// ---- Secrets ----

func plain(name string) string { return notPlain.ReplaceAllString(strings.ToLower(name), "") }

var (
	notPlain  = regexp.MustCompile(`[^a-z0-9]`)
	nameWords = regexp.MustCompile(`[A-Z]?[a-z]+|[A-Z]+|[0-9]+`)
	// shortWords ends one of capitals where the next word begins: `PINCode`.
	shortWords = regexp.MustCompile(`([A-Z]+)([A-Z][a-z])`)

	secretPart = regexp.MustCompile(`password|passwd|passphrase|passcode|secret|token|credential|creds|apikey|privatekey|license|licence|htpasswd|connectionstring|connectionurl|brokerurl`)
	secretEnd  = regexp.MustCompile(`(keys?|dsn|pass|pwd|pw|pin|otp|psk|salt|seed|cookie|jwt|keytab|keystore)$`)
	secretWord = regexp.MustCompile(`^(keys?|dsn|pass|pwd|pw|pin|otp|psk|salt|seed|cookie|jwt)$`)
)

// SecretName says that a name alone tells that nobody may hand on what it holds, or what lies below it. It knows no exceptions: a
// `secretName` holds no secret, but a `secretId` can.
func SecretName(name string) bool {
	squashed := plain(name)
	return secretPart.MatchString(squashed) || secretEnd.MatchString(squashed) || slices.ContainsFunc(wordsOf(name), secretWord.MatchString)
}

const (
	// A value or a text of a Secret that is shorter is not compared: `1`, `80` and `yes` are in many Secrets, and say nothing.
	shortest = 4
	// Only a text of this length is looked for inside of another one, where it is a part of a Secret and not the whole of it.
	shortestPart = 6
)

// secretTexts are what the first release has in its Secrets: each text as a whole, and the parts of those that are whole files.
type secretTexts struct{ whole, parts []string }

func textsOf(secrets []string) secretTexts {
	var out secretTexts
	for _, secret := range secrets {
		secret = strings.ToLower(strings.TrimSpace(secret))
		if len(secret) < shortest {
			continue
		}
		out.whole = append(out.whole, secret)
		for part := range strings.FieldsFuncSeq(secret, func(r rune) bool { return strings.ContainsRune(" \t\r\n=:,;\"'`/@&?|<>(){}[]", r) }) {
			if len(part) >= shortest {
				out.parts = append(out.parts, part)
			}
		}
	}
	slices.Sort(out.whole)
	slices.Sort(out.parts)
	out.whole, out.parts = slices.Compact(out.whole), slices.Compact(out.parts)
	return out
}

// touch says that a value is a text of a Secret or a part of one, lies in one, or has one in it.
func (t secretTexts) touch(value string) bool {
	value = strings.ToLower(strings.TrimSpace(value))
	if len(value) < shortest {
		return false
	}
	return slices.ContainsFunc(t.whole, func(secret string) bool {
		return strings.Contains(value, secret) || len(value) >= shortestPart && strings.Contains(secret, value)
	}) || slices.ContainsFunc(t.parts, func(part string) bool {
		return part == value || len(part) >= shortestPart && strings.Contains(value, part)
	})
}

// equal compares values of which one was read from JSON and the other from YAML.
func equal(a, b any) bool {
	if reflect.DeepEqual(a, b) {
		return true
	}
	one, _ := json.Marshal(a)
	two, _ := json.Marshal(b)
	return string(one) == string(two)
}
