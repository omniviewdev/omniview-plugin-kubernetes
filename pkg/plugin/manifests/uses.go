package manifests

import (
	"cmp"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"golang.org/x/net/publicsuffix"
	"k8s.io/apimachinery/pkg/labels"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
)

const (
	// Objects that one workload lists as what it uses, and that all of them list together.
	maxUses    = 30
	maxAllUses = 2000
	// Objects and addresses that are kept of one template, and variables of a container whose text is looked at.
	// What is beyond is counted.
	maxNamed     = 1000
	maxAddresses = 200
	maxVariables = 500
	// A longer text is no address, and one variable names only a few.
	maxAddress = 2048
	maxNames   = 8
)

// Use is one object that a Pod template needs. It is only named: nobody read the object for this.
type Use struct {
	Kind, Name, Namespace string
	// Field is the place in the Pod template, or in the workload, that says so.
	Field string
	// Optional says that the Pods start without it.
	Optional bool
	// Named says that no field declares it: the text of a variable is the address of a Service.
	Named bool
	// Missing says that the Service is not there.
	Missing bool
}

// Unread counts what a workload names and nobody could look for: addresses that can be a Service of a
// namespace that is not followed, and claims whose Pods are not known.
type Unread struct{ Services, Claims int }

// useOrder is what a long list keeps first.
var useOrder = []string{"Service", "PersistentVolumeClaim", "ConfigMap", "Secret", "ServiceAccount"}

type usedKey struct{ kind, namespace, name string }

// template is what the Pod template of one version of a workload says. It is read once: only whether a Service is
// there can change without it.
type template struct {
	name, uid, version string
	labels             labels.Set // of its Pods
	namespace          string
	items              []Use
	more               int
	known              map[usedKey]int // the place in items, or less than 0 for one that is only counted
	addresses          []placedAddress
	unlooked           int // variables and addresses that nobody looked at
	// led are the Services that a text led to while somebody looked. One of them that goes away is missing, and no word like any other.
	led       map[Key]bool
	variables []variable
	// renewed are the files that Kubernetes writes again in a Pod that runs.
	renewed   []variable
	files     map[string][]mounted // of each volume, by its name
	// Claims that each Pod has of its own: the name of the one of a StatefulSet begins, and that of an ephemeral volume ends, with the volume.
	claims, ephemeral []placedClaim
}

type placedAddress struct {
	address
	field string
}

type placedClaim struct{ name, field string }

// variable is what a container reads once, when it starts: one item of a ConfigMap or a Secret, or all of them.
type variable struct {
	kind, name, item, field string
}

// mounted is a ConfigMap or a Secret in a volume. paths are the files that its items are, and empty when each is one.
type mounted struct {
	kind, name string
	paths      map[string]string
}

func (t *template) mounts(volume, kind string, source map[string]any, name string) {
	if name = textAt(source, name); name == "" {
		return
	}
	file := mounted{kind: kind, name: name}
	each(source, func(item map[string]any) {
		if file.paths == nil {
			file.paths = make(map[string]string)
		}
		file.paths[textAt(item, "key")] = textAt(item, "path")
	}, "items")
	if t.files == nil {
		t.files = make(map[string][]mounted)
	}
	t.files[volume] = append(t.files[volume], file)
}

// single notes a file that is mounted alone. Kubernetes never renews it, so a container has it like a variable.
func (t *template) single(mount map[string]any, field string) {
	path, some := textAt(mount, "subPath"), fieldsAt(mount)["subPathExpr"] != nil
	if path == "" && !some {
		for _, file := range t.files[textAt(mount, "name")] {
			if file.paths == nil && len(t.renewed) < maxNamed {
				t.renewed = append(t.renewed, variable{file.kind, file.name, "", field})
			}
			for key := range file.paths {
				if len(t.renewed) < maxNamed {
					t.renewed = append(t.renewed, variable{file.kind, file.name, key, field})
				}
			}
		}
		return
	}
	for _, file := range t.files[textAt(mount, "name")] {
		note := func(item string) {
			if len(t.variables) < maxNamed {
				t.variables = append(t.variables, variable{file.kind, file.name, item, field})
			}
		}
		switch {
		case some:
			note("")
		case file.paths == nil:
			first, _, _ := strings.Cut(path, "/")
			note(first)
		}
		for key, at := range file.paths {
			if !some && (at == path || strings.HasPrefix(at, path+"/")) {
				note(key)
			}
		}
	}
}

func (t *template) add(next Use) {
	if next.Name == "" || next.Kind == "ConfigMap" && next.Name == "kube-root-ca.crt" { // Every namespace has that one.
		return
	}
	next.Namespace = cmp.Or(next.Namespace, t.namespace)
	k := usedKey{next.Kind, next.Namespace, next.Name}
	if i, ok := t.known[k]; ok {
		if i >= 0 {
			t.items[i].Optional = t.items[i].Optional && next.Optional
		}
		return
	}
	if len(t.items) == maxNamed {
		t.known[k] = -1
		t.more++
		return
	}
	t.known[k] = len(t.items)
	t.items = append(t.items, next)
}

// from adds the object that a reference names.
func (t *template) from(kind string, reference map[string]any, name, field string) {
	t.add(Use{Kind: kind, Name: textAt(reference, name), Field: field, Optional: reference["optional"] == true})
}

// starts notes a variable that a reference fills.
func (t *template) starts(kind string, reference map[string]any, field string) {
	if name := textAt(reference, "name"); name != "" && len(t.variables) < maxNamed {
		t.variables = append(t.variables, variable{kind, name, textAt(reference, "key"), field})
	}
}

func each(fields map[string]any, visit func(map[string]any), path ...string) {
	for _, value := range listAt(fields, path...) {
		if item, ok := value.(map[string]any); ok {
			visit(item)
		}
	}
}

// place writes `volumes[data]`. A name that may not be told is left out of it.
func place(list string, item map[string]any) string {
	if name := textAt(item, "name"); Tellable(name) {
		return list + "[" + name + "]"
	}
	return list
}

// Kinds of volumes that log in with a Secret, by the field that names it.
var volumeLogins = [][2]string{
	{"secret", "secretName"}, {"azureFile", "secretName"}, {"csi", "nodePublishSecretRef"}, {"flexVolume", "secretRef"}, {"cephfs", "secretRef"},
	{"rbd", "secretRef"}, {"iscsi", "secretRef"}, {"scaleIO", "secretRef"}, {"storageos", "secretRef"},
}

// podIn answers what a workload makes its Pods of, with its labels.
func podIn(kind string, body map[string]any) map[string]any {
	switch kind {
	case "Pod":
		return body
	case "CronJob":
		return fieldsAt(body, "spec", "jobTemplate", "spec", "template")
	}
	return fieldsAt(body, "spec", "template")
}

// templateOf reads the Pod template of a workload.
func templateOf(o *LiveObject) *template {
	return templateIn(Key{o.Namespace, o.Name}, o.body, podIn(o.Kind, o.body))
}

func templateIn(k Key, body, pod map[string]any) *template {
	metadata := fieldsAt(body, "metadata")
	t := &template{name: k.Name, uid: textAt(metadata, "uid"), version: textAt(metadata, "resourceVersion"), namespace: k.Namespace, known: make(map[usedKey]int), led: make(map[Key]bool)}
	spec := fieldsAt(pod, "spec")
	t.labels = textSet(fieldsAt(pod, "metadata", "labels"))
	if account := cmp.Or(textAt(spec, "serviceAccountName"), textAt(spec, "serviceAccount")); account != "default" {
		t.add(Use{Kind: "ServiceAccount", Name: account, Field: "serviceAccountName"})
	}
	each(spec, func(s map[string]any) { t.from("Secret", s, "name", "imagePullSecrets") }, "imagePullSecrets")
	each(spec, t.volume, "volumes")
	for _, list := range []string{"initContainers", "containers", "ephemeralContainers"} {
		each(spec, func(c map[string]any) { t.container(place(list, c), c) }, list)
	}
	each(body, func(claim map[string]any) {
		metadata := fieldsAt(claim, "metadata")
		t.claims = append(t.claims, placedClaim{textAt(metadata, "name"), place("volumeClaimTemplates", metadata)})
	}, "spec", "volumeClaimTemplates")
	return t
}

func (t *template) volume(v map[string]any) {
	at := place("volumes", v)
	t.from("PersistentVolumeClaim", fieldsAt(v, "persistentVolumeClaim"), "claimName", at)
	t.from("ConfigMap", fieldsAt(v, "configMap"), "name", at)
	volume := textAt(v, "name")
	t.mounts(volume, "ConfigMap", fieldsAt(v, "configMap"), "name")
	t.mounts(volume, "Secret", fieldsAt(v, "secret"), "secretName")
	for _, login := range volumeLogins {
		source := fieldsAt(v, login[0])
		if reference := fieldsAt(source, login[1]); reference != nil {
			t.from("Secret", reference, "name", at)
		} else {
			t.from("Secret", source, login[1], at)
		}
	}
	if fieldsAt(v, "ephemeral") != nil {
		t.ephemeral = append(t.ephemeral, placedClaim{textAt(v, "name"), at})
	}
	each(v, func(s map[string]any) {
		t.from("ConfigMap", fieldsAt(s, "configMap"), "name", at)
		t.from("Secret", fieldsAt(s, "secret"), "name", at)
		t.mounts(volume, "ConfigMap", fieldsAt(s, "configMap"), "name")
		t.mounts(volume, "Secret", fieldsAt(s, "secret"), "name")
	}, "projected", "sources")
}

func (t *template) container(container string, c map[string]any) {
	each(c, func(m map[string]any) { t.single(m, container+"."+place("volumeMounts", m)) }, "volumeMounts")
	each(c, func(v map[string]any) {
		t.from("ConfigMap", fieldsAt(v, "configMapRef"), "name", container+".envFrom")
		t.from("Secret", fieldsAt(v, "secretRef"), "name", container+".envFrom")
		t.starts("ConfigMap", fieldsAt(v, "configMapRef"), container+".envFrom")
		t.starts("Secret", fieldsAt(v, "secretRef"), container+".envFrom")
	}, "envFrom")
	plain := make(map[string]string) // Of two variables with one name the last one counts.
	var order []map[string]any
	each(c, func(v map[string]any) {
		if source := fieldsAt(v, "valueFrom"); source != nil {
			at := container + "." + place("env", v)
			t.from("ConfigMap", fieldsAt(source, "configMapKeyRef"), "name", at)
			t.from("Secret", fieldsAt(source, "secretKeyRef"), "name", at)
			t.starts("ConfigMap", fieldsAt(source, "configMapKeyRef"), at)
			t.starts("Secret", fieldsAt(source, "secretKeyRef"), at)
		}
		name := textAt(v, "name")
		if _, twice := plain[name]; !twice {
			if len(order) == maxVariables {
				t.unlooked++
				return
			}
			order = append(order, v)
		}
		plain[name] = textAt(v, "value")
	}, "env")
	for _, v := range order {
		name := textAt(v, "name")
		found := addressesIn(plain[name])
		if text := plain[name]; found == nil && t.namesHost(name, text) {
			// `DB_HOST=postgres`, as most charts write it, or `postgres.data`.
			if first, _, _ := strings.Cut(text, "."); canBeService(first) {
				found = hostsIn(text, true)
			}
		}
		if len(found) == 0 || looksSecret(name) || strings.Contains(strings.ToLower(name), "image") { // `redis:7` reads like an address.
			continue
		}
		for _, a := range found {
			if len(t.addresses) == maxAddresses {
				t.unlooked++
				continue
			}
			t.addresses = append(t.addresses, placedAddress{a, container + "." + place("env", v)})
		}
	}
}

var (
	nameWords = regexp.MustCompile(`[A-Z]?[a-z]+|[A-Z]+|[0-9]+`)
	// What a variable is called that holds a secret, as a part of its name and as a whole word of it.
	secretParts = []string{"password", "passwd", "passphrase", "secret", "token", "credential", "apikey", "privatekey"}
	secretWords = []string{"pass", "pwd", "pw", "key", "keys", "creds", "cred", "salt", "private", "signature", "cookie", "session"}
)

// looksSecret says that the name of a variable alone tells that nobody may look at its text.
func looksSecret(name string) bool {
	lower := strings.ToLower(name)
	if slices.ContainsFunc(secretParts, func(part string) bool { return strings.Contains(lower, part) }) {
		return true
	}
	words := nameWords.FindAllString(name, -1)
	for i := range words {
		words[i] = strings.ToLower(words[i])
	}
	return slices.ContainsFunc(words, func(word string) bool { return slices.Contains(secretWords, word) }) || len(words) != 0 && words[len(words)-1] == "auth"
}

// hostWords are the ends of a variable's name that say that its text is a host.
var hostWords = []string{"HOST", "HOSTNAME", "ADDR", "ADDRESS", "ENDPOINT", "SERVER", "SERVICE"}

// namesHost says that a variable is called a host. A service can also be what tracing calls the program itself.
func (t *template) namesHost(variable, text string) bool {
	last := strings.ToUpper(variable[strings.LastIndexByte(variable, '_')+1:])
	return slices.Contains(hostWords, last) && !strings.Contains(text, ",") && (last != "SERVICE" || variable != "DD_SERVICE" && text != t.name)
}

// canBeService says that one word can be the name of a Service: it begins with a letter, and says no yes or no.
func canBeService(word string) bool {
	return serviceName.MatchString(word) && word[0] >= 'a' && !slices.Contains([]string{"localhost", "true", "false"}, word)
}

// address is a host that can be a Service. It is compared with the names of Services.
type address struct {
	name, namespace string
	// full says that it is a name that only the DNS of this cluster gives: name.namespace.svc.
	full bool
	// sure says that the text is a URL, or that the name of its variable says that it is a host. Without that its port has to be one of the Service.
	sure bool
	// site says that the text is an https URL.
	site bool
	port int64
}

var (
	serviceName = regexp.MustCompile(`^` + dnsLabel + `$`)
	urlScheme   = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9+.:-]*$`)
)

// addressesIn reads the hosts of a text that is an address and nothing else: a URL, `db:5432`, `db.shop.svc`, or a
// list of them. A text with one part that does not read as that gives nothing: nobody knows what its parts are.
func addressesIn(text string) []address {
	if len(text) > maxAddress || !strings.ContainsAny(text, ":.") || strings.ContainsAny(text, "$\\\"'`<>{}") || strings.ContainsFunc(text, func(r rune) bool { return r < ' ' }) {
		return nil
	}
	if !strings.Contains(text, "://") {
		return hostsIn(text, false)
	}
	if parts := strings.Split(text, ","); len(parts) > 1 && !strings.Contains(text, "@") && !slices.ContainsFunc(parts, func(part string) bool { return !strings.Contains(part, "://") }) {
		var out []address
		for _, part := range parts {
			found, ok := authority(strings.TrimSpace(part))
			if !ok {
				return nil
			}
			out = append(out, found...)
		}
		return out[:min(len(out), maxNames)]
	}
	out, _ := authority(text)
	return out
}

// authority reads the hosts of one URL. After a login that is not escaped nobody can say where the host begins.
func authority(text string) (_ []address, ok bool) {
	scheme, rest, _ := strings.Cut(text, "://")
	end := strings.IndexAny(rest, "/?#")
	if end < 0 {
		end = len(rest)
	}
	hosts := rest[:end]
	if !urlScheme.MatchString(scheme) || strings.Contains(rest[end:], "@") || strings.Count(hosts, "@") > 1 || strings.Contains(rest[end:], "://") {
		return nil, false
	}
	out := hostsIn(hosts[strings.IndexByte(hosts, '@')+1:], true)
	for i := range out {
		out[i].site = scheme == "https"
	}
	return out, out != nil
}

// hostsIn reads `a:9092,b:9092`. It answers nil when one part is no host, and an empty list when none can be a Service.
func hostsIn(text string, sure bool) []address {
	out := []address{}
	for part := range strings.SplitSeq(text, ",") {
		host, port, ported := strings.Cut(strings.TrimSpace(part), ":")
		found := address{sure: sure}
		if ported {
			n, err := strconv.ParseUint(port, 10, 16)
			if err != nil || n == 0 {
				return nil
			}
			found.port = int64(n)
		}
		names := strings.Split(strings.TrimSuffix(host, "."), ".")
		if slices.ContainsFunc(names, func(name string) bool { return !serviceName.MatchString(name) }) {
			return nil
		}
		if !found.at(names) {
			continue
		}
		if !found.full && !sure && !ported {
			return nil // A word is no address.
		}
		if len(out) < maxNames {
			out = append(out, found)
		}
	}
	return out
}

// at reads the parts of a host name, and answers false for one that is no Service of this cluster.
func (a *address) at(names []string) bool {
	n := len(names)
	if n > 2 && names[n-1] == "local" && names[n-2] == "cluster" {
		names = names[:n-2]
		if n = len(names); n < 3 || names[n-1] != "svc" {
			return false
		}
	}
	switch {
	case n == 1:
		a.name = names[0]
		return names[0] != "localhost"
	case n == 2:
		a.name, a.namespace = names[0], names[1]
		return true
	case (n == 3 || n == 4) && names[n-1] == "svc": // The one of four parts is a Pod of the Service.
		a.name, a.namespace, a.full = names[n-3], names[n-2], true
		return true
	}
	return false
}

// elsewhere says that an address leads out of this cluster: `example.com` reads like `db.data`, and only the names of
// the namespaces tell one from the other. Where nobody holds them only a site of the internet is told from a Service.
func (b *board) elsewhere(found address) bool {
	if found.full || found.namespace == "" {
		return false
	}
	if b.from.Holds(cluster.Query{Kind: namespaceKind}) {
		return b.from.Held(cluster.Ref{Kind: namespaceKind, Name: found.namespace}) == nil
	}
	_, listed := publicsuffix.PublicSuffix(found.name + "." + found.namespace)
	return found.site && listed
}

// service answers the Service that an address leads to. unread says that nobody can tell whether there is one.
// The own Service of the Pods is no need of theirs. expected says that a Service was there, or that the set brings it.
func (b *board) service(found address, home string, own labels.Set, expected func(Key) bool) (_ Use, is, unread bool) {
	out := Use{Kind: "Service", Name: found.name, Namespace: cmp.Or(found.namespace, home), Named: true}
	service, there, g := b.find(serviceKind, Key{out.Namespace, out.Name})
	switch {
	case !g.none():
		return out, found.full, !found.full && !b.elsewhere(found)
	case !there:
		out.Missing = true
		return out, found.full || expected(Key{out.Namespace, out.Name}), false
	case out.Namespace == home && selects(service, own):
		return out, false, false
	case found.sure || found.full:
		return out, true, false
	}
	return out, slices.ContainsFunc(listAt(service.object.Object, "spec", "ports"), func(value any) bool {
		port, _ := value.(map[string]any)
		return numberAt(port, "port") == found.port
	}), false
}

// selects says that a Service leads to Pods with these labels.
func selects(service seen, marked labels.Set) bool {
	stated := textSet(fieldsAt(service.object.Object, "spec", "selector"))
	return len(stated) != 0 && labels.SelectorFromSet(stated).Matches(marked)
}

// uses answers what the Pods of a workload need, from what is held of it already.
func (o *LiveObject) uses(b *board, t *template, brought map[cluster.Ref]bool) (items []Use, more int, unread Unread) {
	unread.Services = t.unlooked
	items = make([]Use, 0, len(t.items)+len(t.addresses))
	named := make(map[Key]bool, len(t.addresses))
	expected := func(k Key) bool {
		return t.led[k] || brought[cluster.Ref{Kind: serviceKind, Namespace: k.Namespace, Name: k.Name}]
	}
	for _, a := range t.addresses {
		use, is, lost := b.service(a.address, o.Namespace, t.labels, expected)
		if is && !use.Missing {
			t.led[Key{use.Namespace, use.Name}] = true
		}
		if k := (Key{use.Namespace, use.Name}); !named[k] && (is || lost) {
			named[k] = true
			if lost {
				unread.Services++
				continue
			}
			use.Field = a.field
			items = append(items, use)
		}
	}
	// Each Pod has claims of its own, and Kubernetes makes their names.
	if own := len(t.claims) + len(t.ephemeral); own != 0 {
		var pods Pods
		if o.Pods != nil {
			pods = *o.Pods
		}
		for i := range pods.Items {
			for _, claim := range t.claims {
				items = append(items, Use{Kind: "PersistentVolumeClaim", Name: claim.name + "-" + pods.Items[i].Name, Namespace: o.Namespace, Field: claim.field})
			}
			for _, claim := range t.ephemeral {
				items = append(items, Use{Kind: "PersistentVolumeClaim", Name: pods.Items[i].Name + "-" + claim.name, Namespace: o.Namespace, Field: claim.field})
			}
		}
		if unread.Claims = own * (pods.Total - len(pods.Items)); pods.Total == 0 {
			unread.Claims = own
		}
	}
	items = append(items, t.items...)
	slices.SortStableFunc(items, func(a, b Use) int { return slices.Index(useOrder, a.Kind) - slices.Index(useOrder, b.Kind) })
	return items, t.more, unread
}

// templates keeps what was read of the workloads, for as long as they are the same.
type templates map[string]*template

// of answers the template of each workload, and nil for what is none or was not read.
func (kept *templates) of(objects []LiveObject) []*template {
	next, out := make(templates), make([]*template, len(objects))
	for i := range objects {
		o := &objects[i]
		if o.State != Observed || o.body == nil {
			continue
		}
		t := (*kept)[o.ID]
		if version := textAt(o.body, "metadata", "resourceVersion"); t == nil || version == "" || t.uid != o.UID || t.version != version {
			last := t
			if t = templateOf(o); last != nil && last.uid == t.uid {
				t.led = last.led
			}
		}
		next[o.ID], out[i] = t, t
	}
	*kept = next
	return out
}

// needs finds what the workloads name, and answers the Services among it that are not objects of the set.
func (b *board) needs(objects []LiveObject, read []*template, named map[cluster.Ref]bool) (others []Key) {
	left := maxAllUses
	told := make(map[Key]bool)
	for i := range objects {
		o := &objects[i]
		if read[i] == nil || o.Owner == Other {
			continue
		}
		found, more, unread := o.uses(b, read[i], named)
		kept := min(len(found), maxUses, left)
		o.Uses, o.MoreUses, o.Unread = found[:kept:kept], len(found)-kept+more, unread
		left -= kept
		for _, use := range o.Uses {
			if k := (Key{use.Namespace, use.Name}); use.Kind == "Service" && !named[cluster.Ref{Kind: serviceKind, Namespace: k.Namespace, Name: k.Name}] && !told[k] {
				told[k] = true
				others = append(others, k)
			}
		}
	}
	return others
}

func (o *LiveObject) useFields() map[string]any {
	items := make([]any, len(o.Uses))
	for i, use := range o.Uses {
		item := map[string]any{"kind": use.Kind, "name": use.Name, "namespace": use.Namespace, "field": use.Field}
		if use.Optional {
			item["optional"] = true
		}
		if use.Named {
			item["named"] = true
		}
		if use.Missing {
			item["missing"] = true
		}
		items[i] = item
	}
	return map[string]any{"items": items, "more": o.MoreUses, "unreadServices": o.Unread.Services, "unreadClaims": o.Unread.Claims}
}
