package manifests

import (
	"cmp"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
)

const (
	// Objects that one workload lists as what it uses, and that all of them list together.
	maxUses    = 30
	maxAllUses = 2000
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
	// Named says that no field declares it: the text of a variable reads like the address of a Service.
	Named bool
	// Missing says that the Service is not there.
	Missing bool
}

// useOrder is what a long list keeps first.
var useOrder = []string{"Service", "PersistentVolumeClaim", "ConfigMap", "Secret", "ServiceAccount"}

// uses collects what a workload names, each object once.
type uses struct {
	namespace string
	items     []Use
}

func (u *uses) add(next Use) {
	if next.Name == "" || next.Kind == "ConfigMap" && next.Name == "kube-root-ca.crt" { // Every namespace has that one.
		return
	}
	next.Namespace = cmp.Or(next.Namespace, u.namespace)
	for i := range u.items {
		if have := &u.items[i]; have.Kind == next.Kind && have.Name == next.Name && have.Namespace == next.Namespace {
			have.Optional = have.Optional && next.Optional
			return
		}
	}
	u.items = append(u.items, next)
}

// from adds the object that a reference names.
func (u *uses) from(kind string, reference map[string]any, name, field string) {
	u.add(Use{Kind: kind, Name: textAt(reference, name), Field: field, Optional: reference["optional"] == true})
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

// template reads the spec of a Pod. serves answers whether a text that reads like an address is the one of a Service.
func (u *uses) template(spec map[string]any, serves func(address) (Use, bool)) {
	if account := cmp.Or(textAt(spec, "serviceAccountName"), textAt(spec, "serviceAccount")); account != "default" {
		u.add(Use{Kind: "ServiceAccount", Name: account, Field: "serviceAccountName"})
	}
	each(spec, func(s map[string]any) { u.from("Secret", s, "name", "imagePullSecrets") }, "imagePullSecrets")
	each(spec, func(v map[string]any) {
		at := place("volumes", v)
		u.from("PersistentVolumeClaim", fieldsAt(v, "persistentVolumeClaim"), "claimName", at)
		u.from("ConfigMap", fieldsAt(v, "configMap"), "name", at)
		u.from("Secret", fieldsAt(v, "secret"), "secretName", at)
		u.from("Secret", fieldsAt(v, "csi", "nodePublishSecretRef"), "name", at)
		each(v, func(s map[string]any) {
			u.from("ConfigMap", fieldsAt(s, "configMap"), "name", at)
			u.from("Secret", fieldsAt(s, "secret"), "name", at)
		}, "projected", "sources")
	}, "volumes")
	for _, list := range []string{"initContainers", "containers"} {
		each(spec, func(c map[string]any) {
			container := place(list, c)
			each(c, func(v map[string]any) {
				u.from("ConfigMap", fieldsAt(v, "configMapRef"), "name", container+".envFrom")
				u.from("Secret", fieldsAt(v, "secretRef"), "name", container+".envFrom")
			}, "envFrom")
			each(c, func(v map[string]any) {
				at := container + "." + place("env", v)
				u.from("ConfigMap", fieldsAt(v, "valueFrom", "configMapKeyRef"), "name", at)
				u.from("Secret", fieldsAt(v, "valueFrom", "secretKeyRef"), "name", at)
				if name := textAt(v, "name"); !looksSecret(name) {
					for _, found := range addressesIn(name, textAt(v, "value")) {
						if service, ok := serves(found); ok {
							service.Kind, service.Field, service.Named = "Service", at, true
							u.add(service)
						}
					}
				}
			}, "env")
		}, list)
	}
}

var (
	nameWords = regexp.MustCompile(`[A-Z]?[a-z]+|[A-Z]+|[0-9]+`)
	// What a variable is called that holds a secret, as a part of its name and as a whole word of it.
	secretParts = []string{"password", "passwd", "passphrase", "secret", "token", "credential", "apikey", "privatekey"}
	secretWords = []string{"pass", "pwd", "pw", "key", "keys", "creds", "cred", "salt", "private", "signature", "cookie", "session"}
	// What a variable is called that holds an address.
	addressWords = []string{"host", "hosts", "hostname", "addr", "address", "addresses", "url", "urls", "uri", "endpoint", "endpoints", "server", "servers", "broker", "brokers", "upstream"}
)

func wordsOf(name string) []string {
	words := nameWords.FindAllString(name, -1)
	for i := range words {
		words[i] = strings.ToLower(words[i])
	}
	return words
}

// looksSecret says that the name of a variable alone tells that nobody may look at its text.
func looksSecret(name string) bool {
	lower := strings.ToLower(name)
	if slices.ContainsFunc(secretParts, func(part string) bool { return strings.Contains(lower, part) }) {
		return true
	}
	words := wordsOf(name)
	return slices.ContainsFunc(words, func(word string) bool { return slices.Contains(secretWords, word) }) || len(words) != 0 && words[len(words)-1] == "auth"
}

// address is the host of a text. It is compared with the names of Services, and it is never told itself.
type address struct {
	name, namespace string
	// full says that the text names a Service in the way that only the DNS of a cluster does: name.namespace.svc.
	full bool
	// sure says that the text or the name of its variable says that it is an address. Without that only its port can.
	sure bool
	port int64
}

var serviceName = regexp.MustCompile(`^` + dnsLabel + `$`)

// addressesIn reads the hosts in a text: `db`, `db:5432`, `http://api.shop/v1`, `a.shop.svc:9092,b.shop.svc:9092`.
func addressesIn(variable, text string) (out []address) {
	if text == "" || len(text) > maxAddress || strings.Contains(text, "$(") {
		return nil
	}
	named := slices.ContainsFunc(wordsOf(variable), func(word string) bool { return slices.Contains(addressWords, word) })
	schemed := false
	for part := range strings.SplitSeq(text, ",") {
		if len(out) == maxNames {
			return out
		}
		if at := strings.LastIndex(part, "://"); at >= 0 {
			part, schemed = part[at+len("://"):], true
		}
		if at := strings.IndexAny(part, "/?#"); at >= 0 {
			part = part[:at]
		}
		part = part[strings.LastIndexByte(part, '@')+1:]
		host, port, ported := strings.Cut(strings.TrimSpace(part), ":")
		found := address{sure: named || schemed}
		if ported {
			n, err := strconv.ParseUint(port, 10, 16)
			if err != nil {
				continue
			}
			found.port = int64(n)
		}
		labels := strings.Split(strings.TrimSuffix(host, "."), ".")
		if !slices.ContainsFunc(labels, func(label string) bool { return !serviceName.MatchString(label) }) {
			switch {
			case len(labels) == 1:
				found.name = labels[0]
			case len(labels) == 2, len(labels) > 2 && labels[2] == "svc":
				found.name, found.namespace, found.full = labels[0], labels[1], len(labels) > 2
			default:
				continue
			}
			out = append(out, found)
		}
	}
	return out
}

// service answers the Service that an address leads to. Where nobody follows Services, only a full name is one.
func (b *board) service(found address, home string) (Use, bool) {
	out := Use{Name: found.name, Namespace: cmp.Or(found.namespace, home)}
	service, there, unread := b.find(serviceKind, Key{out.Namespace, out.Name})
	switch {
	case !unread.none():
		return out, found.full
	case !there:
		out.Missing = true
		return out, found.full
	case found.sure || found.full:
		return out, true
	}
	return out, found.port != 0 && slices.ContainsFunc(listAt(service.object.Object, "spec", "ports"), func(value any) bool {
		port, _ := value.(map[string]any)
		return numberAt(port, "port") == found.port
	})
}

// uses answers what the Pods of a workload need, from what is held of it already.
func (o *LiveObject) uses(b *board) []Use {
	out := uses{namespace: o.Namespace}
	spec := fieldsAt(o.body, "spec", "template", "spec")
	if o.served.Kind == podKind {
		spec = fieldsAt(o.body, "spec")
	}
	out.template(spec, func(found address) (Use, bool) { return b.service(found, o.Namespace) })
	if made := listAt(o.body, "spec", "volumeClaimTemplates"); len(made) != 0 {
		// Each Pod has a claim of its own, and names it.
		pods, _ := b.ownedBy(podKind, o.Namespace, o.UID)
		for _, pod := range pods[:min(len(pods), maxPods)] {
			for _, value := range made {
				claim, _ := value.(map[string]any)
				each(pod.object.Object, func(v map[string]any) {
					if name := textAt(claim, "metadata", "name"); textAt(v, "name") == name {
						out.from("PersistentVolumeClaim", fieldsAt(v, "persistentVolumeClaim"), "claimName", place("volumeClaimTemplates", v))
					}
				}, "spec", "volumes")
			}
		}
	}
	slices.SortStableFunc(out.items, func(a, b Use) int { return slices.Index(useOrder, a.Kind) - slices.Index(useOrder, b.Kind) })
	return out.items
}

// needs finds what the workloads name, and answers the Services among it that are not objects of the set.
func (b *board) needs(objects []LiveObject, named map[cluster.Ref]bool) (others []Key) {
	left := maxAllUses
	for i := range objects {
		o := &objects[i]
		if o.State != Observed || o.Health == nil || o.Owner == Other {
			continue
		}
		found := o.uses(b)
		kept := min(len(found), maxUses, left)
		o.Uses, o.MoreUses = found[:kept:kept], len(found)-kept
		left -= kept
		for _, use := range o.Uses {
			if k := (Key{use.Namespace, use.Name}); use.Kind == "Service" && !named[cluster.Ref{Kind: serviceKind, Namespace: k.Namespace, Name: k.Name}] && !slices.Contains(others, k) {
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
	return map[string]any{"items": items, "more": o.MoreUses}
}
